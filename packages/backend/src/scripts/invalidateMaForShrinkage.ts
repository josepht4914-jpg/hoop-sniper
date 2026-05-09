// After landing the empirical defender-shrinkage + 1.0 PPG cap,
// invalidate any MatchupAnalysis rows for upcoming games so the
// next page request regenerates with the new (smaller) defender
// effects.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const upcoming = await p.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 6 * 3600 * 1000),
        lt: new Date(Date.now() + 36 * 3600 * 1000),
      },
      homeScore: null,
    },
    select: { id: true },
  });
  const cleared = await p.matchupAnalysis.deleteMany({
    where: { gameId: { in: upcoming.map((g) => g.id) } },
  });
  console.log(`Cleared ${cleared.count} MA rows across ${upcoming.length} upcoming games.`);
  await p.$disconnect();
})();
