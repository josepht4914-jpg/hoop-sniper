import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const pairs = [
    ["MIN", "DEN"],
    ["ATL", "NYK"],
    ["DET", "ORL"],
    ["CLE", "TOR"],
  ];
  for (const [a, b] of pairs) {
    const teamA = await p.team.findFirst({ where: { abbreviation: a } });
    const teamB = await p.team.findFirst({ where: { abbreviation: b } });
    if (!teamA || !teamB) continue;
    // Last 30 days head-to-head, only playoff games (externalId starts with "004")
    const since = new Date(Date.now() - 30 * 86_400_000);
    const h2h = await p.game.findMany({
      where: {
        date: { gte: since },
        OR: [
          { homeTeamId: teamA.id, awayTeamId: teamB.id },
          { homeTeamId: teamB.id, awayTeamId: teamA.id },
        ],
        homeScore: { not: null },
      },
      select: {
        externalId: true,
        date: true,
        homeTeamId: true,
        homeScore: true,
        awayScore: true,
      },
      orderBy: { date: "asc" },
    });
    let aWins = 0;
    let bWins = 0;
    const playoffs = h2h.filter((g) => g.externalId.includes("004"));
    for (const g of playoffs) {
      const aIsHome = g.homeTeamId === teamA.id;
      const aScore = aIsHome ? g.homeScore! : g.awayScore!;
      const bScore = aIsHome ? g.awayScore! : g.homeScore!;
      if (aScore > bScore) aWins++;
      else bWins++;
    }
    console.log(`${a} vs ${b}: ${aWins}-${bWins} (${playoffs.length} playoff H2H games in last 30d)`);
    if (aWins >= 4 || bWins >= 4) {
      console.log(`  → SERIES CLOSED (${aWins >= 4 ? a : b} won)`);
    }
    // Upcoming entries still on the books
    const upcoming = await p.game.findMany({
      where: {
        date: { gte: new Date() },
        homeScore: null,
        OR: [
          { homeTeamId: teamA.id, awayTeamId: teamB.id },
          { homeTeamId: teamB.id, awayTeamId: teamA.id },
        ],
      },
      select: { externalId: true, date: true },
    });
    for (const u of upcoming) {
      console.log(`  upcoming: ${u.date.toISOString()} (${u.externalId})`);
    }
  }
  await p.$disconnect();
})();
