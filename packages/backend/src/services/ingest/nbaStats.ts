import prisma from "../../db";

/**
 * Pulls the NBA's public league schedule JSON and upserts Teams + completed Games.
 *
 * Source: https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json
 * This endpoint is served directly from NBA's CDN, does not require authentication,
 * and is updated shortly after each game final.
 *
 * Game statuses in the feed: 1 = scheduled, 2 = in-progress, 3 = final.
 * We only persist final games (status === 3) with both scores populated — those
 * are the ones ELO / form / matchup engines actually consume.
 */

const SCHEDULE_URL = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json";

// Canonical NBA team IDs (30 franchises). The league schedule feed also
// contains All-Star teams ("Stars", "Team Vince"), international preseason
// clubs, and G-League affiliates — we filter all of those out.
export const NBA_TEAM_IDS: ReadonlySet<number> = new Set([
  1610612737, // ATL
  1610612738, // BOS
  1610612739, // CLE
  1610612740, // NOP
  1610612741, // CHI
  1610612742, // DAL
  1610612743, // DEN
  1610612744, // GSW
  1610612745, // HOU
  1610612746, // LAC
  1610612747, // LAL
  1610612748, // MIA
  1610612749, // MIL
  1610612750, // MIN
  1610612751, // BKN
  1610612752, // NYK
  1610612753, // ORL
  1610612754, // IND
  1610612755, // PHI
  1610612756, // PHX
  1610612757, // POR
  1610612758, // SAC
  1610612759, // SAS
  1610612760, // OKC
  1610612761, // TOR
  1610612762, // UTA
  1610612763, // MEM
  1610612764, // WAS
  1610612765, // DET
  1610612766, // CHA
]);

export function isNbaFranchiseId(teamId: number): boolean {
  return NBA_TEAM_IDS.has(teamId);
}

interface RawTeam {
  teamId: number;
  teamName: string;
  teamCity: string;
  teamTricode: string;
  score: number;
}

interface RawGame {
  gameId: string;
  gameCode: string;
  gameStatus: number; // 1 scheduled, 2 live, 3 final
  gameStatusText: string;
  gameDateEst: string; // calendar date at 00:00Z — no tipoff time
  gameDateTimeUTC?: string; // actual tipoff timestamp (ISO, e.g. 2026-04-19T23:30:00Z)
  homeTeam: RawTeam;
  awayTeam: RawTeam;
}

interface RawGameDate {
  gameDate: string;
  games: RawGame[];
}

interface ScheduleResponse {
  leagueSchedule: {
    seasonYear: string; // e.g. "2025-26"
    gameDates: RawGameDate[];
  };
}

export interface NbaIngestOptions {
  /** Only ingest games on or after this date (inclusive). Defaults to no lower bound. */
  since?: Date;
  /** Only ingest games on or before this date. Defaults to no upper bound (include
   *  future scheduled games so the Upcoming tab + fair-value forecasts work). */
  until?: Date;
  /** Also upsert scheduled / in-progress games (not just finals). Default true —
   *  needed to power the Upcoming Games tab and fair-value forecasts across
   *  regular-season + play-in + playoff games. */
  includeUpcoming?: boolean;
  /** Injected fetch for testing. */
  fetchImpl?: typeof fetch;
}

export interface NbaIngestResult {
  seasonYear: string;
  teamsUpserted: number;
  gamesUpserted: number;
  gamesSkipped: number;
  skipReasons: {
    notYetPlayed: number;
    noScores: number;
    missingTeamId: number;
    nonNbaTeam: number;
    outOfDateRange: number;
    unresolvedTeam: number;
  };
  range: { from: string | null; to: string | null };
}

function teamIdToExternal(teamId: number): string {
  return `nba_${teamId}`;
}

function normalizeTricode(tc: string): string {
  return tc.toUpperCase().slice(0, 5);
}

