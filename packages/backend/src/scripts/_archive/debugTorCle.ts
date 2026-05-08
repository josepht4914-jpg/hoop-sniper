import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const game = await p.game.findFirst({
    where: {
      OR: [
        { homeTeam: { abbreviation: "CLE" }, awayTeam: { abbreviation: "TOR" } },
        { homeTeam: { abbreviation: "TOR" }, awayTeam: { abbreviation: "CLE" } },
      ],
      date: {
        gte: new Date(Date.now() - 24 * 60 * 60 * 1000),
        lte: new Date(Date.now() + 48 * 60 * 60 * 1000),
      },
    },
    include: {
      homeTeam: true,
      awayTeam: true,
      matchupAnalyses: { orderBy: { generatedAt: "desc" } },
      predictions: true,
    },
  });
  if (!game) {
    console.log("No CLE/TOR game found in [-1d, +2d] window");
    await p.$disconnect();
    return;
  }
  console.log(`Game: ${game.id}`);
  console.log(`  ${game.awayTeam.abbreviation}@${game.homeTeam.abbreviation}`);
  console.log(`  date: ${game.date.toISOString()}`);
  console.log(`  homeScore: ${game.homeScore} | awayScore: ${game.awayScore}`);
  console.log(`  externalId: ${game.externalId}`);
  console.log(`\nMatchupAnalyses (${game.matchupAnalyses.length}):`);
  for (const a of game.matchupAnalyses) {
    console.log(`  generatedAt: ${a.generatedAt.toISOString()}`);
    const projList = Array.isArray(a.playerProjections) ? a.playerProjections : [];
    console.log(`  player projections count: ${projList.length}`);
    const sample = projList[0] as Record<string, unknown> | undefined;
    console.log(`  sample projectionVersion: ${sample?.projectionVersion ?? "(none)"}`);
  }
  console.log(`\nMatchupPredictions (${game.predictions.length}):`);
  for (const pred of game.predictions) {
    console.log(`  predictedAt: ${pred.predictedAt.toISOString()}`);
    console.log(`  predictedTotal: ${pred.predictedTotal} | predictedHomeMargin: ${pred.predictedHomeMargin} | homeWinProb: ${pred.predictedHomeWinProb}`);
  }
  await p.$disconnect();
})();
