// Keep authoritative snapshots fixed. Refresh provisional board data as
// pregame inputs arrive, preserving the picks readers saw before tipoff.
import type { PrismaClient } from "@prisma/client";
import {
  computeBestBets,
  type BestBetsResult,
} from "./computeBestBets";
import { isMissingTableError } from "../util/schemaErrors";

type SnapshotSource = "scheduler" | "route-fallback" | "admin-recompute";

export interface SnapshotResult {
  expiresAt?: number;
  result: BestBetsResult;
  source: SnapshotSource;
  // True when this came from the snapshot table (the user request
  // didn't pay the cost of a recompute). False when we live-computed
  // because no snapshot existed for today OR the table is missing.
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
  let previous: BestBetsResult | undefined;
  let computedAt: Date | undefined;
  try {
    const existing = await prisma.dailyBestBetSnapshot.findUnique({
      where: { slateDate },
      select: { payload: true, source: true, computedAt: true },
    });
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
  } catch (err) {
    if (isMissingTableError(err)) {
      // Schema not pushed. Compute live, don't try to persist, surface
      // the diagnostic on the result so admin UI can flag it.
      opts.logger?.warn?.({
        bestBetsSnapshot: "schema-missing",
        hint: "run `npx prisma db push --skip-generate` to create daily_best_bet_snapshots",
      });
      const live = await computeBestBets(prisma, now);
      return {
        result: live,
        source: "route-fallback",
        cached: false,
        schemaMissing: true,
        slateDate,
      };
    }
    throw err;
  }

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
  try {
    const data = {
      payload: live as unknown as object,
      source: "route-fallback",
      computedAt: now,
      pickCount: live.data.length,
      gameBetCount: live.gameBets.length,
    };
    // Avoid overwriting an admin snapshot created during a slow refresh.
    const write = computedAt
      ? await prisma.dailyBestBetSnapshot.updateMany({
          where: { slateDate, source: "route-fallback", computedAt }, data,
        })
      : await prisma.dailyBestBetSnapshot.createMany({
          data: [{ slateDate, ...data }], skipDuplicates: true,
        });
    if (!write.count) {
      const latest = await prisma.dailyBestBetSnapshot.findUnique({
        where: { slateDate }, select: { payload: true, source: true, computedAt: true },
      });
      // The competing write may be newer than our replay cutoff.
      const saved = latest && latest.computedAt <= now ? savedBoard(latest.payload) : null;
      if (latest && saved) return {
        result: saved,
        source: latest.source as SnapshotSource, cached: true, slateDate,
      };
    }
    if (write.count) opts.logger?.info?.({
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
      err: (writeErr as Error).message,
    });
  }
  return {
    result: live,
    source: "route-fallback",
    cached: false,
    slateDate,
  };
}

// Authoritative write path used by the 2pm CT scheduler (and the
// admin recompute endpoint). Always overwrites today's row — the
// 2pm-fresh compute is more current than whatever the morning fallback
// wrote against pre-noon NBA data.
export async function writeSnapshot(
  prisma: PrismaClient,
  source: SnapshotSource,
  opts: { logger?: Logger; now?: Date } = {},
): Promise<{ result: BestBetsResult; slateDate: string; schemaMissing?: boolean }> {
  const now = opts.now ?? new Date();
  const slateDate = slateDateCT(now);
  const result = await computeBestBets(prisma, now);
  try {
    await prisma.dailyBestBetSnapshot.upsert({
      where: { slateDate },
      update: {
        payload: result as unknown as object,
        source,
        computedAt: now,
        pickCount: result.data.length,
        gameBetCount: result.gameBets.length,
      },
      create: {
        slateDate,
        payload: result as unknown as object,
        source,
        computedAt: now,
        pickCount: result.data.length,
        gameBetCount: result.gameBets.length,
      },
    });
    opts.logger?.info?.({
      bestBetsSnapshot: "wrote",
      slateDate,
      source,
      pickCount: result.data.length,
      gameBetCount: result.gameBets.length,
    });
    return { result, slateDate };
  } catch (err) {
    if (isMissingTableError(err)) {
      opts.logger?.warn?.({
        bestBetsSnapshot: "schema-missing-on-write",
        source,
        hint: "run `npx prisma db push --skip-generate`",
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
