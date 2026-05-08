// Force-recompute the OpponentPresenceEffect table from current
// PlayerGameLog data. Idempotent — wipes and rebuilds the table.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { recomputeOpponentPresenceEffects } from "../services/analytics/opponentPresenceEffects";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("Recomputing OpponentPresenceEffect from PlayerGameLog…");
  const t0 = Date.now();
  const r = await recomputeOpponentPresenceEffects(p);
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
  console.log(`  Games scanned: ${r.gamesScanned}`);
  console.log(`  Pairs written: ${r.pairsWritten}`);
  console.log(`  Pairs skipped: ${r.pairsSkipped}`);
  if (r.errors.length > 0) {
    console.log(`  Errors:`);
    for (const e of r.errors.slice(0, 5)) console.log(`    ${e}`);
  }

  // Show top-impact pairs as a sanity check
  const topRebs = await p.opponentPresenceEffect.findMany({
    where: { stat: "rebounds" },
    orderBy: { shrunkDelta: "asc" }, // most negative = most suppressive
    take: 10,
    select: {
      shrunkDelta: true,
      samples: true,
      withMean: true,
      baseline: true,
      beneficiary: { select: { firstName: true, lastName: true } },
      opponent: { select: { firstName: true, lastName: true } },
    },
  });
  console.log(`\nTop 10 most-suppressive rebounding pair effects:`);
  for (const r of topRebs) {
    console.log(
      `  ${r.beneficiary.firstName} ${r.beneficiary.lastName} vs ${r.opponent.firstName} ${r.opponent.lastName}: ` +
        `${r.shrunkDelta.toFixed(2)} reb (${r.withMean.toFixed(1)} with vs ${r.baseline.toFixed(1)} base, n=${r.samples})`,
    );
  }
  await p.$disconnect();
})();
