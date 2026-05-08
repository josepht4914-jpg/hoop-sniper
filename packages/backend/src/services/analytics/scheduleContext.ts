// Per-game-per-team schedule context: travel / rest / altitude /
// home-streak / day-game flags. Pure analysis — no NBA ingest, just
// derives values from the existing Game.date + homeTeamId/awayTeamId
// sequence. Powers six new factors at projection time:
//
//   - Long road trip leg
//   - End of road trip
//   - First game back home
//   - Time-zone shift back-to-back
//   - Altitude (visitor)
//   - Day game
//
// `recomputeTeamScheduleContext()` walks the game sequence per team
// and writes one row per (game, team) into `team_schedule_context`.
// Idempotent — re-running upserts. Called from the daily scheduler
// tick and from a one-shot backfill.

import type { PrismaClient } from "@prisma/client";

// Venues with notable altitude. Visiting teams' shooting and aerobic
// stats slump at altitude — well-documented league effect (~2-4%
// scoring depression for visitors). Mexico City (~7,300 ft) is the
// most extreme; Denver (~5,280 ft) and Salt Lake City (~4,200 ft) are
// the regular-season cases. Feet listed for documentation.
//
// Keyed by team abbreviation (the home team in the affected venue).
const ALTITUDE_VENUES: Set<string> = new Set([
  "DEN", // Ball Arena, Denver, ~5,280 ft
  "UTA", // Delta Center, Salt Lake City, ~4,200 ft
  "MEX", // Mexico City Arena (used for occasional NBA games), ~7,300 ft
]);

// Approximate time-zone hour offsets per home venue. Used to detect
// when a team has crossed time zones since their previous game (≥2h
// shift = meaningful jet-lag exposure when stacked on top of a B2B).
// Keyed by team abbreviation. UTC offsets are in hours, signed
// (negative for North America). Values reflect winter standard time;
// DST shifts roughly apply equally so don't materially affect the
// "did the team cross zones" delta.
const TEAM_TZ_OFFSETS: Record<string, number> = {
  // Eastern (UTC-5)
  ATL: -5, BOS: -5, BKN: -5, CHA: -5, CLE: -5, DET: -5, IND: -5, MIA: -5,
  NYK: -5, ORL: -5, PHI: -5, TOR: -5, WAS: -5,
  // Central (UTC-6)
  CHI: -6, DAL: -6, HOU: -6, MEM: -6, MIL: -6, MIN: -6, NOP: -6, OKC: -6,
  SAS: -6,
  // Mountain (UTC-7)
  DEN: -7, UTA: -7,
  // Pacific (UTC-8)
  GSW: -8, LAC: -8, LAL: -8, PHX: -7 /* PHX is MST year-round, no DST */,
  POR: -8, SAC: -8,
  // International / special
  MEX: -6,
};

export interface ScheduleContextRow {
  gameId: string;
  teamId: string;
  daysOfRest: number; // 0 = back-to-back; 1 = next-day-after-yesterday with one off; etc.
  roadTripLeg: number; // 0 = home game; 1+ = consecutive road-game count
  homeStreakLength: number; // 0 = away game; 1+ = consecutive home-game count
  tzShiftFromPrev: number; // hours difference vs previous game's venue (always ≥ 0)
  altitudeFlag: boolean; // visiting team at altitude venue
  isDayGame: boolean; // tip < 17:00 local time at home venue
  // Tier-2 (May 2026): schedule-density flags. NUMBER OF GAMES THE TEAM
  // PLAYED IN THE LAST 4 / 6 DAYS COUNTING TONIGHT. Captures the
  // cumulative-legs effect that single-day B2B detection misses:
  //   gamesInLast4Days = 3 → "3 in 4" (e.g., M, W, Th)
  //   gamesInLast4Days = 4 → "4 in 4" (rare but happens)
  //   gamesInLast6Days = 4 → "4 in 6" (the "compressed schedule" case)
  // Optional because DB-loaded rows from older recompute runs won't have
  // them; in that case the density factor simply doesn't fire (no false
  // positives). At projection time these are populated by the inline
  // density helper, not the DB.
  gamesInLast4Days?: number;
  gamesInLast6Days?: number;
}

// Tier-2 helper: compute games-in-last-N-days for the given team and
// game date. Pure function over a date list — no DB. Counts include
// tonight's game, so a B2B today returns gamesInLast4Days >= 2.
export function countGamesInLastDays(
  gameDates: Date[],
  tonight: Date,
  windowDays: number,
): number {
  const ms = tonight.getTime();
  const cutoff = ms - windowDays * 86_400_000;
  let count = 0;
  for (const d of gameDates) {
    const t = d.getTime();
    if (t > ms) continue; // future games (defensive — caller usually filters)
    if (t < cutoff) continue;
    count++;
  }
  return count;
}

