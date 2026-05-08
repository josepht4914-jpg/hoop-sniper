// Why doesn't Jose Alvarado have shots for older games?
// Diagnose: is it ingest failure, player-ID mismatch, or NBA.com
// purging old PBP data?
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const player = await p.player.findFirst({
    where: { firstName: "Jose", lastName: { contains: "Alvarado" } },
    select: { id: true, firstName: true, lastName: true, externalId: true },
  });
  if (!player) {
    console.log("Alvarado not found");
    process.exit(1);
  }
  console.log(`Player: ${player.firstName} ${player.lastName}`);
  console.log(`  internal id:  ${player.id}`);
  console.log(`  external id:  ${player.externalId}\n`);

  const totalLogs = await p.playerGameLog.count({ where: { playerId: player.id } });
  const totalShots = await p.shot.count({ where: { playerId: player.id } });
  console.log(`Total game logs: ${totalLogs}`);
  console.log(`Total shot rows: ${totalShots}\n`);

  // For each of his last 30 game logs, check shot count
  const logs = await p.playerGameLog.findMany({
    where: {
      playerId: player.id,
      minutes: { gt: 0 },
      game: { homeScore: { not: null }, awayScore: { not: null } },
    },
    orderBy: { game: { date: "desc" } },
    take: 30,
    select: {
      gameId: true,
      points: true,
      game: { select: { date: true, externalId: true } },
    },
  });

  console.log(`Per-game shot coverage (last ${logs.length} games):`);
  let withShots = 0;
  let withoutShots = 0;
  const noShotGames: typeof logs = [];
  for (const l of logs) {
    const shotCount = await p.shot.count({
      where: { playerId: player.id, gameId: l.gameId },
    });
    if (shotCount > 0) withShots++;
    else {
      withoutShots++;
      noShotGames.push(l);
    }
  }
  console.log(`  WITH shots:    ${withShots}`);
  console.log(`  WITHOUT shots: ${withoutShots}\n`);

  // For games without shots, check: does the GAME have ANY shots at all
  // (from any player)? If no shots for the whole game, the PBP ingest
  // never ran. If there ARE shots from other players, then it's a
  // player-mapping issue (Alvarado not linked to PBP rows).
  console.log(`Games without Alvarado's shots — what other shots exist?`);
  for (const g of noShotGames.slice(0, 6)) {
    const totalGameShots = await p.shot.count({ where: { gameId: g.gameId } });
    const distinctPlayers = await p.shot.findMany({
      where: { gameId: g.gameId },
      select: { playerId: true },
      distinct: ["playerId"],
    });
    console.log(
      `  ${g.game.date.toISOString().slice(0, 10)} ${g.points}pts (${g.game.externalId}): ${totalGameShots} total shots from ${distinctPlayers.length} players`,
    );
  }
  await p.$disconnect();
})();
