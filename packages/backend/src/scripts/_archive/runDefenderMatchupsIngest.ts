// One-shot backfill: pull boxscorematchupsv3 for every finished game
// in the current NBA season, store rows in player_defender_matchups,
// then recompute defender_shooter_effects.
//
// Usage:
//   npx tsx src/scripts/runDefenderMatchupsIngest.ts
//   npx tsx src/scripts/runDefenderMatchupsIngest.ts 30   # last 30 days only
//
// First arg: optional lookback in days. Default = since Oct 1 of the
// current season (covers full season).
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { ingestPlayerDefenderMatchups } from "../services/ingest/nbaPlayerMatchups";
import { recomputeDefenderEffects } from "../services/analytics/defenderEffects";

function seasonStart(now = new Date()): Date {
  // NBA seasons run Oct → Apr. If we're in Sep, use last season's
  // Oct 1; otherwise use this calendar year's Oct 1 if past Oct,
  // else previous year's.
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const startYear = m >= 10 ? y : y - 1;
  return new Date(Date.UTC(startYear, 9, 1)); // Oct 1
}

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const lookback = process.argv[2] ? parseInt(process.argv[2], 10) : null;
  const dateFrom =
    lookback && Number.isFinite(lookback)
      ? new Date(Date.now() - lookback * 86400000)
      : seasonStart();
  const dateTo = new Date();
  console.log(
    `Ingesting matchups from ${dateFrom.toISOString().slice(0, 10)} to ${dateTo.toISOString().slice(0, 10)}...`,
  );
  const t0 = Date.now();
  const r = await ingestPlayerDefenderMatchups({ dateFrom, dateTo });
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nIngest done in ${dt}s`);
  console.log(`  games processed: ${r.gamesProcessed}`);
  console.log(`  games skipped (already ingested): ${r.gamesSkipped}`);
  console.log(`  rows written: ${r.rowsWritten}`);
  if (r.errors.length > 0) {
    console.log(`  errors (${r.errors.length}):`);
    for (const e of r.errors.slice(0, 5)) console.log(`    ${e}`);
  }

  console.log(`\nRecomputing defender_shooter_effects...`);
  const t1 = Date.now();
  const recon = await recomputeDefenderEffects(prisma);
  const dt2 = ((Date.now() - t1) / 1000).toFixed(1);
  console.log(`Recompute done in ${dt2}s`);
  console.log(`  pairs considered: ${recon.pairsConsidered}`);
  console.log(`  pairs written:    ${recon.pairsWritten}`);
  console.log(`  pairs skipped:    ${recon.pairsSkipped}`);

  // Show top "tough defender" pairs by absolute pts delta. Sanity
  // check — known elite defenders (Holiday, Anunoby, Dort, Smart)
  // should dominate the most-negative deltas.
  console.log(`\n=== Top 15 most-suppressing pairs (samples ≥ 30) ===\n`);
  const top = await prisma.defenderShooterEffect.findMany({
    where: { samples: { gte: 30 } },
    orderBy: { shrunkPtsDelta: "asc" },
    take: 15,
    include: {
      defender: { select: { firstName: true, lastName: true } },
      shooter: { select: { firstName: true, lastName: true } },
    },
  });
  console.log(
    `  ${"defender".padEnd(22)} ${"shooter".padEnd(22)} ${"PtsΔ/100".padStart(9)} ${"3PMΔ/100".padStart(9)} ${"AstΔ/100".padStart(9)} samples`,
  );
  for (const e of top) {
    console.log(
      `  ${`${e.defender.firstName} ${e.defender.lastName}`.padEnd(22)} ${`${e.shooter.firstName} ${e.shooter.lastName}`.padEnd(22)} ${e.shrunkPtsDelta.toFixed(2).padStart(9)} ${e.shrunkThreesDelta.toFixed(2).padStart(9)} ${e.shrunkAstDelta.toFixed(2).padStart(9)}    ${Math.round(e.samples)}`,
    );
  }
  await prisma.$disconnect();
})();
