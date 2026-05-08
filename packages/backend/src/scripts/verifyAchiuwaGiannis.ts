// Final verification: with shot data at 100% coverage, does the
// Achiuwa-shooting-vs-Giannis-defending matchup now show all 10 of
// the matchup attempts on the chart instead of 3?
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const achiuwa = await p.player.findFirst({
    where: { lastName: "Achiuwa" },
    select: { id: true, firstName: true, lastName: true },
  });
  const giannis = await p.player.findFirst({
    where: { firstName: "Giannis" },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!achiuwa || !giannis) throw new Error("missing player");
  console.log(
    `Shooter: ${achiuwa.firstName} ${achiuwa.lastName}  |  Defender: ${giannis.firstName} ${giannis.lastName}`,
  );

  // Replicate the /api/players/:id/shotchart filter pipeline
  const matchups = await p.playerDefenderMatchup.findMany({
    where: {
      shooterId: achiuwa.id,
      defenderId: giannis.id,
      OR: [
        { matchupMinutes: { gte: 1.0 } },
        { partialPossessions: { gte: 5 } },
      ],
    },
    select: {
      gameId: true,
      fga: true,
      fgm: true,
      threesAttempted: true,
      threesMade: true,
      points: true,
      matchupMinutes: true,
    },
  });
  const gameIdFilter = matchups.map((m) => m.gameId);
  const matchupFga = matchups.reduce((a, m) => a + m.fga, 0);
  const matchupFgm = matchups.reduce((a, m) => a + m.fgm, 0);
  const matchupPoints = matchups.reduce((a, m) => a + m.points, 0);
  const matchupMinutes = matchups.reduce((a, m) => a + m.matchupMinutes, 0);

  const shots = await p.shot.findMany({
    where: { playerId: achiuwa.id, gameId: { in: gameIdFilter } },
    select: { x: true, y: true, made: true },
  });

  console.log(`\nMatchup totals (PlayerDefenderMatchup, authoritative):`);
  console.log(`  ${matchupGameCount()}  fga=${matchupFga}  fgm=${matchupFgm}  pts=${matchupPoints}  mins=${matchupMinutes.toFixed(1)}`);
  function matchupGameCount(): string { return `games=${matchups.length}`; }
  console.log(`\nShot rows in those games (chart will render dots for each):`);
  console.log(`  ${shots.length} dots`);
  const made = shots.filter((s) => s.made).length;
  console.log(`  made=${made}  missed=${shots.length - made}`);

  console.log(`\nVerdict: chart now has ${shots.length} dots — vs matchupFga=${matchupFga}`);
  if (shots.length >= matchupFga) {
    console.log(
      `  ✅ Chart count ≥ matchup count. The "PBP coverage incomplete" warning will NOT fire.`,
    );
  } else {
    console.log(
      `  ⚠ Chart count (${shots.length}) < matchup count (${matchupFga}). Coverage gap of ${matchupFga - shots.length} attempts.`,
    );
  }

  await p.$disconnect();
})();
