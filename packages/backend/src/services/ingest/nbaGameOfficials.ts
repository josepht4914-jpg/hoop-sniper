// Officials ingest from NBA's `boxscoresummaryv2` endpoint.
//
// Endpoint: https://stats.nba.com/stats/boxscoresummaryv2?GameID=...
// Response includes a `Officials` resultSet with one row per ref:
//   OFFICIAL_ID, FIRST_NAME, LAST_NAME, JERSEY_NUM
// Three rows per game (crew chief, referee, umpire) — JERSEY_NUM
// indicates role (lower jersey = senior). We don't currently use
// jersey for role — just store sequential 1/2/3 by row order.
//
// Pre-tip ref data lives only on the official Referee Assignments
// HTML page, which we deliberately skip here (separate scraper if/when
// we want pre-tip factor emission). For now, the factor only fires
// for games whose officials have been ingested via boxscoresummaryv2,
// which means it lights up on already-played games (used by the
// calibration loop) and on yesterday's slate. Tonight's slate won't
// have officials tagged until after tipoff — by design, as a brittleness
// hedge.

import { stopOnDatabaseOutage } from "../observability/databaseAvailability";
import prisma from "../../db";

const STATS_BASE = "https://stats.nba.com/stats/boxscoresummaryv2";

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

interface ResultSet {
  name: string;
  headers: string[];
  rowSet: Array<unknown[]>;
}

interface SummaryResponse {
  resultSets?: ResultSet[];
}

export interface OfficialsIngestResult {
  gamesProcessed: number;
  gamesSkipped: number; // already had officials OR no game-id mapping
  rowsWritten: number;
  errors: string[];
}

async function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

