// Per-game player-vs-player matchup ingest. Pulls from NBA's
// undocumented `boxscorematchupsv3` endpoint, which gives every
// (defender, shooter) pair on the floor with how many partial
// possessions the defender guarded the shooter, and the shooter's
// production during those possessions.
//
// This is the same data databallr.com surfaces. It's not in the
// public-CDN play-by-play we already ingest (`nbaPlayByPlay.ts`), so
// we hit a separate endpoint here. Authenticated via the same headers
// pattern as `nbaPlayerGameLogs.ts` (no API key — these are public
// browser headers that NBA.com checks).
//
// Schema target: `player_defender_matchups` (one row per game per
// (defender, shooter) pair). The aggregation step
// (`recomputeDefenderEffects`) reads from this table and writes to
// `defender_shooter_effects`.

import { stopOnDatabaseOutage } from "../observability/databaseAvailability";
import type { Prisma } from "@prisma/client";
import prisma from "../../db";

const STATS_BASE = "https://stats.nba.com/stats/boxscorematchupsv3";

const STATS_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
  Connection: "keep-alive",
};

// Response shape (verified by hitting the live endpoint):
//   data.boxScoreMatchups.{homeTeam,awayTeam}.players[].matchups[].statistics.{...}
// Each top-level player is the DEFENDER (their `personId`). Each
// inner matchup object's `personId` is the OFFENSIVE player being
// guarded. Stats live nested under `statistics`, not at the matchup
// row level.
interface MatchupResponseInner {
  personId: number; // OFFENSIVE player (the shooter)
  statistics?: {
    matchupMinutes?: string;
    partialPossessions?: number;
    playerPoints?: number;
    matchupAssists?: number;
    matchupFieldGoalsMade?: number;
    matchupFieldGoalsAttempted?: number;
    matchupThreePointersMade?: number;
    matchupThreePointersAttempted?: number;
    matchupTurnovers?: number;
    matchupBlocks?: number;
  };
}

interface MatchupResponsePlayer {
  personId: number; // DEFENDER
  matchups?: MatchupResponseInner[];
}

interface MatchupResponse {
  boxScoreMatchups?: {
    homeTeam?: { players: MatchupResponsePlayer[] };
    awayTeam?: { players: MatchupResponsePlayer[] };
  };
}

export interface MatchupIngestResult {
  gamesProcessed: number;
  gamesSkipped: number; // already had matchup rows OR no game-id mapping
  rowsWritten: number;
  errors: string[];
}

