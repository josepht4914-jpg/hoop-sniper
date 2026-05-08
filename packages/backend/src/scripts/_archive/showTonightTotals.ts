import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const games = await prisma.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 6 * 3600000),
        lt: new Date(Date.now() + 30 * 3600000),
      },
      homeScore: null,
    },
    include: {
      homeTeam: true,
      awayTeam: true,
      predictions: { take: 1, orderBy: { predictedAt: "desc" } },
    },
    orderBy: { date: "asc" },
  });
  console.log("\nTonight's slate — predicted totals + margins:\n");
  for (const g of games) {
    const p = g.predictions[0];
    if (!p) {
      console.log(`  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}: (no prediction)`);
      continue;
    }
    console.log(
      `  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}:  rawTotal=${p.predictedTotal.toFixed(2)}  calTotal=${(p.calibratedTotal ?? p.predictedTotal).toFixed(2)}  rawMargin=${p.predictedHomeMargin.toFixed(2)}  calMargin=${(p.calibratedHomeMargin ?? p.predictedHomeMargin).toFixed(2)}  winProb=${(p.predictedHomeWinProb * 100).toFixed(1)}%  ctxPace=${p.ctxPaceVsLeague?.toFixed(2) ?? "—"}`,
    );
  }
  await prisma.$disconnect();
})();
