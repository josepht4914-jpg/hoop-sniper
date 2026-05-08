import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const total = await p.shot.count();
  const withDef = await p.shot.count({ where: { defenderId: { not: null } } });
  console.log(`Total shots: ${total}`);
  console.log(`Shots with defenderId: ${withDef} (${((withDef / total) * 100).toFixed(1)}%)`);

  // Check Giannis vs Achiuwa specifically
  const giannis = await p.player.findFirst({
    where: { firstName: "Giannis" },
    select: { id: true },
  });
  const achiuwa = await p.player.findFirst({
    where: { lastName: "Achiuwa" },
    select: { id: true },
  });
  if (!giannis || !achiuwa) {
    console.log("missing player");
    return;
  }
  // Games where they faced
  const matchups = await p.playerDefenderMatchup.findMany({
    where: {
      shooterId: giannis.id,
      defenderId: achiuwa.id,
      OR: [
        { matchupMinutes: { gte: 1.0 } },
        { partialPossessions: { gte: 5 } },
      ],
    },
    select: { gameId: true, fga: true, matchupMinutes: true, partialPossessions: true, game: { select: { date: true } } },
  });
  console.log(`\nGiannis × Achiuwa matchups: ${matchups.length} games`);
  for (const m of matchups) {
    console.log(
      `  ${m.game.date.toISOString().slice(0, 10)} game=${m.gameId.slice(-8)}  FGA=${m.fga}  mins=${m.matchupMinutes.toFixed(1)}  poss=${m.partialPossessions.toFixed(1)}`,
    );
  }

  if (matchups.length > 0) {
    const gameIds = matchups.map((m) => m.gameId);
    const allShots = await p.shot.count({
      where: { playerId: giannis.id, gameId: { in: gameIds } },
    });
    const shotsWithThisDefender = await p.shot.count({
      where: { playerId: giannis.id, gameId: { in: gameIds }, defenderId: achiuwa.id },
    });
    const shotsWithAnyDefender = await p.shot.count({
      where: { playerId: giannis.id, gameId: { in: gameIds }, defenderId: { not: null } },
    });
    console.log(`\nGiannis's shots in those games:`);
    console.log(`  Total: ${allShots}`);
    console.log(`  With Shot.defenderId = Achiuwa: ${shotsWithThisDefender}`);
    console.log(`  With Shot.defenderId set to ANY defender: ${shotsWithAnyDefender}`);
    console.log(
      `  → Frontend says "${matchups.reduce((s, m) => s + m.fga, 0)} shots" (sum of matchup FGA)`,
    );
    console.log(`  → Backend currently returns all ${allShots} shots in chart (wrong)`);
  }
  await p.$disconnect();
})();
