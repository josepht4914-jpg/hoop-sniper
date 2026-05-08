import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const total = await p.expertPick.count();
  console.log(`Total ExpertPicks in DB: ${total}`);

  const last10 = await p.expertPick.findMany({
    orderBy: { fetchedAt: "desc" },
    take: 10,
    select: {
      source: true,
      sourceUrl: true,
      playerNameRaw: true,
      playerId: true,
      stat: true,
      side: true,
      line: true,
      gameId: true,
      fetchedAt: true,
      rationale: true,
    },
  });
  console.log(`\nMost recent 10 picks:`);
  for (const r of last10) {
    console.log(`  [${r.source}] ${r.playerNameRaw} ${r.stat} ${r.side} ${r.line} — ${r.fetchedAt.toISOString()}`);
    console.log(`    url: ${r.sourceUrl?.slice(0, 80) ?? "—"}`);
    console.log(`    gameId: ${r.gameId ?? "—"}`);
    console.log(`    rationale: ${(r.rationale ?? "").slice(0, 120)}`);
  }

  // Match/resolution rate — how many ExpertPicks have playerId resolved
  const sevenDaysAgo7 = new Date(Date.now() - 7 * 86_400_000);
  const totalRecent = await p.expertPick.count({ where: { fetchedAt: { gte: sevenDaysAgo7 } } });
  const withPlayerId = await p.expertPick.count({ where: { fetchedAt: { gte: sevenDaysAgo7 }, NOT: { playerId: null } } });
  console.log(`\nResolution rate (last 7 days): ${withPlayerId}/${totalRecent} have playerId resolved (gameId is non-nullable, always set)`);

  // Per-source counts last 7 days
  const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);
  const recent = await p.expertPick.groupBy({
    by: ["source"],
    where: { fetchedAt: { gte: sevenDaysAgo } },
    _count: true,
  });
  console.log(`\nPer-source counts in last 7 days:`);
  for (const s of recent) {
    console.log(`  ${s.source}: ${s._count}`);
  }

  // Picks for upcoming games
  const upcomingGames = await p.game.findMany({
    where: { date: { gte: new Date(), lte: new Date(Date.now() + 2 * 86_400_000) } },
    select: { id: true, date: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } },
  });
  console.log(`\n${upcomingGames.length} upcoming games in next 2 days`);
  for (const g of upcomingGames) {
    const picksForGame = await p.expertPick.count({ where: { gameId: g.id } });
    console.log(`  ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation} ${g.date.toISOString()}: ${picksForGame} expert picks`);
  }

  await p.$disconnect();
})();
