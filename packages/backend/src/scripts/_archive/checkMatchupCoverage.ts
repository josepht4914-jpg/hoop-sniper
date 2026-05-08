// One-shot diagnostic: how much PlayerDefenderMatchup coverage do
// we have? Without rows here, the Matchup Explorer's "shots vs
// defender" filter degrades to empty for every pair.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const total = await p.playerDefenderMatchup.count();
  console.log(`PlayerDefenderMatchup rows: ${total}`);

  const distinctGames = await p.playerDefenderMatchup.findMany({
    select: { gameId: true },
    distinct: ["gameId"],
  });
  console.log(`Distinct games covered: ${distinctGames.length}`);

  const finishedGames = await p.game.count({
    where: { homeScore: { not: null } },
  });
  console.log(`Finished games in DB: ${finishedGames}`);
  console.log(`Coverage: ${((distinctGames.length / Math.max(1, finishedGames)) * 100).toFixed(1)}%`);

  if (total > 0) {
    const sample = await p.playerDefenderMatchup.findFirst({
      include: {
        defender: { select: { firstName: true, lastName: true } },
        shooter: { select: { firstName: true, lastName: true } },
      },
      orderBy: { matchupMinutes: "desc" },
    });
    console.log("\nTop-minutes pair:");
    console.log(`  ${sample?.shooter.firstName} ${sample?.shooter.lastName} vs ${sample?.defender.firstName} ${sample?.defender.lastName}: ${sample?.matchupMinutes.toFixed(1)} min, ${sample?.fga} FGA`);
  }
  await p.$disconnect();
})();
