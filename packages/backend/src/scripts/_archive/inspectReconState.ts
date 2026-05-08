// Quick inspect of reconciliation coverage to size the backlog.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient({ log: ["error"] });
(async () => {
  const total = await p.playerPropPrediction.count({
    where: { reconciledAt: { not: null }, dnp: { not: true } },
  });
  const distinct = await p.playerPropPrediction.findMany({
    where: { reconciledAt: { not: null }, dnp: { not: true } },
    distinct: ["gameId"],
    select: { gameId: true, game: { select: { date: true } } },
  });
  console.log("Reconciled rows:", total);
  console.log("Distinct reconciled games:", distinct.length);
  if (distinct.length > 0) {
    const dates = distinct.map((d) => d.game.date.toISOString().slice(0, 10)).sort();
    console.log(`Date range: ${dates[0]} to ${dates[dates.length - 1]}`);
  }

  const unrec = await p.playerPropPrediction.count({
    where: { reconciledAt: null, dnp: { not: true } },
  });
  console.log("\nUNreconciled rows (no reconciledAt):", unrec);
  const unrecGames = await p.playerPropPrediction.findMany({
    where: { reconciledAt: null },
    distinct: ["gameId"],
    select: {
      gameId: true,
      game: { select: { date: true, homeScore: true, awayScore: true } },
    },
  });
  const finished = unrecGames.filter((g) => g.game.homeScore !== null);
  const future = unrecGames.filter((g) => g.game.homeScore === null);
  console.log(
    `  unreconciled distinct games: ${unrecGames.length} (${finished.length} finished, ${future.length} future)`,
  );
  if (finished.length > 0) {
    const dates = finished
      .map((d) => d.game.date.toISOString().slice(0, 10))
      .sort();
    console.log(`  finished-game date range: ${dates[0]} to ${dates[dates.length - 1]}`);
  }

  await p.$disconnect();
})();
