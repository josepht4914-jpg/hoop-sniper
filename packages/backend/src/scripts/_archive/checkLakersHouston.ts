import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const lal = await p.team.findFirst({ where: { abbreviation: "LAL" } });
  const hou = await p.team.findFirst({ where: { abbreviation: "HOU" } });
  if (!lal || !hou) { console.log("teams not found"); process.exit(1); }
  // Last 30d playoff H2H
  const since = new Date(Date.now() - 30 * 86_400_000);
  const h2h = await p.game.findMany({
    where: {
      date: { gte: since },
      OR: [
        { homeTeamId: lal.id, awayTeamId: hou.id },
        { homeTeamId: hou.id, awayTeamId: lal.id },
      ],
    },
    select: { externalId: true, date: true, homeScore: true, awayScore: true, homeTeamId: true },
    orderBy: { date: "asc" },
  });
  let lalWins = 0, houWins = 0;
  for (const g of h2h) {
    if (g.homeScore == null) continue;
    if (!g.externalId.includes("004")) continue;
    const winner = g.homeScore > g.awayScore! ? g.homeTeamId : (g.homeTeamId === lal.id ? hou.id : lal.id);
    if (winner === lal.id) lalWins++;
    else houWins++;
  }
  console.log(`LAL vs HOU: ${lalWins}-${houWins} playoff wins in last 30d`);
  console.log(`Series ${lalWins >= 4 || houWins >= 4 ? "CLOSED" : "alive"}`);
  // Today's upcoming
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const tomorrow = new Date(todayStart.getTime() + 24 * 60 * 60_000);
  const tonight = await p.game.findFirst({
    where: {
      date: { gte: todayStart, lt: tomorrow },
      homeScore: null,
      OR: [
        { homeTeamId: lal.id, awayTeamId: hou.id },
        { homeTeamId: hou.id, awayTeamId: lal.id },
      ],
    },
    select: { id: true, externalId: true, date: true, matchupAnalyses: { take: 1 } },
  });
  if (!tonight) {
    console.log("No LAL-HOU game scheduled tonight");
    await p.$disconnect();
    return;
  }
  console.log(`\nTonight's LAL-HOU game: ${tonight.id} (${tonight.externalId}) at ${tonight.date.toISOString()}`);
  const ma = tonight.matchupAnalyses[0];
  if (!ma) {
    console.log("  → NO matchup_analysis row — best-bets has nothing to evaluate");
    await p.$disconnect();
    return;
  }
  const players = (ma.playerProjections as Array<{ name?: string; projections?: Array<{ stat?: string; mid?: number; bookLine?: { value?: number } }> }>) ?? [];
  const STRONG_EDGE: Record<string, number> = { points: 4, rebounds: 1.6, assists: 1.6, threes: 0.9, pra: 4.5 };
  let qualified = 0;
  for (const pp of players) {
    for (const sp of pp.projections ?? []) {
      const s = sp.stat;
      if (!s || !STRONG_EDGE[s]) continue;
      const mid = sp.mid;
      const line = sp.bookLine?.value;
      if (mid == null || line == null) continue;
      const edge = Math.abs(mid - line);
      if (edge >= STRONG_EDGE[s]) {
        qualified++;
        if (qualified <= 3) console.log(`  qualifying edge: ${pp.name} ${s}: model ${mid} vs line ${line} (edge ${edge.toFixed(1)})`);
      }
    }
  }
  console.log(`  total props w/ strong-edge magnitude: ${qualified}`);
  // Expert picks
  const ePicks = await p.expertPick.findMany({
    where: { gameId: tonight.id, side: { not: null } },
    select: { source: true, playerNameRaw: true, stat: true, side: true, line: true },
  });
  console.log(`  expert picks for this game: ${ePicks.length}`);
  for (const ep of ePicks) {
    console.log(`    ${ep.source.padEnd(22)}  ${ep.playerNameRaw.padEnd(20)} ${ep.stat} ${ep.side} ${ep.line ?? ""}`);
  }
  await p.$disconnect();
})();
