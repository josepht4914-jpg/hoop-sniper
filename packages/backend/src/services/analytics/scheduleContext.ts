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

import { Prisma, type PrismaClient } from "@prisma/client";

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

// IANA time-zone identifier per home venue. Used to compute correct
// local clock time at the venue regardless of DST state, plus tz-shift
// magnitude vs the team's previous game venue.
//
// History: the prior implementation hardcoded numeric STANDARD-TIME
// offsets (e.g. NYK = -5) and used them year-round. During DST (~8
// months of the regular season) Eastern is actually UTC-4, not -5, so
// `localHour` was off by one hour and `isDayGame` (tip < 17:00 local)
// fired on every 5pm-6pm ET tipoff during DST — a calibration
// pollution bug that ran for the entire DST half of the season.
//
// IANA strings + Intl handle DST automatically. Phoenix uses
// America/Phoenix (Arizona doesn't observe DST → MST year-round);
// Toronto uses America/Toronto (Canadian DST is identical to US DST,
// but kept separate for correctness in case rules diverge).
const TEAM_TIME_ZONES: Record<string, string> = {
  // Eastern
  ATL: "America/New_York", BOS: "America/New_York", BKN: "America/New_York",
  CHA: "America/New_York", CLE: "America/New_York", DET: "America/New_York",
  IND: "America/New_York", MIA: "America/New_York", NYK: "America/New_York",
  ORL: "America/New_York", PHI: "America/New_York", WAS: "America/New_York",
  TOR: "America/Toronto",
  // Central
  CHI: "America/Chicago", DAL: "America/Chicago", HOU: "America/Chicago",
  MEM: "America/Chicago", MIL: "America/Chicago", MIN: "America/Chicago",
  NOP: "America/Chicago", OKC: "America/Chicago", SAS: "America/Chicago",
  // Mountain
  DEN: "America/Denver", UTA: "America/Denver",
  // Pacific
  GSW: "America/Los_Angeles", LAC: "America/Los_Angeles",
  LAL: "America/Los_Angeles", POR: "America/Los_Angeles",
  SAC: "America/Los_Angeles",
  // Phoenix — never observes DST.
  PHX: "America/Phoenix",
  // International
  MEX: "America/Mexico_City",
};

const FALLBACK_IANA = "America/New_York";

function venueIana(homeAbbr: string): string {
  return TEAM_TIME_ZONES[homeAbbr] ?? FALLBACK_IANA;
}

// Local clock hour (0-23) at `zone` for the UTC instant `at`. DST-safe.
function localHourAt(zone: string, at: Date): number {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "2-digit",
    hour12: false,
  }).format(at);
  // en-US with hour12:false emits "00" through "23", or sometimes "24"
  // for midnight depending on the engine — normalize to 0.
  const n = parseInt(s, 10);
  if (!Number.isFinite(n)) return 0;
  return n === 24 ? 0 : n;
}

// Offset of `zone` from UTC, in MINUTES, at the instant `at`. DST-safe:
// returns -240 for ET in summer (DST) and -300 in winter.
function offsetMinutesAt(zone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (t: string): string =>
    parts.find((p) => p.type === t)?.value ?? "00";
  const hourRaw = get("hour");
  const hour = hourRaw === "24" ? "00" : hourRaw;
  const iso = `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}Z`;
  const fauxUtcMs = new Date(iso).getTime();
  return Math.round((fauxUtcMs - at.getTime()) / 60_000);
}

// Calendar-day diff in `zone` between two instants. DST-safe — the
// prior `Math.floor(ms / 86_400_000) - 1` returned wrong values
// across DST transitions because the actual gap was 23h or 25h.
function calendarDaysDiffAt(zone: string, start: Date, end: Date): number {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const startKey = fmt.format(start); // YYYY-MM-DD
  const endKey = fmt.format(end);
  // Anchor each key at noon-UTC (no DST risk) and diff in days.
  const startMs = new Date(`${startKey}T12:00:00Z`).getTime();
  const endMs = new Date(`${endKey}T12:00:00Z`).getTime();
  return Math.round((endMs - startMs) / 86_400_000);
}

