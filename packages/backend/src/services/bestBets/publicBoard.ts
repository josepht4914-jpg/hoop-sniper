import type { FastifyBaseLogger } from "fastify";
import prisma, { withRetry } from "../../db";
import { currentBoard, getOrComputeSnapshot, invalidateProvisional, slateDateCT, type SnapshotResult } from "./bestBetsSnapshot";

// One per process, shared by Atom, Dashboard and Best Bets. No background
// work. Scheduled publications and operator writes explicitly invalidate it.
let cached: SnapshotResult | undefined;
let pending: { day: string; request: Promise<SnapshotResult> } | undefined;

export function clearPublicBoard() {
  invalidateProvisional(prisma);
  cached = undefined;
  pending = undefined;
}

export async function publicBoard(logger: FastifyBaseLogger): Promise<SnapshotResult> {
  const day = slateDateCT();
  if (cached?.slateDate === day && (cached.expiresAt ?? 0) > Date.now()) return cached;
  if (pending?.day === day) return pending.request;
  const request: Promise<SnapshotResult> = read(day, logger).then(snapshot => {
    if (request !== pending?.request) throw refreshing();
    // Even an empty, memory-only fallback paid for a full slate read.
    // Keep its diagnostic and apply the same tip, day and publish limits.
    cached = { ...snapshot, cached: true };
    return snapshot;
  }).finally(() => {
    if (pending?.request === request) pending = undefined;
  });
  pending = { day, request };
  return request;
}

function refreshing() {
  return Object.assign(new Error("The board is refreshing. Try again shortly."), { statusCode: 503 });
}

async function read(day: string, logger: FastifyBaseLogger): Promise<SnapshotResult> {
  const snapshot = await withRetry(() => getOrComputeSnapshot(prisma, { logger }));
  // Fresh computes already selected games and reports. Only saved boards
  // need a compact lookup. Coalesce this validation along with the read.
  const result = snapshot.cached ? await currentBoard(prisma, snapshot) : snapshot.result;
  const now = Date.now();
  const open = [...result.data, ...result.gameBets].map(b => Date.parse(b.gameDate)).filter(t => t > now);
  const expiresAt = Math.min(snapshot.expiresAt ?? Infinity, ...open, now + 15 * 60_000);
  if (day !== snapshot.slateDate || day !== slateDateCT() || expiresAt <= now) throw refreshing();
  return { ...snapshot, result, expiresAt };
}
