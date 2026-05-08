// Diagnose: does Bam Adebayo actually have only 20 game logs in our
// DB, or is something capping the recent-games endpoint output below
// what was requested?
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const player = await p.player.findFirst({
    where: {
      OR: [
        { firstName: { contains: "Bam" }, lastName: { contains: "Adebayo" } },
        { firstName: "Edrice", lastName: { contains: "Adebayo" } }, // legal name fallback
      ],
    },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!player) {
    console.log("Bam not found");
    process.exit(1);
  }
  console.log(`Player: ${player.firstName} ${player.lastName} (${player.id})\n`);

  // Total log rows
  const total = await p.playerGameLog.count({ where: { playerId: player.id } });
  console.log(`Total PlayerGameLog rows in DB: ${total}`);

  // Filtered the same way the recent-games endpoint filters
  const filtered = await p.playerGameLog.count({
    where: {
      playerId: player.id,
      minutes: { gt: 0 },
      game: { homeScore: { not: null }, awayScore: { not: null } },
    },
  });
  console.log(`After endpoint filters (minutes>0 + game finished): ${filtered}\n`);

  // What's getting filtered out?
  const dnpRows = await p.playerGameLog.count({
    where: { playerId: player.id, minutes: { lte: 0 } },
  });
  console.log(`DNP rows (minutes <= 0): ${dnpRows}`);

  const inProgressRows = await p.playerGameLog.count({
    where: {
      playerId: player.id,
      minutes: { gt: 0 },
      game: { OR: [{ homeScore: null }, { awayScore: null }] },
    },
  });
  console.log(`In-progress games: ${inProgressRows}`);

  // Show the most recent few logs to see what dates they span
  const recent = await p.playerGameLog.findMany({
    where: {
      playerId: player.id,
      minutes: { gt: 0 },
      game: { homeScore: { not: null }, awayScore: { not: null } },
    },
    orderBy: { game: { date: "desc" } },
    take: 30,
    select: {
      points: true,
      minutes: true,
      game: { select: { date: true, externalId: true } },
    },
  });
  console.log(`\nMost recent ${recent.length} game logs:`);
  for (const r of recent.slice(0, 5)) {
    console.log(`  ${r.game.date.toISOString().slice(0, 10)} ${r.points}pts ${r.minutes}min  (${r.game.externalId})`);
  }
  if (recent.length > 0) {
    console.log(`  ...`);
    const oldest = recent[recent.length - 1];
    console.log(`  ${oldest.game.date.toISOString().slice(0, 10)} ${oldest.points}pts ${oldest.minutes}min  (${oldest.game.externalId})`);
  }

  // Count games this player should have appeared in (Heat games)
  if (player.teamId) {
    const teamGames = await p.game.count({
      where: {
        OR: [{ homeTeamId: player.teamId }, { awayTeamId: player.teamId }],
        homeScore: { not: null },
        awayScore: { not: null },
      },
    });
    console.log(`\nFinished games for Bam's team (Heat): ${teamGames}`);
    console.log(`Coverage rate: ${((filtered / teamGames) * 100).toFixed(1)}%`);
  }
  await p.$disconnect();
})();
