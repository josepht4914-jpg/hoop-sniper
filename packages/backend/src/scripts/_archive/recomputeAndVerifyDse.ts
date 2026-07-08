// Recompute DefenderShooterEffects with the loosened garbage-time
// filter, then verify KAT/Robinson/Anunoby now appear for Embiid.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { recomputeDefenderEffects } from "../services/analytics/defenderEffects";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("Recomputing DefenderShooterEffects...");
  const t0 = Date.now();
  const r = await recomputeDefenderEffects(p);
  console.log(
    `  done in ${Date.now() - t0}ms.  pairsConsidered=${r.pairsConsidered} pairsWritten=${r.pairsWritten} pairsSkipped=${r.pairsSkipped}`,
  );

  // Verify Embiid's defenders now include the right NYK players
  const embiid = await p.player.findFirst({
    where: { lastName: "Embiid" },
    select: { id: true },
  });
  const nyk = await p.team.findFirst({ where: { abbreviation: "NYK" } });
  if (!embiid || !nyk) throw new Error("missing");

  console.log(`\n=== Embiid's NYK defenders in DSE (post-recompute) ===`);
  const dse = await p.defenderShooterEffect.findMany({
    where: {
      shooterId: embiid.id,
      defender: { teamId: nyk.id },
    },
    orderBy: { partialPossessions: "desc" },
    include: {
      defender: { select: { firstName: true, lastName: true, position: true } },
    },
  });
  if (dse.length === 0) {
    console.log("  (none — bug not fixed)");
  } else {
    for (const r of dse) {
      console.log(
        `  ${r.defender.firstName} ${r.defender.lastName}  (${r.defender.position ?? "?"})  poss=${r.partialPossessions.toFixed(1)}  shrunkPts=${r.shrunkPtsDelta.toFixed(2)}`,
      );
    }
  }

  // And Maxey for sanity
  const maxey = await p.player.findFirst({
    where: { lastName: "Maxey" },
    select: { id: true },
  });
  if (maxey) {
    console.log(`\n=== Maxey's NYK defenders in DSE (sanity check) ===`);
    const dseM = await p.defenderShooterEffect.findMany({
      where: {
        shooterId: maxey.id,
        defender: { teamId: nyk.id },
      },
      orderBy: { partialPossessions: "desc" },
      include: {
        defender: { select: { firstName: true, lastName: true, position: true } },
      },
    });
    for (const r of dseM) {
      console.log(
        `  ${r.defender.firstName} ${r.defender.lastName}  (${r.defender.position ?? "?"})  poss=${r.partialPossessions.toFixed(1)}  shrunkPts=${r.shrunkPtsDelta.toFixed(2)}`,
      );
    }
  }
  await p.$disconnect();
})();