// Compute schedule context for a single team across a sequence of
// games (date-ordered, ascending). Returns one row per game. Pure
// function — no DB. Used by both the projection helper (for tonight's
// game) and the recomputeTeamScheduleContext() persister.
export function computeTeamScheduleSequence(
  teamId: string,
  teamAbbr: string,
  games: Array<{
    gameId: string;
    date: Date;
    homeTeamAbbr: string;
    awayTeamAbbr: string;
  }>,
): ScheduleContextRow[] {
  // Each game's home team's TZ; if the abbr isn't in the table, fall
  // back to ET as the canonical NBA timezone.
  const venueTz = (homeAbbr: string): number => TEAM_TZ_OFFSETS[homeAbbr] ?? -5;

  const out: ScheduleContextRow[] = [];
  let currentRoadTripLeg = 0;
  let currentHomeStreak = 0;
  let prevGameDate: Date | null = null;
  let prevHomeAbbr: string | null = null;
  for (const g of games) {
    const isHome = g.homeTeamAbbr === teamAbbr;
    if (isHome) {
      currentHomeStreak++;
      currentRoadTripLeg = 0;
    } else {
      currentRoadTripLeg++;
      currentHomeStreak = 0;
    }
    // Days of rest = calendar-day difference. Same-day-as-previous
    // (rare back-to-back during doubleheader weeks) → 0; next day → 0
    // (pure B2B); two days later → 1; etc. Floors any sub-day to 0.
    let daysOfRest = 99;
    if (prevGameDate) {
      const ms = g.date.getTime() - prevGameDate.getTime();
      // Use calendar-day floor (24h chunks) — partial days are still
      // back-to-back in basketball terms.
      daysOfRest = Math.max(0, Math.floor(ms / 86_400_000) - 1);
    }
    const tzShift = prevHomeAbbr
      ? Math.abs(venueTz(g.homeTeamAbbr) - venueTz(prevHomeAbbr))
      : 0;
    // Altitude: visiting team in one of the marked venues.
    const altitudeFlag = !isHome && ALTITUDE_VENUES.has(g.homeTeamAbbr);
    // Day game: tipoff before 5pm local time at the HOME venue.
    // Convert game.date (UTC) to home-venue local hour.
    const homeOffsetMinutes = venueTz(g.homeTeamAbbr) * 60;
    const localHour =
      ((g.date.getUTCHours() * 60 + g.date.getUTCMinutes() + homeOffsetMinutes) /
        60 +
        24) %
      24;
    const isDayGame = localHour < 17;
    out.push({
      gameId: g.gameId,
      teamId,
      daysOfRest,
      roadTripLeg: isHome ? 0 : currentRoadTripLeg,
      homeStreakLength: isHome ? currentHomeStreak : 0,
      tzShiftFromPrev: tzShift,
      altitudeFlag,
      isDayGame,
    });
    prevGameDate = g.date;
    prevHomeAbbr = g.homeTeamAbbr;
  }
  return out;
}

export interface RecomputeScheduleContextResult {
  teamsProcessed: number;
  rowsWritten: number;
}

// Walk every team's full game sequence and persist
// `TeamScheduleContext` rows. Idempotent — re-running just upserts
// with refreshed values (e.g. when a postponed game changes the
// rest/road-trip counts). Cheap: one query per team, ~30 teams ×
// ~80-100 games = 3000ish rows.
export async function recomputeTeamScheduleContext(
  prisma: PrismaClient,
  options: { sinceDate?: Date } = {},
): Promise<RecomputeScheduleContextResult> {
  const sinceDate = options.sinceDate ?? new Date(Date.now() - 365 * 86_400_000);
  const teams = await prisma.team.findMany({
    select: { id: true, abbreviation: true },
  });
  let rowsWritten = 0;
  for (const team of teams) {
    // All games this team has appeared in, date-ordered.
    const games = await prisma.game.findMany({
      where: {
        OR: [{ homeTeamId: team.id }, { awayTeamId: team.id }],
        date: { gte: sinceDate },
      },
      select: {
        id: true,
        date: true,
        homeTeam: { select: { abbreviation: true } },
        awayTeam: { select: { abbreviation: true } },
      },
      orderBy: { date: "asc" },
    });
    if (games.length === 0) continue;
    const seq = computeTeamScheduleSequence(
      team.id,
      team.abbreviation,
      games.map((g) => ({
        gameId: g.id,
        date: g.date,
        homeTeamAbbr: g.homeTeam.abbreviation,
        awayTeamAbbr: g.awayTeam.abbreviation,
      })),
    );
    // Upsert in chunks. Each (gameId, teamId) is unique.
    const CHUNK = 100;
    for (let i = 0; i < seq.length; i += CHUNK) {
      const chunk = seq.slice(i, i + CHUNK);
      await Promise.all(
        chunk.map((row) =>
          prisma.teamScheduleContext.upsert({
            where: { gameId_teamId: { gameId: row.gameId, teamId: row.teamId } },
            create: row,
            update: {
              daysOfRest: row.daysOfRest,
              roadTripLeg: row.roadTripLeg,
              homeStreakLength: row.homeStreakLength,
              tzShiftFromPrev: row.tzShiftFromPrev,
              altitudeFlag: row.altitudeFlag,
              isDayGame: row.isDayGame,
              computedAt: new Date(),
            },
          }),
        ),
      );
      rowsWritten += chunk.length;
    }
  }
  return { teamsProcessed: teams.length, rowsWritten };
}

// Look up the schedule context for a specific (game, team) at
// projection time. Returns null when the row hasn't been computed
// yet (cold start) — caller treats null as "no schedule signal,
// emit no factor".
export async function loadScheduleContext(
  prisma: PrismaClient,
  gameId: string,
  teamId: string,
): Promise<ScheduleContextRow | null> {
  const row = await prisma.teamScheduleContext.findUnique({
    where: { gameId_teamId: { gameId, teamId } },
  });
  if (!row) return null;
  return {
    gameId: row.gameId,
    teamId: row.teamId,
    daysOfRest: row.daysOfRest,
    roadTripLeg: row.roadTripLeg,
    homeStreakLength: row.homeStreakLength,
    tzShiftFromPrev: row.tzShiftFromPrev,
    altitudeFlag: row.altitudeFlag,
    isDayGame: row.isDayGame,
  };
}
