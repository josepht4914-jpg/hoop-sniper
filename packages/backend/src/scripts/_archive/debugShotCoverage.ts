// How often do we have shot data per player game? Are some recent
// games silently missing shot rows? That would explain "I clicked
// the game and the chart is empty / says no shot data."
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Pick a high-usage player whose absent-shot games would be obvious
  const top = await p.player.findMany({
    select: { id: true, firstName: true, lastName: true },
    where: { impactValue: { gt: 25 } },
    take: 5,
    orderBy: { impactValue: "desc" },
  });
  for (const pl of top) {
    console.log(`\n=== ${pl.firstName} ${pl.lastName} ===`);
    // Last 30 finished games
    const logs = await p.playerGameLog.findMany({
      where: {
        playerId: pl.id,
        minutes: { gt: 0 },
        game: { homeScore: { not: null }, awayScore: { not: null } },
      },
      select: {
        gameId: true,
        points: true,
        minutes: true,
        game: { select: { date: true } },
      },
      orderBy: { game: { date: "desc" } },
      take: 30,
    });
    let withShots = 0;
    let withoutShots = 0;
    const examples: Array<{ date: string; pts: number; shots: number }> = [];
    for (const l of logs) {
      const shotCount = await p.shot.count({
        where: { playerId: pl.id, gameId: l.gameId },
      });
      if (shotCount > 0) withShots++;
      else withoutShots++;
      examples.push({
        date: l.game.date.toISOString().slice(0, 10),
        pts: l.points,
        shots: shotCount,
      });
    }
    console.log(`  Last 30 games: ${withShots} with shots / ${withoutShots} WITHOUT shots`);
    const noShotGames = examples.filter((e) => e.shots === 0);
    if (noShotGames.length > 0) {
      console.log(`  Games missing shot data:`);
      for (const e of noShotGames.slice(0, 8)) {
        console.log(`    ${e.date}  ${e.pts} pts  → 0 shots in DB`);
      }
    }
  }
  await p.$disconnect();
})();
