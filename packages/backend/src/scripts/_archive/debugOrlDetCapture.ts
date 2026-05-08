// Diagnose why ORL @ DET picks are mostly PROXY: are sportsbooks not
// offering lines for those players, or did our capture pipeline fail?
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // Find recent ORL @ DET games (or DET @ ORL — playoff series rotates)
  const games = await p.game.findMany({
    where: {
      OR: [
        { homeTeam: { abbreviation: "DET" }, awayTeam: { abbreviation: "ORL" } },
        { homeTeam: { abbreviation: "ORL" }, awayTeam: { abbreviation: "DET" } },
      ],
      date: { gte: new Date(Date.now() - 10 * 86400 * 1000) },
    },
    include: { homeTeam: true, awayTeam: true },
    orderBy: { date: "desc" },
    take: 5,
  });

  for (const g of games) {
    console.log(`\n=== ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation} ${g.date.toISOString()} ===`);
    console.log(`gameId: ${g.id}`);
    console.log(`final score: ${g.homeScore != null ? `${g.homeScore}-${g.awayScore}` : "PENDING"}`);

    // Per-stat capture rate
    const preds = await p.playerPropPrediction.findMany({
      where: { gameId: g.id },
      select: { playerId: true, stat: true, bookLine: true, bookLineSource: true, predictedAt: true },
    });
    if (preds.length === 0) {
      console.log("  No PlayerPropPrediction rows recorded for this game.");
      continue;
    }
    const tipoff = g.date.getTime();
    let preTipWith = 0,
      preTipNo = 0,
      postTipWith = 0,
      postTipNo = 0;
    const sourceCounts = new Map<string, number>();
    for (const r of preds) {
      const isPreTip = r.predictedAt.getTime() <= tipoff;
      if (r.bookLine != null) {
        if (isPreTip) preTipWith++;
        else postTipWith++;
        const s = r.bookLineSource ?? "(unknown)";
        sourceCounts.set(s, (sourceCounts.get(s) ?? 0) + 1);
      } else {
        if (isPreTip) preTipNo++;
        else postTipNo++;
      }
    }
    console.log(`  Total picks recorded: ${preds.length}`);
    console.log(`  PRE-TIP captured:   ${preTipWith} (would count as real, gradeable)`);
    console.log(`  PRE-TIP no line:    ${preTipNo}`);
    console.log(`  POST-TIP captured:  ${postTipWith} (excluded by strict filter)`);
    console.log(`  POST-TIP no line:   ${postTipNo}`);
    if (sourceCounts.size > 0) {
      console.log(`  Sources:`);
      for (const [s, n] of sourceCounts) console.log(`    ${s}: ${n}`);
    }

    // Per-stat breakdown
    const byStat = new Map<string, { with: number; no: number }>();
    for (const r of preds) {
      const cur = byStat.get(r.stat) ?? { with: 0, no: 0 };
      if (r.bookLine != null) cur.with++;
      else cur.no++;
      byStat.set(r.stat, cur);
    }
    console.log(`  Per-stat breakdown:`);
    for (const [stat, c] of byStat) {
      const total = c.with + c.no;
      console.log(`    ${stat.padEnd(10)}: ${c.with}/${total} captured`);
    }

    // Was the matchup analysis itself generated PRE-tipoff?
    const ma = await p.matchupAnalysis.findUnique({
      where: { gameId: g.id },
      select: { generatedAt: true },
    });
    if (ma) {
      const isPre = ma.generatedAt.getTime() <= tipoff;
      console.log(`  MatchupAnalysis generated: ${ma.generatedAt.toISOString()} (${isPre ? "PRE-TIP" : "POST-TIP"})`);
    }
  }
  await p.$disconnect();
})();
