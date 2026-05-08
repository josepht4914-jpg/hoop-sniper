import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const bos = await p.team.findFirst({ where: { abbreviation: "BOS" } });
  const phi = await p.team.findFirst({ where: { abbreviation: "PHI" } });
  if (!bos || !phi) process.exit(1);
  const games = await p.game.findMany({
    where: {
      OR: [
        { homeTeamId: bos.id, awayTeamId: phi.id },
        { homeTeamId: phi.id, awayTeamId: bos.id },
      ],
      date: { gte: new Date() },
    },
    include: { homeTeam: true, awayTeam: true, predictions: true },
    orderBy: { date: "asc" },
  });
  console.log(`Upcoming BOS-PHI games: ${games.length}`);
  for (const g of games) {
    console.log(`\n${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation}  ${g.date.toISOString()}  ${g.externalId}`);
    const pred = g.predictions[0];
    if (pred) {
      console.log(
        `  margin: ${pred.predictedHomeMargin.toFixed(1)} (cal ${pred.calibratedHomeMargin?.toFixed(1) ?? "—"}) | total ${pred.predictedTotal.toFixed(1)} (cal ${pred.calibratedTotal?.toFixed(1) ?? "—"}) | home win prob ${(pred.predictedHomeWinProb * 100).toFixed(1)}%`,
      );
      console.log(
        `  ctx: starOut ${pred.ctxStarOutImpact ?? "—"} | restDiff ${pred.ctxRestDiff ?? "—"} | formDiff ${pred.ctxFormDiff?.toFixed(2) ?? "—"} | h2hTotal ${pred.ctxH2HTotalDelta?.toFixed(1) ?? "—"} | offRtg ${pred.ctxOffRatingAvg?.toFixed(1) ?? "—"} | defRtg ${pred.ctxDefRatingAvg?.toFixed(1) ?? "—"}`,
      );
      console.log(
        `  book line: spread ${pred.bookSpreadHome?.toFixed(1) ?? "—"} (${pred.bookSpreadBook ?? ""}) | total ${pred.bookTotal?.toFixed(1) ?? "—"} (${pred.bookTotalBook ?? ""})`,
      );
    } else {
      console.log("  no prediction yet");
    }
  }
  await p.$disconnect();
})();
