// Keep authoritative snapshots fixed. Refresh provisional board data as
// pregame inputs arrive, preserving the picks readers saw before tipoff.
import type { PrismaClient } from "@prisma/client";
import {
  computeBestBets,
  type BestBetsResult,
} from "./computeBestBets";
import {
  missingSnapshotTable, storeBoard, readSnapshot, saveProvisional, type StoredBoard,
} from "./snapshotStore";

type SnapshotSource = "scheduler" | "route-fallback" | "admin-recompute";

export interface SnapshotResult {
  expiresAt?: number;
  result: BestBetsResult;
  source: SnapshotSource;
  // True when served from storage or memory without recomputing the board.
  cached: boolean;
  // True when daily_best_bet_snapshots doesn't exist yet (schema not
  // pushed). Caller surfaces this to the admin without blowing up the
  // public page — same pattern as c85cb96 commit's defensive admin.
  schemaMissing?: boolean;
  slateDate: string;
}

interface Logger {
  info?: (...a: unknown[]) => void;
  warn?: (...a: unknown[]) => void;
  error?: (...a: unknown[]) => void;
}

// Central-time YYYY-MM-DD for the given Date. Matches the same key
// the bestBetsEmail scheduler uses, so the scheduler's write and the
// route's read agree on which day this is.
export function slateDateCT(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

const pending = new WeakMap<PrismaClient, Map<string, Promise<SnapshotResult>>>();
// Keep an old in-flight read from becoming the new board after a worker
// publish. Older provisional rows must refresh on the next actual visit.
const published = new WeakMap<PrismaClient, number>();
export function invalidateProvisional(prisma: PrismaClient) {
  pending.delete(prisma);
  published.set(prisma, Date.now());
}
type ReadOptions = { logger?: Logger; now?: Date };

export async function getOrComputeSnapshot(
  prisma: PrismaClient,
  opts: ReadOptions = {},
): Promise<SnapshotResult> {
  const now = opts.now ?? new Date();
  const slateDate = slateDateCT(now);
  let reads = pending.get(prisma);
  if (!reads) {
    reads = new Map();
    pending.set(prisma, reads);
  }
  const readKey = opts.now ? `${slateDate}:${+now}` : slateDate;
  const current = reads.get(readKey);
  if (current) return current;
  const task = readBoard(prisma, opts, slateDate, now);
  reads.set(readKey, task);
  try {
    return await task;
  } finally {
    if (reads.get(readKey) === task) reads.delete(readKey);
  }
}

function freezeStarted<T extends { gameId: string; gameDate: string }>(
  previous: T[], fresh: T[], now: Date, limit: number,
): T[] {
  const locked = previous.filter(b => Date.parse(b.gameDate) <= +now);
  // New rows have already passed the schedule and prior-tip checks.
  const open = fresh.filter(b => Date.parse(b.gameDate) > +now);
  return [...open.slice(0, limit), ...locked];
}

// The old producer labeled a spread-derived probability as a book
// moneyline. Remove those rows on read without mutating stored history.
function savedBoard(payload: unknown): BestBetsResult | null {
  if (!payload || typeof payload !== "object") return null;
  const board = payload as Partial<BestBetsResult>;
  const lines = board.gameBets ?? [];
  const hasGame = (row: { gameId: string }) =>
    typeof row?.gameId === "string" && !!row.gameId.trim();
  if (!Array.isArray(board.data) || !board.data.every(hasGame) ||
      !Array.isArray(lines) || !lines.every(hasGame)) return null;
  const gameBets = lines.filter(b =>
    b.market !== "moneyline" ||
    (typeof b.bookSource === "string" && !!b.bookSource.trim() &&
     b.bookSource !== "implied" &&
     !(typeof b.rationale === "string" && /spread-implied/i.test(b.rationale))));
  const count = (n: unknown, size: number) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= size ? n : size;
  return {
    data: board.data, gameBets,
    totalQualifying: count(board.totalQualifying, board.data.length),
    totalQualifyingGames: count(board.totalQualifyingGames, lines.length) - (lines.length - gameBets.length),
  };
}

async function readBoard(
  prisma: PrismaClient, opts: ReadOptions, slateDate: string, now: Date,
): Promise<SnapshotResult> {
  const generation = pending.get(prisma);
  let previous: BestBetsResult | undefined;
  let computedAt: Date | undefined;
  let existing: StoredBoard | null;
  try {
    existing = await readSnapshot(prisma, slateDate);
  } catch (err) {
    if (!missingSnapshotTable(err)) throw err;
    opts.logger?.warn?.({ bestBetsSnapshot: "schema-missing" });
    const result = await computeBestBets(prisma, now);
    return { result, source: "route-fallback", cached: false, schemaMissing: true, slateDate };
  }
  if (existing && existing.computedAt > now) {
    // A historical request cannot see or replace a later saved board.
    const result = await computeBestBets(prisma, now);
    return { result, source: "route-fallback", cached: false, slateDate };
  }
  if (existing) {
    const saved = savedBoard(existing.payload);
    if (!saved) {
      // Never report a broken payload as an empty slate. Leave the
      // authoritative record intact for inspection by the operator.
      const result = await computeBestBets(prisma, now);
      return { result, source: "route-fallback", cached: false, slateDate };
    }
    previous = saved;
    computedAt = existing.computedAt;
    // Even an empty board requires a full-slate model read to rebuild.
    // New writes invalidate immediately. Otherwise bound the cost of
    // repeated requests independently of the number of qualifying props.
    const ttl = 15 * 60_000;
    const changed = !opts.now && (published.get(prisma) ?? 0) >= +computedAt;
    if (existing.source !== "route-fallback" || (!changed && +now - +computedAt < ttl)) {
      return { result: previous, source: existing.source as SnapshotSource, cached: true, slateDate,
        expiresAt: existing.source === "route-fallback" ? +computedAt + ttl : undefined };
    }
  }

  const live = await refreshBoard(prisma, now, previous);
  if (generation !== pending.get(prisma)) {
    throw Object.assign(new Error("Board changed during refresh."), { statusCode: 503 });
  }
  try {
    const data = {
      payload: live,
      source: "route-fallback",
      computedAt: now,
      pickCount: live.data.length,
      gameBetCount: live.gameBets.length,
    };
    // Avoid overwriting an admin snapshot created during a slow refresh.
    const written = await saveProvisional(prisma, slateDate, data, computedAt);
    if (!written) {
      const latest = await readSnapshot(prisma, slateDate);
      // The competing write may be newer than our replay cutoff.
      const saved = latest && latest.computedAt <= now ? savedBoard(latest.payload) : null;
      // An older in-flight insert can win the unique key after invalidation.
      // Never cache it as the winning board. Retry the guarded update just once.
      if (latest?.source === "route-fallback" && latest.computedAt <= now &&
          (published.get(prisma) ?? 0) >= +latest.computedAt && generation === pending.get(prisma)) {
        await saveProvisional(prisma, slateDate, data, latest.computedAt);
      } else if (latest && saved) return {
        result: saved,
        source: latest.source as SnapshotSource, cached: true, slateDate,
      };
    }
    if (written) opts.logger?.info?.({
      bestBetsSnapshot: "wrote-fallback",
      slateDate,
      pickCount: live.data.length,
      gameBetCount: live.gameBets.length,
    });
  } catch (writeErr) {
    // Write failure shouldn't deny the user their picks. Log and
    // continue with live data.
    opts.logger?.error?.({
      bestBetsSnapshot: "write-failed",
      code: (writeErr as { code?: string } | null)?.code,
    });
  }
  return {
    result: live,
    source: "route-fallback",
    cached: false,
    slateDate,
  };
}

async function refreshBoard(prisma: PrismaClient, now: Date, previous?: BestBetsResult) {
  // A postponement may keep its game ID. Require fresh evidence after
  // the last archived tip across both markets before re-opening it.
  const archivedTips = new Map<string, number>();
  if (previous) for (const row of [...previous.data, ...previous.gameBets]) {
    const tip = Date.parse(row.gameDate);
    if (tip <= +now) archivedTips.set(row.gameId, Math.max(tip, archivedTips.get(row.gameId) ?? 0));
  }
  const live = await computeBestBets(prisma, now, archivedTips);
  if (previous) {
    live.data = freezeStarted(previous.data, live.data, now, 25);
    live.gameBets = freezeStarted(previous.gameBets, live.gameBets, now, 10);
    live.totalQualifying = Math.max(live.totalQualifying, live.data.length);
    live.totalQualifyingGames = Math.max(live.totalQualifyingGames, live.gameBets.length);
  }
  return live;
}

// Recompute only open picks. Started games retain their published records.
export async function writeSnapshot(
  prisma: PrismaClient,
  source: SnapshotSource,
  opts: { logger?: Logger; now?: Date } = {},
): Promise<{ result: BestBetsResult; slateDate: string; schemaMissing?: boolean }> {
  const now = opts.now ?? new Date();
  const slateDate = slateDateCT(now);
  let existing: StoredBoard | null;
  try {
    existing = await readSnapshot(prisma, slateDate);
  } catch (err) {
    if (!missingSnapshotTable(err)) throw err;
    return { result: await computeBestBets(prisma, now), slateDate, schemaMissing: true };
  }
  const previous = existing ? savedBoard(existing.payload) : undefined;
  if (previous === null || (existing && existing.computedAt > now)) {
    throw new Error("Cannot replace an invalid or newer daily board");
  }
  const result = await refreshBoard(prisma, now, previous);
  try {
    const written = await storeBoard(prisma, slateDate, {
      payload: result, source, computedAt: now,
      pickCount: result.data.length, gameBetCount: result.gameBets.length,
    }, existing ?? undefined);
    if (!written) throw new Error("Daily board changed during refresh. Reload before retrying.");
    invalidateProvisional(prisma);
    opts.logger?.info?.({
      bestBetsSnapshot: "wrote",
      slateDate,
      source,
      pickCount: result.data.length,
      gameBetCount: result.gameBets.length,
    });
    return { result, slateDate };
  } catch (err) {
    if (missingSnapshotTable(err)) {
      opts.logger?.warn?.({
        bestBetsSnapshot: "schema-missing-on-write",
        source,
      });
      return { result, slateDate, schemaMissing: true };
    }
    throw err;
  }
}

// Daily records are immutable evidence. Check the open rows against the
// current schedule and reports before showing them to visitors, without
// rewriting the stored picks or removing games that have already tipped.
export async function currentBoard(prisma: PrismaClient, snapshot: SnapshotResult, now = Date.now()) {
  const board = snapshot.result;
  const ids = [...new Set([...board.data, ...board.gameBets]
    .filter(p => Date.parse(p.gameDate) > now).map(p => p.gameId))];
  if (!ids.length) return board;
  const games = await prisma.game.findMany({
    where: { id: { in: ids }, homeScore: null, awayScore: null },
    select: { id: true, date: true, matchupAnalyses: { take: 1, select: { generatedAt: true } } },
  });
  const active = new Map(games.map(g => [g.id, g]));
  const keep = (row: { gameId: string; gameDate: string; generatedAt?: string }) => {
    const tip = Date.parse(row.gameDate);
    if (tip <= now) return true;
    const game = active.get(row.gameId);
    if (!game || +game.date !== tip) return false;
    const latest = game.matchupAnalyses[0]?.generatedAt;
    return !latest || !(+latest > Date.parse(row.generatedAt ?? ""));
  };
  const data = board.data.filter(keep), gameBets = board.gameBets.filter(keep);
  return { data, gameBets,
    totalQualifying: board.totalQualifying - (board.data.length - data.length),
    totalQualifyingGames: board.totalQualifyingGames - (board.gameBets.length - gameBets.length),
  };
}
