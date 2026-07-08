// One-shot officials backfill.
//
// The scheduler tick at services/scheduler.ts already calls
// `ingestNbaGameOfficials` for the recent window every cycle, but
// because that window is short (last 7 days by default), a cold-start
// DB still has no officials data for the deeper history we want to
// train RefereeFoulStats on. This script pulls the full last-180-day
// window in one pass so the per-ref aggregator has enough sample size
// to emit non-zero deltas.
//
// Runtime: ~10-15 minutes for a typical 6-month window
// (~1200 finished games × 250ms throttle inside the ingester).
//
// Idempotent — games that already have GameOfficial rows are skipped.
// On completion the per-ref recompute is triggered automatically by
// `ingestNbaGameOfficials` itself via `triggerRefereeStatsRecompute`,
// so a single CLI run leaves both `game_officials` and
// `referee_foul_stats` populated.
//
// Usage:
//   npx tsx src/scripts/backfillOfficials.ts            # last 180 days
//   DAYS_BACK=365 npx tsx src/scripts/backfillOfficials.ts  # custom window

import dotenv from "dotenv";
dotenv.config({ override: true });
import { ingestNbaGameOfficials } from "../services/ingest/nbaGameOfficials";

(async () => {
  const daysBack = Number(process.env.DAYS_BACK ?? 180);
  const dateFrom = new Date(Date.now() - daysBack * 86_400_000);
  const dateTo = new Date();
  console.log(
    `[backfillOfficials] window: ${dateFrom.toISOString().slice(0, 10)} → ${dateTo.toISOString().slice(0, 10)} (${daysBack} days)`,
  );
  const t0 = Date.now();
  // Stream progress every 10 games so the operator sees forward
  // motion. NBA.com fetches take ~250ms-25s each (timeout = 25s when
  // blocked), so a stuck-looking run is usually an IP rate limit;
  // the ingester bails after 25 consecutive failures.
  let lastReportedAt = 0;
  const result = await ingestNbaGameOfficials({
    dateFrom,
    dateTo,
    bailOnConsecutiveFailures: 25,
    onProgress: ({ processed, total, skipped, rowsWritten, consecutiveFailures, lastError }) => {
      const now = Date.now();
      // Throttle to one log every 3s OR every 10 successful games,
      // whichever comes first.
      const sinceLast = now - lastReportedAt;
      if (sinceLast >= 3000 || processed % 10 === 0) {
        const elapsed = Math.round((now - t0) / 1000);
        const rate = processed > 0 ? (processed / elapsed).toFixed(2) : "0.00";
        const eta = processed > 0 && total - processed - skipped > 0
          ? Math.round((total - processed - skipped) / (processed / elapsed))
          : 0;
        console.log(
          `  [${elapsed}s] ${processed}/${total - skipped} processed · ${skipped} skipped · ${rowsWritten} rows · ${rate}/s · ETA ${eta}s` +
            (consecutiveFailures > 3 ? ` · ⚠ ${consecutiveFailures} consecutive failures (${lastError ?? "unknown"})` : ""),
        );
        lastReportedAt = now;
      }
    },
  });
  const elapsedSec = Math.round((Date.now() - t0) / 1000);
  console.log(`[backfillOfficials] complete in ${elapsedSec}s`);
  console.log(`  gamesProcessed: ${result.gamesProcessed}`);
  console.log(`  gamesSkipped:   ${result.gamesSkipped}`);
  console.log(`  rowsWritten:    ${result.rowsWritten}`);
  if (result.errors.length > 0) {
    console.log(`  errors (${result.errors.length}):`);
    for (const e of result.errors.slice(0, 8)) console.log(`    - ${e}`);
    if (result.errors.length > 8) {
      console.log(`    ... and ${result.errors.length - 8} more`);
    }
  }
  // The ingester fires `triggerRefereeStatsRecompute` async on success,
  // but we want to wait for it before exiting so the operator sees
  // the recompute log line in the same run output.
  if (result.rowsWritten > 0) {
    const { triggerRefereeStatsRecompute } = await import(
      "../services/ingest/nbaGameOfficials"
    );
    await triggerRefereeStatsRecompute();
  }
  process.exit(0);
})().catch((e) => {
  console.error(`[backfillOfficials] FAILED:`, e);
  process.exit(1);
});
