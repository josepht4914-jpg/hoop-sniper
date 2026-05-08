import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Tomorrow's PHI@BOS Game 7
  const game = await p.game.findFirst({
    where: {
      homeTeam: { abbreviation: "BOS" },
      awayTeam: { abbreviation: "PHI" },
      date: { gte: new Date() },
    },
    include: { homeTeam: true, awayTeam: true, predictions: true, matchupAnalyses: { take: 1, orderBy: { generatedAt: "desc" } } },
  });
  if (!game) {
    console.log("No upcoming PHI@BOS game found");
    process.exit(0);
  }
  console.log(`PHI@BOS Game 7 (${game.id})  ${game.date.toISOString()}`);

  const pred = game.predictions[0];
  if (pred) {
    console.log("\nMatchupPrediction:");
    console.log(`  predicted total:  ${pred.predictedTotal.toFixed(1)} | calibrated ${pred.calibratedTotal?.toFixed(1) ?? "—"}`);
    console.log(`  predicted margin: ${pred.predictedHomeMargin.toFixed(1)} | calibrated ${pred.calibratedHomeMargin?.toFixed(1) ?? "—"} (BOS perspective; +N = BOS by N)`);
    console.log(`  home win prob:    ${(pred.predictedHomeWinProb * 100).toFixed(1)}%`);
    console.log(`  ctxStarOut: ${pred.ctxStarOutImpact ?? "—"} | restDiff: ${pred.ctxRestDiff ?? "—"} | formDiff: ${pred.ctxFormDiff?.toFixed(2) ?? "—"} | h2hTotal: ${pred.ctxH2HTotalDelta?.toFixed(1) ?? "—"}`);
    console.log(`  ctxOff: ${pred.ctxOffRatingAvg?.toFixed(1) ?? "—"} | ctxDef: ${pred.ctxDefRatingAvg?.toFixed(1) ?? "—"} | ctxPaceVsLeague: ${pred.ctxPaceVsLeague?.toFixed(2) ?? "—"}`);
    console.log(`  book line: spread ${pred.bookSpreadHome?.toFixed(1) ?? "—"} (${pred.bookSpreadBook ?? ""}) | total ${pred.bookTotal?.toFixed(1) ?? "—"} (${pred.bookTotalBook ?? ""})`);
  } else {
    console.log("No MatchupPrediction stored.");
  }

  const ma = game.matchupAnalyses[0];
  if (ma) {
    console.log(`\nMatchupAnalysis generated: ${ma.generatedAt.toISOString()}`);
    console.log(`  homeMismatchScore: ${ma.homeMismatchScore?.toFixed(2)} | awayMismatchScore: ${ma.awayMismatchScore?.toFixed(2)}`);
  }

  // Series summary
  console.log("\nSeries record going into Game 7:");
  const series = await p.game.findMany({
    where: {
      OR: [
        { homeTeamId: game.homeTeamId, awayTeamId: game.awayTeamId },
        { homeTeamId: game.awayTeamId, awayTeamId: game.homeTeamId },
      ],
      homeScore: { not: null },
      externalId: { contains: "004" },
      date: { gte: new Date(Date.now() - 30 * 86_400_000) },
    },
    orderBy: { date: "asc" },
  });
  let bosWins = 0, phiWins = 0;
  const margins: number[] = [];
  for (const g of series) {
    const h = await p.team.findUnique({ where: { id: g.homeTeamId } });
    const isBosHome = h?.abbreviation === "BOS";
    const m = (g.homeScore ?? 0) - (g.awayScore ?? 0);
    margins.push(Math.abs(m));
    if (m > 0) {
      if (isBosHome) bosWins++; else phiWins++;
    } else {
      if (isBosHome) phiWins++; else bosWins++;
    }
  }
  const avgAbsMargin = margins.length > 0 ? margins.reduce((s, x) => s + x, 0) / margins.length : 0;
  console.log(`  BOS ${bosWins} - PHI ${phiWins}  | avg abs margin in series: ${avgAbsMargin.toFixed(1)} pts`);
  console.log(`  individual margins: ${margins.join(", ")}`);
  await p.$disconnect();
})();
