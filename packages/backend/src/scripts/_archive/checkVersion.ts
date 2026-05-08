import { PrismaClient } from "@prisma/client";
const p = new PrismaClient({ log: ["error"] });
(async () => {
  const recent = await p.matchupPrediction.findMany({
    orderBy: { predictedAt: "desc" },
    take: 3,
    select: {
      gameId: true,
      correctionVersion: true,
      predictedTotal: true,
      calibratedTotal: true,
      ctxPaceVsLeague: true,
      ctxHomeBackToBack: true,
      ctxAwayBackToBack: true,
      predictedAt: true,
    },
  });
  for (const r of recent) {
    console.log(
      `game=${r.gameId} predictedAt=${r.predictedAt.toISOString()}`,
    );
    console.log(
      `  total: raw=${r.predictedTotal?.toFixed(2)} cal=${r.calibratedTotal?.toFixed(2)} ctxPace=${r.ctxPaceVsLeague} ctxHomeB2B=${r.ctxHomeBackToBack} ctxAwayB2B=${r.ctxAwayBackToBack}`,
    );
    console.log(`  version: ${r.correctionVersion}`);
  }
  await p.$disconnect();
})();
