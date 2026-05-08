// Quick non-blocking diagnostic: is the consensus scraper actually
// landing rows? Counts expert_picks by recency and groups today's
// upcoming games by how many expert picks each has.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const now = Date.now();
  const counts = {
    last5min: await p.expertPick.count({
      where: { fetchedAt: { gte: new Date(now - 5 * 60_000) } },
    }),
    last1hr: await p.expertPick.count({
      where: { fetchedAt: { gte: new Date(now - 60 * 60_000) } },
    }),
    last24hr: await p.expertPick.count({
      where: { fetchedAt: { gte: new Date(now - 24 * 60 * 60_000) } },
    }),
    total: await p.expertPick.count(),
  };
  console.log("\nExpert pick rows by recency:");
  console.log(`  last 5 min:  ${counts.last5min}`);
  console.log(`  last 1 hr:   ${counts.last1hr}`);
  console.log(`  last 24 hr:  ${counts.last24hr}`);
  console.log(`  total in db: ${counts.total}`);

  // Most recent rows so we can see what landed and from which source
  const recent = await p.expertPick.findMany({
    orderBy: { fetchedAt: "desc" },
    take: 5,
    select: {
      source: true,
      stat: true,
      side: true,
      line: true,
      fetchedAt: true,
      sourceUrl: true,
      playerNameRaw: true,
    },
  });
  console.log("\nMost recent rows (any game):");
  for (const r of recent) {
    const ageMin = ((now - r.fetchedAt.getTime()) / 60_000).toFixed(0);
    console.log(
      `  ${ageMin}m ago · ${r.source.padEnd(22)} · ${r.playerNameRaw.padEnd(20)} ${r.stat} ${r.side ?? "?"} ${r.line ?? ""}`,
    );
  }

  // Now scope to TODAY's upcoming games
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const tomorrow = new Date(todayStart.getTime() + 24 * 60 * 60_000);
  const games = await p.game.findMany({
    where: {
      date: { gte: todayStart, lt: tomorrow },
      homeScore: null,
    },
    select: {
      id: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  console.log(`\nToday's upcoming games: ${games.length}`);
  for (const g of games) {
    const c = await p.expertPick.count({
      where: { gameId: g.id, side: { not: null } },
    });
    console.log(`  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}: ${c} expert picks`);
  }
  await p.$disconnect();
})();
