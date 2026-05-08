import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { recomputeTeammateOutEffects } from "../services/analytics/teammateOutEffects";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  console.log("Recomputing TeammateOutEffects for all teams...");
  const t0 = Date.now();
  const r = await recomputeTeammateOutEffects(prisma);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nDone in ${dt}s`);
  console.log(`  teams: ${r.teamsProcessed}`);
  console.log(`  pairs written: ${r.pairsWritten}`);
  console.log(`  pairs skipped: ${r.pairsSkipped}`);
  if (r.errors.length > 0) {
    console.log(`  errors:`);
    for (const e of r.errors.slice(0, 5)) console.log(`    ${e}`);
  }

  // Show a few interesting examples — biggest absolute effects.
  console.log("\n=== Top 15 biggest learned effects (any team, any stat) ===\n");
  const top = await prisma.teammateOutEffect.findMany({
    where: { samples: { gte: 5 } },
    orderBy: { shrunkDelta: "desc" },
    take: 15,
    include: {
      beneficiary: { select: { firstName: true, lastName: true } },
      outTeammate: { select: { firstName: true, lastName: true } },
    },
  });
  console.log(`  ${"beneficiary".padEnd(22)} ${"out teammate".padEnd(22)} ${"stat".padEnd(8)} ${"delta".padStart(6)} samples raw(without/with)`);
  for (const e of top) {
    console.log(
      `  ${`${e.beneficiary.firstName} ${e.beneficiary.lastName}`.padEnd(22)} ${`${e.outTeammate.firstName} ${e.outTeammate.lastName}`.padEnd(22)} ${e.stat.padEnd(8)} ${e.shrunkDelta.toFixed(2).padStart(6)}    ${e.samples.toString().padStart(3)}    ${e.withoutMean.toFixed(1)}/${e.baseline.toFixed(1)}`,
    );
  }
  console.log("\n=== Bottom 10 (most-negative effects) ===\n");
  const bot = await prisma.teammateOutEffect.findMany({
    where: { samples: { gte: 5 } },
    orderBy: { shrunkDelta: "asc" },
    take: 10,
    include: {
      beneficiary: { select: { firstName: true, lastName: true } },
      outTeammate: { select: { firstName: true, lastName: true } },
    },
  });
  for (const e of bot) {
    console.log(
      `  ${`${e.beneficiary.firstName} ${e.beneficiary.lastName}`.padEnd(22)} ${`${e.outTeammate.firstName} ${e.outTeammate.lastName}`.padEnd(22)} ${e.stat.padEnd(8)} ${e.shrunkDelta.toFixed(2).padStart(6)}    ${e.samples.toString().padStart(3)}    ${e.withoutMean.toFixed(1)}/${e.baseline.toFixed(1)}`,
    );
  }
  await prisma.$disconnect();
})();