// Sentinel emitted when there is no prior game in the recompute window
// (true cold start — first game of the season). Documented as a
// constant so consumers can detect it and skip rather than treating
// "99 days rest" as a real well-rested signal. Schema is non-nullable
// so we keep an out-of-band sentinel rather than NULL.
export const SCHEDULE_CTX_REST_UNKNOWN = 99;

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
  // "Three in four" uses tonight and the preceding three NBA calendar
  // dates. A rolling 96-hour window can reach into a fifth date, even
  // without a DST change. A replay may already include tonight's tip.
  const seen = new Set<number>();
  for (const date of gameDates) {
    const ms = date.getTime();
    if (!Number.isFinite(ms) || date > tonight || seen.has(ms)) continue;
    if (calendarDaysDiffAt("America/New_York", date, tonight) < windowDays) seen.add(ms);
  }
  return seen.size;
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
    const homeIana = venueIana(g.homeTeamAbbr);
    // Days of rest = calendar-day difference at the HOME venue's tz,
    // minus 1. DST-safe via Intl-derived calendar keys. NBA convention:
    //   - prior game yesterday  → daysOfRest=0  (B2B)
    //   - prior game 2 days ago → daysOfRest=1  (one off)
    //   - prior game 3+ days    → daysOfRest≥2  (well-rested)
    // The previous `Math.floor(ms / 86_400_000) - 1` returned wrong
    // values on March/November DST-transition weeks because the
    // calendar gap is 23h or 25h, not 24h.
    let daysOfRest = SCHEDULE_CTX_REST_UNKNOWN;
    if (prevGameDate) {
      const calDiff = calendarDaysDiffAt(homeIana, prevGameDate, g.date);
      daysOfRest = Math.max(0, calDiff - 1);
    }
    // tzShift: difference in venue offsets in HOURS, evaluated at the
    // current game's instant so DST is consistent for both sides of
    // the comparison.
    const tzShift = prevHomeAbbr
      ? Math.round(
          Math.abs(
            offsetMinutesAt(homeIana, g.date) -
              offsetMinutesAt(venueIana(prevHomeAbbr), g.date),
          ) / 60,
        )
      : 0;
    // Altitude: visiting team in one of the marked venues.
    const altitudeFlag = !isHome && ALTITUDE_VENUES.has(g.homeTeamAbbr);
    // Day game: tipoff before 5pm local time at the HOME venue,
    // using DST-correct local-hour derivation.
    const isDayGame = localHourAt(homeIana, g.date) < 17;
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

// Read the ordered schedule once, then compute both sides in memory.
// Batch the writes without returning every row to the worker.
export async function recomputeTeamScheduleContext(
  prisma: PrismaClient,
  options: { sinceDate?: Date; through?: Date } = {},
): Promise<RecomputeScheduleContextResult> {
  const sinceDate = options.sinceDate ?? new Date(Date.now() - 365 * 86_400_000);
  const [teams, games] = await Promise.all([
    prisma.team.findMany({ select: { id: true, abbreviation: true } }),
    prisma.game.findMany({
      // Include context before the write boundary, or game one always has unknown rest.
      where: { date: { gte: new Date(+sinceDate - 45 * 86_400_000), lte: options.through } },
      select: { id: true, date: true, homeTeamId: true, awayTeamId: true },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
  ]);
  const abbreviations = new Map(teams.map(t => [t.id, t.abbreviation]));
  const byTeam = new Map<string, Parameters<typeof computeTeamScheduleSequence>[2]>();
  for (const game of games) {
    const homeTeamAbbr = abbreviations.get(game.homeTeamId);
    const awayTeamAbbr = abbreviations.get(game.awayTeamId);
    if (!homeTeamAbbr || !awayTeamAbbr) continue;
    const row = { gameId: game.id, date: game.date, homeTeamAbbr, awayTeamAbbr };
    for (const teamId of new Set([game.homeTeamId, game.awayTeamId])) {
      const sequence = byTeam.get(teamId) ?? [];
      sequence.push(row);
      byTeam.set(teamId, sequence);
    }
  }
  const target = new Set(games.filter(g => g.date >= sinceDate).map(g => g.id));
  const rows = teams.flatMap(t =>
    computeTeamScheduleSequence(t.id, t.abbreviation, byTeam.get(t.id) ?? []).filter(row => target.has(row.gameId)),
  );
  let rowsWritten = 0;
  const chunkSize = 250;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const values = rows.slice(i, i + chunkSize).map(r => Prisma.sql`(
      ${r.gameId}, ${r.teamId}, ${r.daysOfRest}, ${r.roadTripLeg}, ${r.homeStreakLength},
      ${r.tzShiftFromPrev}, ${r.altitudeFlag}, ${r.isDayGame}
    )`);
    rowsWritten += await prisma.$executeRaw`
      INSERT INTO team_schedule_context
        (game_id, team_id, days_of_rest, road_trip_leg, home_streak_length,
         tz_shift_from_prev, altitude_flag, is_day_game)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (game_id, team_id) DO UPDATE SET
        days_of_rest = EXCLUDED.days_of_rest,
        road_trip_leg = EXCLUDED.road_trip_leg,
        home_streak_length = EXCLUDED.home_streak_length,
        tz_shift_from_prev = EXCLUDED.tz_shift_from_prev,
        altitude_flag = EXCLUDED.altitude_flag,
        is_day_game = EXCLUDED.is_day_game,
        computed_at = CURRENT_TIMESTAMP
      WHERE (team_schedule_context.days_of_rest, team_schedule_context.road_trip_leg,
             team_schedule_context.home_streak_length, team_schedule_context.tz_shift_from_prev,
             team_schedule_context.altitude_flag, team_schedule_context.is_day_game)
        IS DISTINCT FROM
            (EXCLUDED.days_of_rest, EXCLUDED.road_trip_leg, EXCLUDED.home_streak_length,
             EXCLUDED.tz_shift_from_prev, EXCLUDED.altitude_flag, EXCLUDED.is_day_game)
    `;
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
