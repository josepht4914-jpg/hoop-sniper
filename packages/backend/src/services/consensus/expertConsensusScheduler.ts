// The backend schedules one sequential consensus pass alongside each
// slate batch. Keeping this timer-free lets the database sleep between
// refresh windows. Admin triggers share the same in-flight guard.
import type { PrismaClient } from "@prisma/client";
import { isDatabaseQuotaError } from "../observability/databaseAvailability";
import {
  checkStaleSources,
  cleanupUnmatchedExpertPickDuplicates,
  fetchExpertConsensus,
} from "./expertConsensus";
import { reconcileExpertPicks } from "./expertSourceAccuracy";

const UPCOMING_LOOKAHEAD_MS = 30 * 3600 * 1000;
let cleaned = false;
let inFlightTick = false;

export interface RefreshTickResult {
  scanned: number;
  refreshed: number;
  skipped: number;
  errors: string[];
}

// Refresh the upcoming slate while each game is still pre-tip.
// Sequential to keep CLI subprocess count low. Returns a summary so
// callers (admin panel, tests) can introspect.
export async function runRefreshTick(prisma: PrismaClient): Promise<RefreshTickResult> {
  const result: RefreshTickResult = {
    scanned: 0,
    refreshed: 0,
    skipped: 0,
    errors: [],
  };
  if (inFlightTick) {
    // Skip overlapping ticks. Each tick can take 1-3 minutes for a
    // full slate; if we're still chewing through the previous one
    // when the next interval fires, drop the new one.
    result.errors.push("tick already in flight, skipped");
    return result;
  }
  inFlightTick = true;
  try {
    if (!cleaned) {
      try {
        await cleanupUnmatchedExpertPickDuplicates(prisma);
        cleaned = true;
      } catch (e) {
        if (isDatabaseQuotaError(e)) throw e;
        result.errors.push(`cleanup: ${(e as Error).message}`);
      }
    }
    const now = Date.now();
    const upcoming = await prisma.game.findMany({
      where: {
        date: {
          gt: new Date(now),
          lt: new Date(now + UPCOMING_LOOKAHEAD_MS),
        },
        homeScore: null,
        awayScore: null,
      },
      select: { id: true, date: true },
      take: 30,
      orderBy: { date: "asc" },
    });
    result.scanned = upcoming.length;

    // Refresh EVERY upcoming game on every tick. The upsert pattern in
    // fetchExpertConsensus updates existing rows when a source still
    // has the same pick (cheap), and inserts when a new pick is found.
    // This means newly-published articles get surfaced within one tick
    // window of going live.
    for (const g of upcoming) {
      if (+g.date <= Date.now()) { result.skipped++; continue; }
      try {
        const r = await fetchExpertConsensus(prisma, g.id);
        if (r.errors.length > 0) {
          result.errors.push(`${g.id}: ${r.errors[0]}`);
        }
        result.refreshed++;
        // eslint-disable-next-line no-console
        console.log(
          `[expertConsensus] refreshed ${g.id} · ${r.scanned} slices · ${r.picksWritten} picks`,
        );
      } catch (e) {
        if (isDatabaseQuotaError(e)) throw e;
        result.errors.push(`${g.id}: ${(e as Error).message}`);
      }
    }

    // After refreshing today's slate, reconcile yesterday's picks
    // against actuals — same tick so the leaderboard stays current
    // without us needing a separate cron. Cheap: only walks rows
    // whose game is final and reconciledAt is null.
    try {
      const recon = await reconcileExpertPicks(prisma);
      if (recon.reconciled > 0 || recon.ungradable > 0) {
        // eslint-disable-next-line no-console
        console.log(
          `[expertConsensus] reconciled ${recon.reconciled} hits, ${recon.ungradable} ungradable`,
        );
      }
    } catch (e) {
      if (isDatabaseQuotaError(e)) throw e;
      result.errors.push(`reconcile: ${(e as Error).message}`);
    }
    // Stale-source watchdog (May 2026 audit follow-up). Logs a warning
    // line per registered source that hasn't produced a pick in 24h.
    // Catches silent rot like the covers.com 2026-05-05 outage — that
    // bug went unnoticed for 5 days because the in-memory ring resets
    // on container restart and existing summaries only show what fired
    // recently, not what went missing. The DB-backed check is
    // persistent and surfaces the absence directly. Cheap: one
    // groupBy query, runs once per batch.
    try {
      await checkStaleSources(prisma);
    } catch (e) {
      if (isDatabaseQuotaError(e)) throw e;
      // Don't add to result.errors — health-check failure shouldn't
      // mask the actual refresh+reconcile work above. Just log.
      // eslint-disable-next-line no-console
      console.warn("[expertConsensus] stale-source check failed:", (e as Error).message);
    }
  } finally {
    inFlightTick = false;
  }
  return result;
}
