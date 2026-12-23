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

// Shared by the API and scheduler within one worker. Healthy production reads
// incur no extra SQL. After a connection failure, one SELECT reopens traffic.
export class DatabaseAvailability {
  private retryAt = 0;
  private startedAt = 0;
  private inFlight?: Promise<void>;

  constructor(private readonly db: PrismaClient) {}

  unavailable(): void {
    this.retryAt = Date.now() + COOLDOWN_MS;
  }

  // Coalesce overlapping scheduler and readiness probes. A successful *late*
  // connection still restores service after the HTTP deadline, but a stalled
  // driver must not permanently prevent subsequent recovery attempts.
  probe(): Promise<void> {
    if (this.inFlight && Date.now() - this.startedAt < COOLDOWN_MS) return this.inFlight;
    this.startedAt = Date.now();
    const attempt = Promise.resolve().then(() => this.db.$queryRaw`SELECT 1`).then(
      () => {
        if (this.inFlight === attempt) {
          this.inFlight = undefined;
          this.retryAt = 0;
        }
      },
      (error: unknown) => {
        if (this.inFlight === attempt) {
          this.inFlight = undefined;
          this.unavailable();
        }
        throw error;
      },
    );
    this.inFlight = attempt;
    return attempt;
  }

  async healthy(): Promise<boolean> {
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
