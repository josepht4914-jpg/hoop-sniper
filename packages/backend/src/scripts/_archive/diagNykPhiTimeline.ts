// Show timeline of MatchupAnalysis regenerations for tonight's NYK @ PHI
// to confirm the 14.80 projection is from after-all-fixes code, not stale.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const game = await p.game.findFirst({
    where: { externalId: "nbagame_0042500213" },
    select: { id: true },
  });
  if (!game) return;
  const allMa = await p.matchupAnalysis.findMany({
    where: { gameId: game.id },
    orderBy: { generatedAt: "desc" },
    take: 5,
  });
  console.log(`Total MA rows for tonight's NYK @ PHI: ${allMa.length}`);
  for (const ma of allMa) {
    const mp = (ma.modelProjection ?? {}) as { impliedMargin?: number; impliedTotal?: number };
    console.log(
      `  generatedAt=${ma.generatedAt.toISOString()}  impliedMargin=${mp.impliedMargin?.toFixed(2)}  total=${mp.impliedTotal?.toFixed(2)}`,
    );
  }
  // Also count PlayerPropPredictions tagged to this game by predictedAt
  const ppCounts = await p.playerPropPrediction.groupBy({
    by: ["predictedAt"],
    where: { gameId: game.id },
    _count: { _all: true },
    orderBy: { predictedAt: "desc" },
    take: 5,
  });
  console.log(`\nPlayerPropPrediction generations for this game:`);
  for (const c of ppCounts) {
    console.log(`  predictedAt=${c.predictedAt.toISOString()}  count=${c._count._all}`);
  }
  await p.$disconnect();
})();
