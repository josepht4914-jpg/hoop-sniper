// User reports McDaniels labeled "soft defender" — verify what the
// DefenderShooterEffect table actually says for him, and against whom.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const mcd = await p.player.findFirst({
    where: { lastName: "McDaniels", firstName: "Jaden" },
    select: { id: true, firstName: true, lastName: true, position: true },
  });
  if (!mcd) {
    console.log("McDaniels not found");
    return;
  }
  console.log(`Defender: ${mcd.firstName} ${mcd.lastName}  pos=${mcd.position}  id=${mcd.id}`);

  const dse = await p.defenderShooterEffect.findMany({
    where: { defenderId: mcd.id },
    orderBy: { shrunkPtsDelta: "desc" }, // largest positive = "softest"
    select: {
      shooterId: true,
      shrunkPtsDelta: true,
      shrunkThreesDelta: true,
      shrunkAstDelta: true,
      ptsPer100: true,
      baselinePtsPer100: true,
      samples: true,
      partialPossessions: true,
      shooter: { select: { firstName: true, lastName: true } },
    },
  });

  console.log(`\nDSE rows where McDaniels is the defender: ${dse.length}`);
  console.log(`(shrunkPtsDelta > 0 = shooter scores MORE per-100 vs McDaniels → "Soft defender" label fires)`);
  console.log(`(shrunkPtsDelta < 0 = shooter scores LESS → "Tough defender" label fires)`);
  console.log("");
  console.log(`=== Top 10 "softest" pairs (label would say "Soft defender: McDaniels") ===`);
  for (const r of dse.slice(0, 10)) {
    console.log(
      `  ${r.shooter.firstName.padEnd(10)} ${r.shooter.lastName.padEnd(15)}  ` +
      `pts Δ=+${r.shrunkPtsDelta.toFixed(2)}  vs baseline=${r.baselinePtsPer100.toFixed(1)} → ${r.ptsPer100.toFixed(1)}  ` +
      `samples=${r.samples}  poss=${r.partialPossessions.toFixed(1)}`,
    );
  }
  console.log(`\n=== Top 10 "toughest" pairs (label would say "Tough defender: McDaniels") ===`);
  const negative = [...dse].filter((r) => r.shrunkPtsDelta < 0).sort((a, b) => a.shrunkPtsDelta - b.shrunkPtsDelta);
  for (const r of negative.slice(0, 10)) {
    console.log(
      `  ${r.shooter.firstName.padEnd(10)} ${r.shooter.lastName.padEnd(15)}  ` +
      `pts Δ=${r.shrunkPtsDelta.toFixed(2)}  vs baseline=${r.baselinePtsPer100.toFixed(1)} → ${r.ptsPer100.toFixed(1)}  ` +
      `samples=${r.samples}  poss=${r.partialPossessions.toFixed(1)}`,
    );
  }

  // Aggregate: across ALL pairs, is McDaniels net suppressive?
  console.log(`\n=== Aggregate "is McDaniels actually a tough defender?" ===`);
  let totalPossessions = 0;
  let weightedDelta = 0;
  let positiveCount = 0;
  let negativeCount = 0;
  for (const r of dse) {
    totalPossessions += r.partialPossessions;
    weightedDelta += r.shrunkPtsDelta * r.partialPossessions;
    if (r.shrunkPtsDelta > 0) positiveCount++;
    else if (r.shrunkPtsDelta < 0) negativeCount++;
  }
  const wavg = totalPossessions > 0 ? weightedDelta / totalPossessions : 0;
  console.log(`  Pairs where McDaniels SUPPRESSES (Tough):  ${negativeCount}`);
  console.log(`  Pairs where McDaniels GETS BEAT (Soft):    ${positiveCount}`);
  console.log(`  Possession-weighted avg pts delta:          ${wavg >= 0 ? "+" : ""}${wavg.toFixed(2)} per 100`);
  console.log(`    (negative = net suppressive defender, positive = net soft)`);
  await p.$disconnect();
})();
