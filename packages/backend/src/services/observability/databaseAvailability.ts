import { Prisma, type PrismaClient } from "@prisma/client";

// The query engine can omit errorCode when its first connection fails.
// Match the driver's transport messages only on initialization failures.
// Ordinary application errors, credentials and pool timeouts stay distinct.
export function databaseConnectionCode(err: unknown): string | undefined {
  if (err instanceof Prisma.PrismaClientKnownRequestError) return err.code;
  if (!(err instanceof Prisma.PrismaClientInitializationError)) return undefined;
  if (err.errorCode != null) return err.errorCode;
  if (/^Can't reach database server at /im.test(err.message)) return "P1001";
  if (/^The database server at .+ was reached but timed out/im.test(err.message)) return "P1002";
  return undefined;
}

const COOLDOWN_MS = 30_000;
const HEALTH_TIMEOUT_MS = 2_000;
const QUOTA_COOLDOWN_MS = 60 * 60_000;

function quotaMessage(error: unknown) {
  return error instanceof Error &&
    /\b(?:quota (?:has been )?(?:exceeded|exhausted|overage)|exceeded (?:(?:its|the|your|free|monthly|data|transfer|compute|time) ){0,6}quota)\b/i.test(error.message);
}

// A sportsbook or model provider may have its own quota. Only a Prisma
// failure or a rejected database probe can pause access to Postgres.
export function isDatabaseQuotaError(error: unknown): boolean {
  return (error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientInitializationError) && quotaMessage(error);
}

// A single denied write must stop the entire ingest batch. Do not
// multiply connection attempts by the number of players, stats or games.
export function stopOnDatabaseOutage(error: unknown) {
  const code = databaseConnectionCode(error);
  if (code === "P1001" || code === "P1002" || isDatabaseQuotaError(error)) throw error;
}

// Shared by the API and scheduler within one worker. Healthy production reads
// incur no extra SQL. After a connection failure, one SELECT reopens traffic.
export class DatabaseAvailability {
  private retryAt = 0;
  private startedAt = 0;
  private inFlight?: Promise<void>;

  constructor(private readonly db: PrismaClient) {}

  get retryAfterMs(): number {
    return Math.max(0, this.retryAt - Date.now());
  }

  unavailable(error?: unknown): void {
    const quota = quotaMessage(error);
    // A probe started before a quota denial must not clear it on late success.
    if (quota) this.inFlight = undefined;
    this.retryAt = Math.max(this.retryAt, Date.now() + (quota ? QUOTA_COOLDOWN_MS : COOLDOWN_MS));
  }

  // Coalesce overlapping scheduler and readiness probes. A successful *late*
  // connection still restores service after the HTTP deadline, but a stalled
  // driver must not permanently prevent subsequent recovery attempts.
  probe(): Promise<void> {
    if (this.inFlight && Date.now() - this.startedAt < COOLDOWN_MS) return this.inFlight;
    // Health checks and worker batches must share the same negative cache.
    // Never report success from memory on a readiness check.
    if (this.retryAfterMs) return Promise.reject(new Error("Database retry pending"));
    this.startedAt = Date.now();
    const attempt = Promise.resolve().then(() => this.db.$queryRaw`SELECT 1`).then(
      () => {
        if (this.inFlight === attempt) {
          this.inFlight = undefined;
          this.retryAt = 0;
        } else if (this.retryAfterMs) {
          // A quota denial superseded this probe while the worker waited.
          throw new Error("Database retry pending");
        }
      },
      (error: unknown) => {
        if (this.inFlight === attempt) {
          this.inFlight = undefined;
          this.unavailable(error);
        }
        throw error;
      },
    );
    this.inFlight = attempt;
    return attempt;
  }

  async healthy(): Promise<boolean> {
    if (this.retryAfterMs && !this.inFlight) return false;
    const attempt = this.probe();
    let deadline: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        attempt.then(() => true, () => false),
        new Promise<boolean>(resolve => {
          deadline = setTimeout(() => {
            if (this.inFlight === attempt) this.unavailable();
            resolve(false);
          }, HEALTH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }

  async allowRead(): Promise<boolean> {
    if (!this.retryAt) return true;
    if (Date.now() < this.retryAt) return false;
    return this.healthy();
  }
}