async function fetchSummary(
  gameId10: string,
  fetchImpl: typeof fetch,
): Promise<SummaryResponse | null> {
  const url = `${STATS_BASE}?GameID=${gameId10}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetchImpl(url, {
      headers: STATS_HEADERS,
      signal: controller.signal,
    });
    if (res.status === 429) {
      // Rate-limited retry gets its own abort timer — a signal-less
      // retry on a wedged socket would hang the whole game-walk (the
      // outer timer only guards the first attempt).
      await sleep(5_000);
      const retryController = new AbortController();
      const retryTimer = setTimeout(() => retryController.abort(), 25_000);
      try {
        const retry = await fetchImpl(url, {
          headers: STATS_HEADERS,
          signal: retryController.signal,
        });
        if (!retry.ok) return null;
        return (await retry.json()) as SummaryResponse;
      } finally {
        clearTimeout(retryTimer);
      }
    }
    if (!res.ok) return null;
    return (await res.json()) as SummaryResponse;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Extract the (officialId, name) tuples for one game's response.
// Returns an empty array when the response shape doesn't match what
// we expect — best-effort, no throwing.
function parseOfficials(
  data: SummaryResponse,
): Array<{ externalId: string; name: string }> {
  const rs = data.resultSets?.find((r) => r.name === "Officials");
  if (!rs) return [];
  const idIdx = rs.headers.indexOf("OFFICIAL_ID");
  const firstIdx = rs.headers.indexOf("FIRST_NAME");
  const lastIdx = rs.headers.indexOf("LAST_NAME");
  if (idIdx < 0 || firstIdx < 0 || lastIdx < 0) return [];
  const out: Array<{ externalId: string; name: string }> = [];
  for (const row of rs.rowSet ?? []) {
    const officialId = row[idIdx];
    const firstName = row[firstIdx];
    const lastName = row[lastIdx];
    if (officialId == null || !firstName || !lastName) continue;
    out.push({
      externalId: String(officialId),
      name: `${String(firstName)} ${String(lastName)}`.trim(),
    });
  }
  return out;
}

async function ingestOneGameOfficials(opts: {
  gameDbId: string;
  gameExternalId10: string;
  fetchImpl: typeof fetch;
}): Promise<{ rowsWritten: number; error?: string }> {
  const { gameDbId, gameExternalId10, fetchImpl } = opts;
  const data = await fetchSummary(gameExternalId10, fetchImpl);
  if (!data) return { rowsWritten: 0, error: "no boxscoresummaryv2 payload" };
  const refs = parseOfficials(data);
  if (refs.length === 0) {
    return { rowsWritten: 0, error: "Officials resultSet empty" };
  }
  let rowsWritten = 0;
  for (let i = 0; i < refs.length; i++) {
    const r = refs[i];
    try {
      const official = await prisma.official.upsert({
        select: { id: true },
        where: { externalId: r.externalId },
        create: { externalId: r.externalId, name: r.name },
        update: { name: r.name },
      });
      await prisma.gameOfficial.upsert({
        where: {
          gameId_officialId: { gameId: gameDbId, officialId: official.id },
        },
        create: { gameId: gameDbId, officialId: official.id, role: i + 1 },
        update: { role: i + 1 },
      });
      rowsWritten++;
    } catch (e) {
      stopOnDatabaseOutage(e);
      // Per-row errors don't sink the batch.
    }
  }
  return { rowsWritten };
}

// Walk a window of finished games and ingest officials for any that
// don't already have GameOfficial rows. Slow on cold start (~250ms
// per game with the inter-call sleep), cheap on warm runs.
//
// `onProgress` (optional) — called every game so callers (cold-start
// backfill scripts) can stream progress without modifying the ingester.
// `bailOnConsecutiveFailures` (default 25) — if N consecutive games
// return null payloads (NBA.com blocking the IP / rate-limited / DNS
// flapping), exit early instead of grinding through the whole window.
// Each failed fetch costs the full 25s timeout, so 25 in a row =
// ~10 minutes of dead air before this kicks in. Set to 0 to disable.
export async function ingestNbaGameOfficials(opts: {
  fetchImpl?: typeof fetch;
  dateFrom?: Date;
  dateTo?: Date;
  onProgress?: (info: {
    processed: number;
    total: number;
    skipped: number;
    rowsWritten: number;
    consecutiveFailures: number;
    lastError?: string;
  }) => void;
  bailOnConsecutiveFailures?: number;
} = {}): Promise<OfficialsIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const bailThreshold = opts.bailOnConsecutiveFailures ?? 25;
  const result: OfficialsIngestResult = {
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
      homeScore: { not: null },
      awayScore: { not: null },
    },
    select: {
      id: true,
      externalId: true,
      gameOfficials: { take: 3, select: { officialId: true } },
    },
    orderBy: { date: "asc" },
  });
  let consecutiveFailures = 0;
  for (const g of games) {
    const raw = g.externalId.replace(/^nbagame_|^nba_/, "");
    if (!/^\d{10}$/.test(raw)) {
      result.gamesSkipped++;
      continue;
    }
    if (new Set(g.gameOfficials.map(ref => ref.officialId)).size >= 3) {
      result.gamesSkipped++;
      continue;
    }
    let lastErr: string | undefined;
    try {
      const r = await ingestOneGameOfficials({
        gameDbId: g.id,
        gameExternalId10: raw,
        fetchImpl,
      });
      result.rowsWritten += r.rowsWritten;
      if (r.error) {
        result.errors.push(`${g.externalId}: ${r.error}`);
        lastErr = r.error;
      }
      result.gamesProcessed++;
      // Track NBA.com block: rowsWritten=0 + error string = upstream
      // failure. Real "we tried but the response was empty" still
      // counts as failure for bailout purposes — same root cause.
      if (r.rowsWritten === 0) consecutiveFailures++;
      else consecutiveFailures = 0;
    } catch (e) {
      stopOnDatabaseOutage(e);
      const msg = (e as Error).message;
      result.errors.push(`${g.externalId}: ${msg}`);
      lastErr = msg;
      consecutiveFailures++;
    }
    if (opts.onProgress) {
      opts.onProgress({
        processed: result.gamesProcessed,
        total: games.length,
        skipped: result.gamesSkipped,
        rowsWritten: result.rowsWritten,
        consecutiveFailures,
        lastError: lastErr,
      });
    }
    if (bailThreshold > 0 && consecutiveFailures >= bailThreshold) {
      result.errors.push(
        `bailing after ${consecutiveFailures} consecutive failures — likely NBA.com IP block / rate limit. Resume later.`,
      );
      break;
    }
    await sleep(250);
  }
  // Fire the foul-stats recompute when new rows landed.
  if (result.rowsWritten > 0) {
    triggerRefereeStatsRecompute().catch((e) => {
      // eslint-disable-next-line no-console
      console.warn(
        `[refereeStats] recompute after ingest failed: ${(e as Error).message}`,
      );
    });
  }
  return result;
}

// Single-flight async trigger for the per-ref stats aggregator.
// Mirrors the pattern used by triggerDefenderEffectsRecompute /
// triggerTeammateEffectsRecompute. Multiple ingests landing close
// together share a single recompute.
let recomputeInFlight: Promise<void> | null = null;
export async function triggerRefereeStatsRecompute(): Promise<void> {
  if (recomputeInFlight) return recomputeInFlight;
  const { recomputeRefereeFoulStats } = await import(
    "../analytics/refereeEffects"
  );
  recomputeInFlight = (async () => {
    try {
      const r = await recomputeRefereeFoulStats(prisma);
      // eslint-disable-next-line no-console
      console.log(
        `[refereeStats] recomputed: ${r.refsProcessed} refs · ${r.rowsWritten} stats rows`,
      );
    } finally {
      recomputeInFlight = null;
    }
  })();
  return recomputeInFlight;
}
