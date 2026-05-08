import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getCurrentCorrections } from "../services/analytics/calibration";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const ingram = await p.player.findFirst({
    where: { lastName: "Ingram", firstName: "Brandon" },
    select: { id: true, firstName: true, lastName: true, impactValue: true, teamId: true },
  });
  if (!ingram) { console.log("not found"); process.exit(1); }
  console.log(`${ingram.firstName} ${ingram.lastName}`);
  console.log(`  impactValue: ${ingram.impactValue}`);
  // Injury status
  const injury = await p.injuryReport.findFirst({
    where: { playerId: ingram.id },
    orderBy: { reportedAt: "desc" },
  });
  console.log(`  injury status: ${injury?.status} | reported: ${injury?.reportedAt.toISOString().slice(0,10)}`);
  console.log(`  note: ${injury?.note?.slice(0, 100)}`);
  // Calibrated slope
  const corrections = await getCurrentCorrections(p);
  console.log(`\nCalibrated star-out total slope: ${corrections.starOutTotalSlope.toFixed(4)}`);
  console.log(`Calibrated star-out margin slope: ${corrections.starOutMarginSlope.toFixed(4)}`);
  console.log(`Calibrated star-out winprob slope: ${corrections.starOutWinProbSlope.toFixed(4)}`);
  console.log(`Star-out samples: ${corrections.starOutSamples}`);
  // Compute the actual game-total impact
  // injStatusWeight: out=1, doubtful=0.7, etc.
  const weight = injury?.status === "out" ? 1 : injury?.status === "doubtful" ? 0.7 : 0;
  const starOutImpactCtx = weight * ingram.impactValue;
  const totalAdjust = corrections.starOutTotalSlope * starOutImpactCtx;
  const marginAdjust = corrections.starOutMarginSlope * starOutImpactCtx;
  console.log(`\nIngram out impact:`);
  console.log(`  starOutImpactCtx (weight × impactValue) = ${weight} × ${ingram.impactValue} = ${starOutImpactCtx.toFixed(2)}`);
  console.log(`  totalAdjust = slope × ctx = ${corrections.starOutTotalSlope.toFixed(4)} × ${starOutImpactCtx.toFixed(2)} = ${totalAdjust.toFixed(3)} pts`);
  console.log(`  marginAdjust = ${marginAdjust.toFixed(3)} pts`);
  // For comparison: how OTHER stars rate
  const stars = await p.player.findMany({
    where: { impactValue: { gte: 40 } },
    select: { firstName: true, lastName: true, impactValue: true },
    orderBy: { impactValue: "desc" },
    take: 10,
  });
  console.log(`\nTop impactValue players for context:`);
  for (const s of stars) {
    console.log(`  ${s.firstName} ${s.lastName}: ${s.impactValue}`);
  }
  await p.$disconnect();
})();
