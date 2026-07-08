// One-shot recovery: re-runs the four ingest steps that the hourly
// cron does, but with a 14-day window for the per-player + matchup
// pulls so we recover anything missed during Neon-suspend incidents
// (or any cron outage). Idempotent — safe to run any time.
//
// Usage (PowerShell):
//   $env:DATABASE_URL = 'postgresql://...neon.tech/...?sslmode=require'
//   npx tsx src/scripts/recoverMissedIngest.ts
//
// Usage (bash / Cloud Shell):
//   DATABASE_URL='postgresql://...' npx tsx src/scripts/recoverMissedIngest.ts
//
// override:false so a shell-passed DATABASE_URL wins over .env.local.
import dotenv from "dotenv";
dotenv.config({ override: false });

import prisma from "../db";
import { ingestNbaSchedule } from "../services/ingest/nbaStats";
import { runEloBackfill } from "../services/analytics/eloEngine";
import { ingestPlayerGameLogs } from "../services/ingest/nbaPlayerGameLogs";
import { ingestPlayerDefenderMatchups } from "../services/ingest/nbaPlayerMatchups";

const WINDOW_DAYS = 14;
const dateFrom = new Date(Date.now() - WINDOW_DAYS * 86_400_000);

async function main(): Promise<void> {
  // Sanity-check we're hitting the right DB (don't accidentally run
  // production recovery against local docker).
  const url = process.env.DATABASE_URL ?? "";
  const target = url.includes("neon.tech")
    ? "Neon (production)"
    : url.includes("postgres.database.azure.com")
      ? "Azure Postgres"
      : url.includes("localhost") || url.includes("127.0.0.1")
        ? "LOCAL DOCKER (probably not what you want)"
        : "unknown host";
  console.log(`[recover] DATABASE_URL target: ${target}`);
  if (target.includes("LOCAL DOCKER")) {
    console.warn("[recover] WARNING: pointing at localhost. Press Ctrl-C in 3s if that's wrong.");
    await new Promise((r) => setTimeout(r, 3000));
  }

  // 1. Schedule + scores
  console.log("\n[1/4] ingestNbaSchedule — pulling current full NBA schedule...");
  const sched = await ingestNbaSchedule();
  console.log(
    `    ✓ teamsUpserted=${sched.teamsUpserted} gamesUpserted=${sched.gamesUpserted} skipped=${sched.gamesSkipped}`,
  );

  // 2. ELO backfill on anything newly-finalized
  console.log("\n[2/4] runEloBackfill — incremental ELO catch-up...");
  const elo = await runEloBackfill(prisma);
  console.log(
    `    ✓ gamesProcessed=${elo.gamesProcessed} skipped=${elo.gamesSkipped} teamsUpdated=${elo.teamsUpdated}`,
  );

  // 3. Per-player game logs (14-day window — wider than the hourly
  // cron's 3-day default to recover from any extended outage)
  console.log(`\n[3/4] ingestPlayerGameLogs — ${WINDOW_DAYS}-day window...`);
  const logs = await ingestPlayerGameLogs({ dateFrom });
  console.log(
    `    ✓ rowsFetched=${logs.rowsFetched} rowsWritten=${logs.rowsWritten} unmatchedGames=${logs.unmatchedGames}` +
      (logs.errors.length > 0 ? ` errors=${logs.errors.length}` : ""),
  );

  // 4. Defender-shooter matchups (same wider window)
  console.log(`\n[4/4] ingestPlayerDefenderMatchups — ${WINDOW_DAYS}-day window...`);
  const matchups = await ingestPlayerDefenderMatchups({ dateFrom });
  console.log(
    `    ✓ gamesProcessed=${matchups.gamesProcessed} gamesSkipped=${matchups.gamesSkipped} rowsWritten=${matchups.rowsWritten}` +
      (matchups.errors.length > 0 ? ` errors=${matchups.errors.length}` : ""),
  );

  console.log("\n[recover] Done. Verify with the SQL:");
  console.log("  SELECT external_id, date, home_score, away_score FROM games");
  console.log("  WHERE date >= NOW() - INTERVAL '3 days' ORDER BY date DESC;");
}

main()
  .catch((err) => {
    console.error("[recover] FAILED:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
