import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const bos = await p.team.findFirst({ where: { abbreviation: "BOS" } });
  const phi = await p.team.findFirst({ where: { abbreviation: "PHI" } });
  if (!bos || !phi) process.exit(1);

  // Find the BOS-PHI games (any direction) within the last + next 3 days
  const games = await p.game.findMany({
    where: {
      OR: [
        { homeTeamId: bos.id, awayTeamId: phi.id },
        { homeTeamId: phi.id, awayTeamId: bos.id },
      ],
      date: { gte: new Date(Date.now() - 7 * 86_400_000), lte: new Date(Date.now() + 3 * 86_400_000) },
    },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      predictions: true,
    },
    orderBy: { date: "desc" },
  });
  for (const g of games) {
    const h = g.homeTeam.abbreviation;
    const a = g.awayTeam.abbreviation;
    const tipoff = g.date.toISOString().slice(0, 16).replace("T", " ");
    const final = g.homeScore != null ? `${a} ${g.awayScore} - ${h} ${g.homeScore}` : "PRE-TIP";
    console.log(`\n${a}@${h}  ${tipoff}  ${final}`);
    const pred = g.predictions[0];
    if (!pred) {
      console.log("  no MatchupPrediction stored");
      continue;
    }
    console.log(`  Predicted total:   ${pred.predictedTotal.toFixed(1)} (calibrated ${pred.calibratedTotal?.toFixed(1) ?? "—"})`);
    console.log(`  Predicted margin:  ${pred.predictedHomeMargin.toFixed(1)} (calibrated ${pred.calibratedHomeMargin?.toFixed(1) ?? "—"})  // home-team perspective`);
    console.log(`  Predicted home win prob: ${(pred.predictedHomeWinProb * 100).toFixed(1)}%`);
    if (pred.actualTotal != null) {
      console.log(`  Actual total: ${pred.actualTotal} | actual margin: ${pred.actualHomeMargin?.toFixed(1) ?? "—"} | home won: ${pred.actualHomeWon}`);
    }
    // Show context features that fed in
    console.log(`  Context: pace ${pred.ctxPaceVsLeague?.toFixed(2) ?? "—"} | offRtg ${pred.ctxOffRatingAvg?.toFixed(1) ?? "—"} | defRtg ${pred.ctxDefRatingAvg?.toFixed(1) ?? "—"}`);
    console.log(`           starOut ${pred.ctxStarOutImpact?.toFixed(1) ?? "—"} | restDiff ${pred.ctxRestDiff ?? "—"} | h2hTotal ${pred.ctxH2HTotalDelta?.toFixed(1) ?? "—"} | formDiff ${pred.ctxFormDiff?.toFixed(2) ?? "—"}`);
    // (ctxHomeB2b/ctxAwayB2b columns aren't in current schema; just show the rest)
    console.log(`  Book: spread ${pred.bookSpreadHome?.toFixed(1) ?? "—"} (${pred.bookSpreadBook ?? ""}) | total ${pred.bookTotal?.toFixed(1) ?? "—"} (${pred.bookTotalBook ?? ""})`);
  }

  // Show recent BOS vs PHI head-to-head
  console.log("\n=== Last 8 BOS-PHI games (any context) ===");
  const recent = await p.game.findMany({
    where: {
      OR: [
        { homeTeamId: bos.id, awayTeamId: phi.id },
        { homeTeamId: phi.id, awayTeamId: bos.id },
      ],
      homeScore: { not: null },
    },
    select: { date: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } }, homeScore: true, awayScore: true, externalId: true },
    orderBy: { date: "desc" },
    take: 8,
  });
  for (const g of recent) {
    const margin = (g.homeScore ?? 0) - (g.awayScore ?? 0);
    const winner = margin > 0 ? g.homeTeam.abbreviation : g.awayTeam.abbreviation;
    const playoff = g.externalId.includes("004") ? " [playoff]" : "";
    console.log(`  ${g.date.toISOString().slice(0,10)} ${g.awayTeam.abbreviation} ${g.awayScore} @ ${g.homeTeam.abbreviation} ${g.homeScore} → ${winner} by ${Math.abs(margin)}${playoff}`);
  }
  await p.$disconnect();
})();
