import { PrismaClient, Prisma } from "@prisma/client";

// Neon serverless Postgres auto-suspends compute after ~5 minutes of
// inactivity to save resources. The first query after suspend has to
// wait for the compute to wake up, which can take 1-3 seconds. If the
// driver's default connection timeout fires before the wake completes,
// Prisma throws P1001 "Can't reach database server" — exactly what
// production has been hitting on /api/games/upcoming.
//
// Two-part defense:
//   1. The PrismaClient is configured with connection pooling and
//      a longer connect timeout via the connection string. The
//      production DATABASE_URL should include `-pooler` and
//      `connect_timeout=30` for Neon. Without those tweaks, even
//      this retry wrapper can't fully mask the cold start.
//   2. The `withRetry` helper wraps prisma calls and auto-retries
//      on the specific error codes Neon emits during a cold start.
//      Three attempts with exponential backoff is enough to cover a
//      typical 2-3 second wake; longer than that means the database
//      is genuinely unreachable and we should fail fast.
const prisma = new PrismaClient({
  log: process.env.NODE_ENV === "development" ? ["query", "warn", "error"] : ["warn", "error"],
});

// Prisma error codes that indicate a TRANSIENT connection issue
// (vs a permanent failure like a bad query). Retrying these is safe
// because the request hasn't been processed by the DB at all — it
// failed at the connection layer.
const TRANSIENT_ERROR_CODES = new Set([
  "P1001", // Can't reach database server (Neon cold start)
  "P1002", // The database server was reached but timed out
  "P1008", // Operations timed out
  "P1017", // Server has closed the connection
  "P2024", // Timed out fetching a new connection from the pool
]);

function isTransientPrismaError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return TRANSIENT_ERROR_CODES.has(err.code);
  }
  if (err instanceof Prisma.PrismaClientInitializationError) {
    // P1001 also surfaces as a PrismaClientInitializationError when
    // it fires during the very first connect of a fresh process.
    return err.errorCode === undefined || TRANSIENT_ERROR_CODES.has(err.errorCode);
  }
  return false;
}

/**
 * Retry helper for transient Prisma connection errors. Use it to wrap
 * prisma calls in routes/services that face users — the cost of one
 * extra round trip on a cold start is much smaller than the cost of
 * a 500 to a paying user.
 *
 * Default: 3 attempts, exponential backoff starting at 200ms. Total
 * worst-case latency added: ~600ms on a cold start, near-zero on
 * the warm path (one extra try-catch frame).
 *
 * Usage:
 *   const games = await withRetry(() => prisma.game.findMany({...}));
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const baseDelay = options.baseDelayMs ?? 200;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientPrismaError(err)) throw err;
      if (i === attempts - 1) break;
      const delay = baseDelay * Math.pow(2, i); // 200ms, 400ms, 800ms…
      // eslint-disable-next-line no-console
      console.warn(
        `[prisma-retry] attempt ${i + 1}/${attempts} failed (${(err as { code?: string }).code ?? "unknown"}); retrying in ${delay}ms`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

export default prisma;
