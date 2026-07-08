// One-shot backfill of NBA `boxscorematchupsv3` per-game player-vs-
// player matchup data into PlayerDefenderMatchup. Powers the Matchup
// Explorer's "shots vs this defender" filter — without rows here, the
// per-defender shot chart degrades to empty for every pair from games
// we haven't ingested.
//
// Coverage today (verifiable with checkMatchupCoverage.ts):
//   ~36% of finished games. The remaining ~64% are older games never
//   touched by the daily scheduler ingest window.
//
// Safety:
//   - Idempotent: skips games where `defenderMatchups.length > 0`
//   - Sequential per-game (no parallel hammer on stats.nba.com)
//   - 750ms default delay = ~1.3 req/s, well below NBA's
//     ~10 req/s unwritten ceiling. Tunable via BACKFILL_INTERVAL_MS.
//   - Tripping their IP throttle on `boxscorematchupsv3` would
//     also block `playbyplay`, `boxscoresummaryv2`, etc — same
//     stats.nba.com host. So pacing matters even more here than for
//     cdn.nba.com (the looser-limited PBP host).
//
// Usage:
//   npx tsx src/scripts/backfillMatchupCoverage.ts
//
//   Optional env:
//     BACKFILL_SINCE=2024-10-01     only games on/after this date
//     BACKFILL_UNTIL=2026-05-01     only games on/before this date
//     BACKFILL_MAX=2000              cap iterations (default 5000)
//     BACKFILL_INTERVAL_MS=750       inter-call sleep (default 750)
//
// Expected wall time:
//   ~1650 missing games × 750ms = ~21 min worst case (hits all of
//   them sequentially). Realistically faster because some have
//   no matchup data and short-circuit.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { ingestPlayerDefenderMatchups } from "../services/ingest/nbaPlayerMatchups";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  const sinceEnv = process.env.BACKFILL_SINCE;
  const untilEnv = process.env.BACKFILL_UNTIL;
  const dateFrom = sinceEnv ? new Date(sinceEnv) : new Date("2023-10-01"); // 2023-24 season open
  const dateTo = untilEnv ? new Date(untilEnv) : new Date();
  const maxGames = parseInt(process.env.BACKFILL_MAX ?? "5000", 10) || 5000;
  const intervalMs = parseInt(process.env.BACKFILL_INTERVAL_MS ?? "750", 10) || 750;

  // Pre-count what we're about to do so the user knows what to expect.
  const totalFinished = await p.game.count({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: dateFrom, lte: dateTo },
    },
  });
  const missingMatchups = await p.game.count({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: dateFrom, lte: dateTo },
      defenderMatchups: { none: {} },
    },
  });
  console.log(`Window: ${dateFrom.toISOString().slice(0, 10)} → ${dateTo.toISOString().slice(0, 10)}`);
  console.log(`Finished games in window:    ${totalFinished}`);
  console.log(`Games missing matchup data:  ${missingMatchups}`);
  console.log(`Will attempt up to ${Math.min(maxGames, missingMatchups)} backfills.`);
  console.log(`Pace: ${intervalMs}ms between calls (~${(1000 / intervalMs).toFixed(2)} req/s)`);
  const estMin = (Math.min(maxGames, missingMatchups) * intervalMs) / 60_000;
  console.log(`Estimated wall time: ~${estMin.toFixed(1)} min\n`);
  if (missingMatchups === 0) {
    console.log("Nothing to do.");
    await p.$disconnect();
    return;
  }

  // Heartbeat every 25 games so the user sees progress on a long run
  // without flooding stdout. We log on the multiple-of-25 boundary so
  // the cadence is steady regardless of skip patterns.
  let lastHeartbeat = 0;
  const t0 = Date.now();
  const result = await ingestPlayerDefenderMatchups({
    dateFrom,
    dateTo,
    maxGames,
    intervalMs,
    onProgress: ({ index, total, rowsWrittenSoFar, gamesProcessedSoFar }) => {
      if (gamesProcessedSoFar - lastHeartbeat >= 25 || index === total - 1) {
        lastHeartbeat = gamesProcessedSoFar;
        const elapsed = (Date.now() - t0) / 1000;
        const rate = gamesProcessedSoFar / Math.max(0.001, elapsed);
        const remaining = Math.min(maxGames, total) - gamesProcessedSoFar;
        const etaSec = remaining / Math.max(0.001, rate);
        console.log(
          `[progress] ${gamesProcessedSoFar}/${Math.min(maxGames, total)} games · ${rowsWrittenSoFar} rows · ${rate.toFixed(2)} g/s · ETA ${(etaSec / 60).toFixed(1)} min`,
        );
      }
    },
  });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`\nBackfill done in ${elapsed}s:`);
  console.log(`  processed:     ${result.gamesProcessed}`);
  console.log(`  skipped:       ${result.gamesSkipped} (already had rows or bad gameId)`);
  console.log(`  rows written:  ${result.rowsWritten}`);
  console.log(`  errors:        ${result.errors.length}`);
  if (result.errors.length > 0) {
    console.log(`  first 5 errors:`);
    for (const e of result.errors.slice(0, 5)) console.log(`    ${e}`);
  }

  // Re-count remaining gap.
  const stillMissing = await p.game.count({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: dateFrom, lte: dateTo },
      defenderMatchups: { none: {} },
    },
  });
  console.log(`\nStill missing after this run: ${stillMissing}`);
  if (stillMissing > 0) {
    console.log(
      "  These are games NBA.com's boxscorematchupsv3 endpoint returns no payload for (typically pre-2018-19 games before NBA published this data, or transient 5xx that may succeed on a re-run).",
    );
  }
  await p.$disconnect();
})();