// Decode "MM:SS" or "HH:MM:SS" matchup minute strings into a float.
// Empty / malformed → 0.
function parseMatchupMinutes(s: string | undefined): number {
  if (!s) return 0;
  const parts = s.split(":");
  if (parts.length === 2) {
    const m = parseInt(parts[0], 10);
    const sec = parseInt(parts[1], 10);
    return Number.isFinite(m) && Number.isFinite(sec) ? m + sec / 60 : 0;
  }
  if (parts.length === 3) {
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const sec = parseInt(parts[2], 10);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(sec)
      ? h * 60 + m + sec / 60
      : 0;
  }
  return 0;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

async function fetchMatchups(
  gameId10: string,
  fetchImpl: typeof fetch,
): Promise<MatchupResponse | null> {
  const url = `${STATS_BASE}?GameID=${gameId10}&LeagueID=00&endPeriod=10&startPeriod=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetchImpl(url, {
      headers: STATS_HEADERS,
      signal: controller.signal,
    });
    if (res.status === 429) {
      // Rate-limited. Sleep 5s and retry once — with its own abort
      // timer. The retry used to go out signal-less, so a wedged
      // socket on THIS attempt could hang the whole game-walk
      // indefinitely (the outer timer only guards the first attempt).
      await sleep(5_000);
      const retryController = new AbortController();
      const retryTimer = setTimeout(() => retryController.abort(), 25_000);
      try {
        const retry = await fetchImpl(url, {
          headers: STATS_HEADERS,
          signal: retryController.signal,
        });
        if (!retry.ok) return null;
        return (await retry.json()) as MatchupResponse;
      } finally {
        clearTimeout(retryTimer);
      }
    }
    if (!res.ok) return null;
    return (await res.json()) as MatchupResponse;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Ingest one game's matchups. Idempotent: re-running on the same game
// upserts each (defender, shooter) row.
async function ingestOneGameMatchups(opts: {
  refresh: boolean;
  gameDbId: string;
  gameExternalId10: string; // e.g. "0022300001"
  fetchImpl: typeof fetch;
}): Promise<{ rowsWritten: number; error?: string }> {
  const { gameDbId, gameExternalId10, fetchImpl } = opts;
  const data = await fetchMatchups(gameExternalId10, fetchImpl);
  if (!data || !data.boxScoreMatchups) {
    return { rowsWritten: 0, error: "no boxScoreMatchups payload" };
  }
  const allPlayers: MatchupResponsePlayer[] = [
    ...(data.boxScoreMatchups.homeTeam?.players ?? []),
    ...(data.boxScoreMatchups.awayTeam?.players ?? []),
  ];

  // Resolve all NBA personId values to our internal player IDs in one
  // batch. NBA personId maps to our `Player.externalId` via the
  // pattern `nba_player_${id}` (consistent with the rest of the
  // ingest pipeline).
  const personIds = new Set<number>();
  for (const p of allPlayers) {
    personIds.add(p.personId);
    for (const m of p.matchups ?? []) personIds.add(m.personId);
  }
  const externalIds = [...personIds].map((id) => `nba_player_${id}`);
  const players = await prisma.player.findMany({
    where: { externalId: { in: externalIds } },
    select: { id: true, externalId: true },
  });
  const playerIdByExt = new Map(players.map((p) => [p.externalId, p.id]));

  const rows: Prisma.PlayerDefenderMatchupCreateManyInput[] = [];
  const fetchedAt = new Date();
  for (const defender of allPlayers) {
    const defenderInternalId = playerIdByExt.get(`nba_player_${defender.personId}`);
    if (!defenderInternalId) continue;
    for (const m of defender.matchups ?? []) {
      const shooterInternalId = playerIdByExt.get(`nba_player_${m.personId}`);
      if (!shooterInternalId) continue;
      const stats = m.statistics ?? {};
      const partialPossessions = stats.partialPossessions ?? 0;
      // Skip dust matchups — accumulating < 0.5 partial possessions
      // produces ratio noise without signal.
      if (partialPossessions < 0.5) continue;
      const data = {
        partialPossessions,
        points: stats.playerPoints ?? 0,
        fga: stats.matchupFieldGoalsAttempted ?? 0,
        fgm: stats.matchupFieldGoalsMade ?? 0,
        threesAttempted: stats.matchupThreePointersAttempted ?? 0,
        threesMade: stats.matchupThreePointersMade ?? 0,
        assists: stats.matchupAssists ?? 0,
        turnovers: stats.matchupTurnovers ?? 0,
        blocks: stats.matchupBlocks ?? 0,
        matchupMinutes: parseMatchupMinutes(stats.matchupMinutes),
      };
      rows.push({ gameId: gameDbId, defenderId: defenderInternalId, shooterId: shooterInternalId, ...data, fetchedAt });
    }
  }
  if (!rows.length) return { rowsWritten: 0 };
  // Seeing one row marks a game as ingested. Commit the entire game or none of it.
  if (!opts.refresh) {
    const result = await prisma.playerDefenderMatchup.createMany({ data: rows, skipDuplicates: true });
    return { rowsWritten: result.count };
  }
  await prisma.$transaction(rows.map(({ gameId, defenderId, shooterId, ...data }) =>
    prisma.playerDefenderMatchup.upsert({
      select: { id: true },
      where: { gameId_defenderId_shooterId: { gameId, defenderId, shooterId } },
      create: { gameId, defenderId, shooterId, ...data },
      update: data,
    }),
  ));
  return { rowsWritten: rows.length };
}

// Entry point: walk a window of finished games, fetch matchups for
// any that don't already have rows. Slow on cold start (~15ms-rate-
// limited per game), cheap on warm runs (skips already-ingested).
export async function ingestPlayerDefenderMatchups(opts: {
  fetchImpl?: typeof fetch;
  dateFrom?: Date;
  dateTo?: Date;
  // When set, ALSO refresh games we've already ingested — used by
  // the daily scheduler tick to pick up tonight's just-finished games
  // even if we ingested partial matchups earlier.
  forceRefreshDays?: number;
  // Inter-call sleep (ms) between game fetches. Default 250 (4/sec) —
  // safe for the daily scheduler tick which only touches a handful of
  // games. Long backfills should bump this to 750-1000ms to stay polite
  // with NBA.com (we tripped a 30-min IP throttle on a different
  // endpoint at 5+ req/s with zero pacing).
  intervalMs?: number;
  // Cap iteration count per invocation. Useful for chunked backfills
  // — set to e.g. 500 to process 500 games then stop.
  maxGames?: number;
  // Optional progress callback fired after each game (processed or skipped).
  onProgress?: (info: {
    index: number;
    total: number;
    rowsWrittenSoFar: number;
    gamesProcessedSoFar: number;
  }) => void;
} = {}): Promise<MatchupIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const intervalMs = opts.intervalMs ?? 250;
  const result: MatchupIngestResult = {
    gamesProcessed: 0,
    gamesSkipped: 0,
    rowsWritten: 0,
    errors: [],
  };
  const now = new Date();
  const dateFrom = opts.dateFrom ?? new Date(now.getTime() - 7 * 86_400_000);
  const dateTo = opts.dateTo ?? now;
  const games = await prisma.game.findMany({
    where: {
      date: { gte: dateFrom, lte: dateTo },
      homeScore: { not: null }, // finished only
      awayScore: { not: null },
    },
    select: {
      id: true,
      externalId: true,
      date: true,
      defenderMatchups: { take: 1, select: { id: true } },
    },
    orderBy: { date: "asc" },
  });
  const refreshCutoff =
    typeof opts.forceRefreshDays === "number"
      ? new Date(now.getTime() - opts.forceRefreshDays * 86_400_000)
      : null;
  for (let i = 0; i < games.length; i++) {
    if (typeof opts.maxGames === "number" && result.gamesProcessed >= opts.maxGames) break;
    const g = games[i];
    // Convert externalId to NBA's 10-digit gameId. We accept both
    // `nbagame_0022300123` and `nba_0022300123` formats (mirrors the
    // logic in nbaPlayerGameLogs.ts).
    const raw = g.externalId.replace(/^nbagame_|^nba_/, "");
    if (!/^\d{10}$/.test(raw)) {
      result.gamesSkipped++;
      continue;
    }
    // Skip already-ingested unless within the forceRefresh window.
    if (g.defenderMatchups.length > 0) {
      if (!refreshCutoff || g.date < refreshCutoff) {
        result.gamesSkipped++;
        continue;
      }
      // Force-refresh path falls through to re-fetch.
    }
    result.gamesProcessed++;
    try {
      const r = await ingestOneGameMatchups({
        refresh: g.defenderMatchups.length > 0,
        gameDbId: g.id,
        gameExternalId10: raw,
        fetchImpl,
      });
      result.rowsWritten += r.rowsWritten;
      if (r.error) result.errors.push(`${g.externalId}: ${r.error}`);
    } catch (e) {
      stopOnDatabaseOutage(e);
      result.errors.push(`${g.externalId}: ${(e as Error).message}`);
    }
    opts.onProgress?.({
      index: i,
      total: games.length,
      rowsWrittenSoFar: result.rowsWritten,
      gamesProcessedSoFar: result.gamesProcessed,
    });
    // Inter-call sleep — see `intervalMs` doc above. Skipped on the
    // last iteration to avoid wasting wall time at the end.
    if (i < games.length - 1 && intervalMs > 0) {
      await sleep(intervalMs);
    }
  }
  // Fire the aggregation recompute once we've added new rows.
  // Single-flight guarded — overlapping ingests share one recompute.
  if (result.rowsWritten > 0) {
    triggerDefenderEffectsRecompute().catch((e) => {
      // eslint-disable-next-line no-console
      console.warn(
        `[defenderEffects] recompute after ingest failed: ${(e as Error).message}`,
      );
    });
  }
  return result;
}

// Single-flight async trigger. Mirrors the pattern in
// `nbaPlayerGameLogs.ts:triggerTeammateEffectsRecompute()`.
let recomputeInFlight: Promise<void> | null = null;
export async function triggerDefenderEffectsRecompute(): Promise<void> {
  if (recomputeInFlight) return recomputeInFlight;
  // Lazy import keeps the dependency one-way (ingest → analytics).
  const { recomputeDefenderEffects } = await import(
    "../analytics/defenderEffects"
  );
  recomputeInFlight = (async () => {
    try {
      const r = await recomputeDefenderEffects(prisma);
      // eslint-disable-next-line no-console
      console.log(
        `[defenderEffects] recomputed: ${r.pairsWritten} pairs · ${r.pairsSkipped} skipped`,
      );
    } finally {
      recomputeInFlight = null;
    }
  })();
  return recomputeInFlight;
}