export async function ingestNbaSchedule(
  opts: NbaIngestOptions = {},
): Promise<NbaIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(SCHEDULE_URL, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (compatible; LFG-Analytics/0.1; +https://github.com/anthropics/claude-code)",
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`NBA schedule fetch failed: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as ScheduleResponse;
  const seasonYear = json.leagueSchedule?.seasonYear ?? "unknown";
  const dates = json.leagueSchedule?.gameDates ?? [];

  const sinceMs = opts.since?.getTime() ?? -Infinity;
  const untilMs = opts.until?.getTime() ?? Infinity;
  const includeUpcoming = opts.includeUpcoming ?? true;

  // Collect unique teams first.
  const teams = new Map<number, RawTeam>();
  const games: RawGame[] = [];
  const skip = {
    notYetPlayed: 0,
    noScores: 0,
    missingTeamId: 0,
    nonNbaTeam: 0,
    outOfDateRange: 0,
    unresolvedTeam: 0,
  };
  let earliest: string | null = null;
  let latest: string | null = null;

  for (const d of dates) {
    for (const g of d.games) {
      const ts = new Date(g.gameDateEst).getTime();
      if (!Number.isFinite(ts)) continue;
      if (ts < sinceMs || ts > untilMs) {
        skip.outOfDateRange++;
        continue;
      }

      // A "played" game is one with both scores > 0. NBA sometimes lags
      // `gameStatus` → 3 for minutes after the final horn, so we trust the
      // scores field (both non-null AND both > 0) instead of only the flag.
      const hasScores =
        typeof g.homeTeam?.score === "number" &&
        typeof g.awayTeam?.score === "number" &&
        g.homeTeam.score > 0 &&
        g.awayTeam.score > 0;
      const isFinal = g.gameStatus === 3 || hasScores;

      if (!isFinal && !includeUpcoming) {
        skip.notYetPlayed++;
        continue;
      }
      if (!g.homeTeam?.teamId || !g.awayTeam?.teamId) {
        skip.missingTeamId++;
        continue;
      }
      // Teams: only the 30 real NBA franchises — skip All-Star/preseason rosters.
      if (!isNbaFranchiseId(g.homeTeam.teamId) || !isNbaFranchiseId(g.awayTeam.teamId)) {
        skip.nonNbaTeam++;
        continue;
      }
      teams.set(g.homeTeam.teamId, g.homeTeam);
      teams.set(g.awayTeam.teamId, g.awayTeam);

      // Treat the game as final only when we have real scores to persist;
      // upcoming games get their scores left null (no ELO impact).
      if (isFinal && !hasScores && !includeUpcoming) {
        skip.noScores++;
        continue;
      }
      games.push(g);
      if (!earliest || g.gameDateEst < earliest) earliest = g.gameDateEst;
      if (!latest || g.gameDateEst > latest) latest = g.gameDateEst;
    }
  }

  // Upsert teams (keyed on externalId = `nba_<teamId>`).
  let teamsUpserted = 0;
  for (const t of teams.values()) {
    await prisma.team.upsert({
      where: { externalId: teamIdToExternal(t.teamId) },
      create: {
        externalId: teamIdToExternal(t.teamId),
        name: `${t.teamCity} ${t.teamName}`.trim(),
        abbreviation: normalizeTricode(t.teamTricode),
      },
      update: {
        name: `${t.teamCity} ${t.teamName}`.trim(),
        abbreviation: normalizeTricode(t.teamTricode),
      },
    });
    teamsUpserted++;
  }

  // Build tricode → team.id map to resolve FKs.
  const teamIdMap = new Map<number, string>();
  const allIds = Array.from(teams.keys()).map(teamIdToExternal);
  const dbTeams = await prisma.team.findMany({
    where: { externalId: { in: allIds } },
    select: { id: true, externalId: true },
  });
  for (const row of dbTeams) {
    const rawId = Number(row.externalId.replace(/^nba_/, ""));
    teamIdMap.set(rawId, row.id);
  }

  // Upsert games.
  let gamesUpserted = 0;
  for (const g of games) {
    const homeId = teamIdMap.get(g.homeTeam.teamId);
    const awayId = teamIdMap.get(g.awayTeam.teamId);
    if (!homeId || !awayId) {
      skip.unresolvedTeam++;
      continue;
    }
    const hasScores =
      typeof g.homeTeam.score === "number" &&
      typeof g.awayTeam.score === "number" &&
      g.homeTeam.score > 0 &&
      g.awayTeam.score > 0;
    const externalId = `nbagame_${g.gameId}`;
    // Prefer actual tipoff timestamp (gameDateTimeUTC) over calendar-day
    // midnight (gameDateEst) so the UI can display real tip times. Fall back
    // to gameDateEst when the feed omits it (rare / old historical rows).
    const tipTime =
      g.gameDateTimeUTC && Number.isFinite(new Date(g.gameDateTimeUTC).getTime())
        ? new Date(g.gameDateTimeUTC)
        : new Date(g.gameDateEst);
    // Fix (May 2026 review): NEVER overwrite a non-null score with null.
    // Previously the upsert wrote `homeScore: hasScores ? g.homeTeam.score
    // : null` on UPDATE — so a game that previously had a final 110-105
    // and then for any reason came back without scores in a later tick
    // (CDN stale-cache, team-stats endpoint flake, score-fast-poll
    // colliding with elo-cron's heavier ingest) silently reset finals to
    // NULL. That broke reconciliation downstream. New behavior: only
    // include score fields in the UPDATE when we actually have scores.
    const updatePayload: { date: Date; season: string | null; homeScore?: number; awayScore?: number } = {
      date: tipTime,
      season: seasonYear,
    };
    if (hasScores) {
      updatePayload.homeScore = g.homeTeam.score;
      updatePayload.awayScore = g.awayTeam.score;
    }
    await prisma.game.upsert({
      where: { externalId },
      create: {
        externalId,
        date: tipTime,
        homeTeamId: homeId,
        awayTeamId: awayId,
        homeScore: hasScores ? g.homeTeam.score : null,
        awayScore: hasScores ? g.awayTeam.score : null,
        season: seasonYear,
      },
      update: updatePayload,
    });
    gamesUpserted++;
  }

  // Fix (May 2026 review): the rolled-up `gamesSkipped` previously
  // omitted `outOfDateRange`, under-reporting the true skip count when
  // a `since/until` window was applied. Include all categories.
  const gamesSkipped =
    skip.notYetPlayed +
    skip.noScores +
    skip.missingTeamId +
    skip.nonNbaTeam +
    skip.unresolvedTeam +
    skip.outOfDateRange;

  return {
    seasonYear,
    teamsUpserted,
    gamesUpserted,
    gamesSkipped,
    skipReasons: skip,
    range: { from: earliest, to: latest },
  };
}
