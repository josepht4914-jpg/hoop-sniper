import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const total = await p.shot.count();
  const finishedGames = await p.game.count({ where: { homeScore: { not: null } } });
  const finishedGamesWithShots = await p.game.count({
    where: { homeScore: { not: null }, shots: { some: {} } },
  });
  const finishedNoShots = await p.game.count({
    where: { homeScore: { not: null }, shots: { none: {} } },
  });
  console.log(`Total shot rows: ${total}`);
  console.log(`Finished games: ${finishedGames}`);
  console.log(`Finished games WITH shots: ${finishedGamesWithShots}`);
  console.log(`Finished games WITHOUT shots: ${finishedNoShots}`);
  console.log(`Coverage: ${((finishedGamesWithShots / finishedGames) * 100).toFixed(1)}%`);

  // Recent missing - any 2026 finished games without shots
  const recentMissing = await p.game.findMany({
    where: {
      homeScore: { not: null },
      shots: { none: {} },
      date: { gte: new Date("2026-04-01") },
    },
    select: {
      id: true,
      date: true,
      externalId: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: { date: "desc" },
    take: 15,
  });
  console.log(`\nRecent (April 2026+) finished games missing shots:`);
  for (const g of recentMissing) {
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation}  ${g.externalId}`,
    );
  }

  // What about shot coverage for stars on the player page?
  // Look at Embiid's shot history specifically.
  const embiid = await p.player.findFirst({
    where: { lastName: "Embiid" },
    select: { id: true },
  });
  if (embiid) {
    const embiidShots = await p.shot.count({ where: { playerId: embiid.id } });
    const embiidGames = await p.shot.findMany({
      where: { playerId: embiid.id },
      distinct: ["gameId"],
      select: { gameId: true },
    });
    console.log(`\nEmbiid shot rows: ${embiidShots} across ${embiidGames.length} games`);
  }

  await p.$disconnect();
})();
