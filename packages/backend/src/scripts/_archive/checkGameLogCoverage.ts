// Quick coverage report for PlayerGameLog: total rows, distinct
// players, distinct games, % with extended box-score fields, and the
// date range covered. Run before/after a backfill to see the delta.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const total = await p.playerGameLog.count();
  const withSteals = await p.playerGameLog.count({ where: { steals: { not: null } } });
  const distinctGames = await p.playerGameLog.findMany({
    select: { gameId: true },
    distinct: ["gameId"],
  });
  const distinctPlayers = await p.playerGameLog.findMany({
    select: { playerId: true },
    distinct: ["playerId"],
  });
  const finishedGames = await p.game.count({
    where: { homeScore: { not: null }, awayScore: { not: null } },
  });
  const oldest = await p.playerGameLog.findFirst({
    orderBy: { game: { date: "asc" } },
    select: { game: { select: { date: true } } },
  });
  const newest = await p.playerGameLog.findFirst({
    orderBy: { game: { date: "desc" } },
    select: { game: { select: { date: true } } },
  });

  console.log("=== PlayerGameLog coverage ===");
  console.log(`Total rows:            ${total.toLocaleString()}`);
  console.log(`Distinct players:      ${distinctPlayers.length}`);
  console.log(`Distinct games:        ${distinctGames.length}`);
  console.log(`Finished games in DB:  ${finishedGames}`);
  console.log(
    `Game coverage:         ${((distinctGames.length / Math.max(1, finishedGames)) * 100).toFixed(1)}%`,
  );
  console.log(
    `Extended box-score:    ${withSteals.toLocaleString()}/${total.toLocaleString()} (${((withSteals / total) * 100).toFixed(1)}%) have steals/blocks/etc`,
  );
  if (oldest && newest) {
    console.log(`Date range:            ${oldest.game.date.toISOString().slice(0, 10)} → ${newest.game.date.toISOString().slice(0, 10)}`);
  }
  await p.$disconnect();
})();
