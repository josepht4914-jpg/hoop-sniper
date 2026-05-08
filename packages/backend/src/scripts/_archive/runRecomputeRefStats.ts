// One-shot: populate the RefereeFoulStats table for the new factor
// emissions. Re-runs `recomputeRefereeFoulStats()` against the current
// GameOfficial + box-score data.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { recomputeRefereeFoulStats } from "../services/analytics/refereeEffects";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const before = await p.refereeFoulStats.count();
  console.log(`Before: ${before} rows in referee_foul_stats`);
  const result = await recomputeRefereeFoulStats(p);
  console.log(`Result: ${JSON.stringify(result)}`);
  const after = await p.refereeFoulStats.count();
  console.log(`After: ${after} rows in referee_foul_stats`);
  // Spot-check: pull the highest-foul ref crews
  const top = await p.refereeFoulStats.findMany({
    orderBy: { totalPointsVsLeague: "desc" },
    take: 5,
    include: { official: { select: { name: true } } },
  });
  console.log(`\nTop 5 high-foul/high-total ref crews:`);
  for (const r of top) {
    console.log(
      `  ${r.official.name.padEnd(30)} games=${r.gamesOfficiated.toString().padStart(3)}  fta-vs-league=${r.ftaVsLeague.toFixed(2).padStart(6)}  total-vs-league=${r.totalPointsVsLeague.toFixed(2).padStart(6)}`,
    );
  }
  await p.$disconnect();
})();
