// Background scheduler that keeps the expert_picks table fresh for
// every upcoming NBA game. Runs on a periodic tick from the backend
// process — no separate worker / cron / external infra required.
//
// Design goals:
//   1. New games entering the schedule (e.g. NBA.com just published
//      tomorrow's slate) get refreshed within one tick window — no
//      manual trigger needed.
//   2. Already-refreshed games don't get hammered. We track when each
//      game was last refreshed and skip if it's still fresh.
//   3. Per-tick concurrency is 1 (refreshes are sequential per game)
//      to avoid spawning many simultaneous Claude CLI subprocesses.
//   4. Failures on one game don't block the rest of the slate.
//
// Cadence:
//   - Initial refresh: kicks off ~10s after process start, gives the
//     server a moment to settle and pages a chance to render before
//     the heavier subprocess work begins.
//   - Steady-state tick: every 20 min. Each tick scans upcoming games
//     and refreshes any that are stale (last refresh > 75 min ago) OR
//     never refreshed. 75 min staleness pairs with the 20 min cadence
//     so most games get refreshed every ~3-4 ticks rather than every
//     tick (saves Claude CLI time for new-content discovery rather
//     than re-extracting unchanged Reddit comments).

import type { PrismaClient } from "@prisma/client";
import {
  checkStaleSources,
  cleanupUnmatchedExpertPickDuplicates,
  fetchExpertConsensus,
} from "./expertConsensus";
import { reconcileExpertPicks } from "./expertSourceAccuracy";

// How often a tick fires. Each tick refreshes EVERY upcoming game — we
// don't skip recently-refreshed ones because articles get edited and
// new picks publish throughout the day. 20 min is the sweet spot:
// short enough that newly-published consensus gets surfaced before
// tip-off, long enough that we're not flooding the source sites or
// burning the Pro Max budget faster than necessary.
const TICK_INTERVAL_MS = 20 * 60 * 1000;

// Window of "upcoming". Slightly negative-skewed so games that just
// started (within 6h ago) still get refreshed — we want consensus
// available even mid-game in case props are still bookable.
const UPCOMING_LOOKAHEAD_MS = 30 * 3600 * 1000;
const UPCOMING_LOOKBEHIND_MS = 6 * 3600 * 1000;

// Wait before the FIRST tick fires after process start. Nonzero so a
// dev restart doesn't immediately spin up a heavy CLI subprocess on
// every code change.
const STARTUP_DELAY_MS = 10 * 1000;

let timer: NodeJS.Timeout | null = null;
let inFlightTick = false;

export interface RefreshTickResult {
  scanned: number;
  refreshed: number;
  skipped: number;
  errors: string[];
}

// Single tick: find upcoming games, refresh whichever are stale.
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
    const now = Date.now();
    const upcoming = await prisma.game.findMany({
      where: {
        date: {
          gte: new Date(now - UPCOMING_LOOKBEHIND_MS),
          lt: new Date(now + UPCOMING_LOOKAHEAD_MS),
        },
        homeScore: null,
      },
      select: { id: true, date: true },
      orderBy: { date: "asc" },
    });
    result.scanned = upcoming.length;

    // Refresh EVERY upcoming game on every tick. The upsert pattern in
    // fetchExpertConsensus updates existing rows when a source still
    // has the same pick (cheap), and inserts when a new pick is found.
    // This means newly-published articles get surfaced within one tick
    // window of going live.
    for (const g of upcoming) {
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
      result.errors.push(`reconcile: ${(e as Error).message}`);
    }
    // Stale-source watchdog (May 2026 audit follow-up). Logs a warning
    // line per registered source that hasn't produced a pick in 24h.
    // Catches silent rot like the covers.com 2026-05-05 outage — that
    // bug went unnoticed for 5 days because the in-memory ring resets
    // on container restart and existing summaries only show what fired
    // recently, not what went missing. The DB-backed check is
    // persistent and surfaces the absence directly. Cheap: one
    // groupBy query, runs once per 20-min tick.
    try {
      await checkStaleSources(prisma);
    } catch (e) {
      // Don't add to result.errors — health-check failure shouldn't
      // mask the actual refresh+reconcile work above. Just log.
      // eslint-disable-next-line no-console
      console.warn("[expertConsensus] stale-source check failed:", (e as Error).message);
    }
    // We no longer track skipped because every game gets refreshed.
    void now;
  } finally {
    inFlightTick = false;
  }
  return result;
}

// Start the periodic scheduler. Idempotent — safe to call once at
// process startup. Returns a stop fn for tests / clean shutdown.
export function startExpertConsensusScheduler(prisma: PrismaClient): () => void {
  if (timer) return () => {}; // already running
  // eslint-disable-next-line no-console
  console.log(
    `[expertConsensus] scheduler started · first tick in ${(STARTUP_DELAY_MS / 1000).toFixed(0)}s · cadence ${(TICK_INTERVAL_MS / 60000).toFixed(0)} min`,
  );
  // First tick after a small startup delay so we don't pay the
  // CLI-spinup cost on every dev hot-reload.
  const initial = setTimeout(() => {
    // Heal duplicate unmatched-pick rows left by the pre-fix upsert
    // (NULL playerId never matched the unique key, so every tick
    // re-inserted them). Idempotent, so once-per-start is fine —
    // fire-and-forget so a slow delete can't delay the first tick.
    cleanupUnmatchedExpertPickDuplicates(prisma)
      .then((removed) => {
        if (removed > 0) {
          // eslint-disable-next-line no-console
          console.log(
            `[expertConsensus] removed ${removed} duplicate unmatched expert_picks rows`,
          );
        }
      })
      .catch((e) => {
        // eslint-disable-next-line no-console
        console.warn(
          "[expertConsensus] duplicate cleanup failed:",
          (e as Error).message,
        );
      });
    runRefreshTick(prisma).catch((e) => {
      // eslint-disable-next-line no-console
      console.warn("[expertConsensus] initial tick failed:", (e as Error).message);
    });
    timer = setInterval(() => {
      runRefreshTick(prisma).catch((e) => {
        // eslint-disable-next-line no-console
        console.warn("[expertConsensus] tick failed:", (e as Error).message);
      });
    }, TICK_INTERVAL_MS);
  }, STARTUP_DELAY_MS);
  return () => {
    clearTimeout(initial);
    if (timer) clearInterval(timer);
    timer = null;
  };
}
