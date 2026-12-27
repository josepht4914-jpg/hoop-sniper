import { PrismaClient, Prisma } from "@prisma/client";
import { databaseConnectionCode, isDatabaseQuotaError } from "./services/observability/databaseAvailability";

// Transient-error retry layer for Postgres connections.
//
// History: when production ran on Neon serverless Postgres, compute
// auto-suspended after ~5 minutes of inactivity. The first query
// after suspend had to wait 1-3 seconds for compute to wake up; if
// Prisma's connection timeout fired first, it threw P1001 "Can't
// reach database server" and a paying user saw a 500. The
// `withRetry` helper below was added to absorb that.
//
// Post-migration to Azure Database for PostgreSQL Flexible Server
// (May 2026) the DB no longer auto-suspends, so P1001 from cold
// start is no longer the dominant failure mode. The retry layer
// stays useful for OTHER transient cases:
//   - App Service worker scaling/restart (closed connections)
//   - Azure maintenance windows (~5-15 min, periodic)
//   - Pool exhaustion under burst traffic (P2024)
//   - Network blips between App Service and the DB tier
//
// Connection string requirements:
//   - Azure Flexible Server: include `?sslmode=require`
//   - Local docker: no extra params needed
//   - (legacy) Neon: include `-pooler` host suffix and `connect_timeout=30`
const prisma = new PrismaClient({
  log: process.env.NODE_ENV === "development" ? ["query", "warn", "error"] : ["warn", "error"],
});

// Prisma error codes that indicate a TRANSIENT connection issue
// (vs a permanent failure like a bad query). Retrying these is safe
// because the request hasn't been processed by the DB at all — it
// failed at the connection layer.
const TRANSIENT_ERROR_CODES = new Set([
  "P1001", // Can't reach database server (cold start, network blip)
  "P1002", // The database server was reached but timed out
  "P1008", // Operations timed out
  "P1017", // Server has closed the connection (App Service worker restart, Azure maintenance)
  "P2024", // Timed out fetching a new connection from the pool (burst load)
]);

// Only transport failures justify briefly pausing other database reads.
// A slow query or a full connection pool is not proof of an unreachable host.
export function isDatabaseUnreachable(err: unknown): boolean {
  const code = databaseConnectionCode(err);
  return code === "P1001" || code === "P1002";
}

export function isTransientPrismaError(err: unknown): boolean {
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
  const started = Date.now();
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // A fast quota denial can share the same Prisma code as a cold start.
      // Repeating it within milliseconds cannot restore the project's budget.
      if (isDatabaseQuotaError(err) || !isTransientPrismaError(err)) throw err;
      // Do not multiply a multi-second connection timeout by three. Keep
      // the existing short retry path for immediate cold-start failures.
      if (isDatabaseUnreachable(err) && Date.now() - started >= 1_500) throw err;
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
