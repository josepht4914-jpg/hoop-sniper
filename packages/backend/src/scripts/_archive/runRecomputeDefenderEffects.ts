// Standalone recompute trigger — re-aggregates defender_shooter_effects
// from existing player_defender_matchups rows. Use after tweaking
// shrinkage / recency / cap constants without re-fetching from NBA.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { recomputeDefenderEffects } from "../services/analytics/defenderEffects";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const t0 = Date.now();
  const r = await recomputeDefenderEffects(prisma);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`Recompute done in ${dt}s`);
  console.log(`  pairs considered: ${r.pairsConsidered}`);
  console.log(`  pairs written:    ${r.pairsWritten}`);
  console.log(`  pairs skipped:    ${r.pairsSkipped}`);
  await prisma.$disconnect();
})();
