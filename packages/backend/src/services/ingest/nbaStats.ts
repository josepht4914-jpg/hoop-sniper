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
  // NBA's CDN sometimes returns score as a string (contract drift seen
  // historically). Typed loosely + coerced at the upsert site via
  // `coerceScore()` rather than `typeof === "number"` rejecting strings.
  score: number | string | null | undefined;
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
  // Rows whose stored state already matches the feed — no write issued.
  // The 5-min score poll runs against a mostly-static window, so on a
  // steady-state tick nearly everything lands here.
  gamesUnchanged: number;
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
  // NBA's CDN started 403-ing requests with bot-flavored User-Agent
  // strings (the "LFG-Analytics" / "+github.com" tells). Switching to
  // a real Chrome UA + a Referer/Origin pair pretending to be the NBA
  // site flips it back to 200. May 2026 incident — scores stopped
  // ingesting for 24h until we caught the 403 on the manual force run.
  const res = await fetchImpl(SCHEDULE_URL, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "application/json",
      Referer: "https://www.nba.com/",
      Origin: "https://www.nba.com",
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

      // A "played" game is one with both scores present + finite + > 0.
      // NBA sometimes lags `gameStatus` → 3 for minutes after the final
      // horn, so we trust the scores field rather than the flag alone.
      //
      // H5 (May 2026 audit): the prior implementation used
      // `typeof score === "number" && score > 0`. If NBA's CDN ever
      // returns scores as strings (contract drift — exactly the kind of
      // thing this codepath needs to be robust against), `typeof`
      // returned `"string"` and `hasScores` evaluated false, silently
      // dropping the score on first ingest of a freshly-finished game.
      // Coerce via Number() + Number.isFinite, accept >= 1 (a true
      // final has both teams ≥ 50 anyway).
      const homeScoreNum = coerceScore(g.homeTeam?.score);
      const awayScoreNum = coerceScore(g.awayTeam?.score);
      const hasScores =
        homeScoreNum !== null &&
        awayScoreNum !== null &&
        homeScoreNum > 0 &&
        awayScoreNum > 0;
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

  // Upsert teams (keyed on externalId = `nba_<teamId>`). One findMany
  // powers both the unchanged-row skip and the FK map below — team
  // names/tricodes essentially never change mid-season, so on a warm
  // run this loop issues zero writes.
  const allIds = Array.from(teams.keys()).map(teamIdToExternal);
  const dbTeams = await prisma.team.findMany({
    where: { externalId: { in: allIds } },
    select: { id: true, externalId: true, name: true, abbreviation: true },
  });
  const teamByExt = new Map(dbTeams.map((row) => [row.externalId, row]));
  let teamsUpserted = 0;
  for (const t of teams.values()) {
    const externalId = teamIdToExternal(t.teamId);
    const name = `${t.teamCity} ${t.teamName}`.trim();
    const abbreviation = normalizeTricode(t.teamTricode);
    const existing = teamByExt.get(externalId);
    if (existing && existing.name === name && existing.abbreviation === abbreviation) {
      continue;
    }
    const row = await prisma.team.upsert({
      where: { externalId },
      create: { externalId, name, abbreviation },
      update: { name, abbreviation },
      select: { id: true, externalId: true, name: true, abbreviation: true },
    });
    teamByExt.set(externalId, row);
    teamsUpserted++;
  }

  // Build tricode → team.id map to resolve FKs.
  const teamIdMap = new Map<number, string>();
  for (const row of teamByExt.values()) {
    const rawId = Number(row.externalId.replace(/^nba_/, ""));
    teamIdMap.set(rawId, row.id);
  }

  // Upsert games. L3 (May 2026 audit): sort by tipoff so downstream
  // ordering-dependent derivations (currently none, but defensive
  // against future ordering-sensitive consumers) see chronological
  // order. The existing per-game upsert is already idempotent.
  games.sort((a, b) => {
    const aMs = new Date(a.gameDateTimeUTC ?? a.gameDateEst).getTime();
    const bMs = new Date(b.gameDateTimeUTC ?? b.gameDateEst).getTime();
    return aMs - bMs;
  });
  // Preload existing rows once so unchanged games skip the upsert
  // entirely. The score fast-poll re-runs this ingest every 5 minutes;
  // without the diff that was ~1,300 serial upserts per tick against
  // rows that hadn't moved.
  const existingGames = await prisma.game.findMany({
    where: { externalId: { in: games.map((g) => `nbagame_${g.gameId}`) } },
    select: {
      externalId: true,
      date: true,
      season: true,
      homeScore: true,
      awayScore: true,
    },
  });
  const existingByExt = new Map(existingGames.map((g) => [g.externalId, g]));
  let gamesUpserted = 0;
  let gamesUnchanged = 0;
  for (const g of games) {
    const homeId = teamIdMap.get(g.homeTeam.teamId);
    const awayId = teamIdMap.get(g.awayTeam.teamId);
    if (!homeId || !awayId) {
      skip.unresolvedTeam++;
      continue;
    }
    // H5 (May 2026): coerce + finite-check rather than typeof. See
    // coerceScore helper at end of file.
    const homeScoreNum = coerceScore(g.homeTeam.score);
    const awayScoreNum = coerceScore(g.awayTeam.score);
    const hasScores =
      homeScoreNum !== null &&
      awayScoreNum !== null &&
      homeScoreNum > 0 &&
      awayScoreNum > 0;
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
      updatePayload.homeScore = homeScoreNum;
      updatePayload.awayScore = awayScoreNum;
    }
    // Skip the write when the stored row already matches everything the
    // update would set. Score comparison mirrors the never-null-out
    // guard above: without feed scores, stored scores aren't touched,
    // so they can't make the row "changed".
    const existing = existingByExt.get(externalId);
    if (
      existing &&
      existing.date.getTime() === tipTime.getTime() &&
      existing.season === seasonYear &&
      (!hasScores ||
        (existing.homeScore === homeScoreNum && existing.awayScore === awayScoreNum))
    ) {
      gamesUnchanged++;
      continue;
    }
    await prisma.game.upsert({
      where: { externalId },
      create: {
        externalId,
        date: tipTime,
        homeTeamId: homeId,
        awayTeamId: awayId,
        homeScore: hasScores ? homeScoreNum : null,
        awayScore: hasScores ? awayScoreNum : null,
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
    gamesUnchanged,
    gamesSkipped,
    skipReasons: skip,
    range: { from: earliest, to: latest },
  };
}

// Coerce a score field that the NBA CDN may return as either number or
// string (contract drift) into a finite number, or null on anything
// nonsensical (NaN, undefined, negative). The "never overwrite non-null
// with null" guard at the upsert site covers already-persisted finals;
// this coercion is what lets a FIRST-TIME ingest of a freshly-finished
// game survive a string-typed payload.
function coerceScore(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return null;
  return n;
}
