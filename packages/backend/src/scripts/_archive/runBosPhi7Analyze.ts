import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const game = await p.game.findFirst({
    where: {
      homeTeam: { abbreviation: "BOS" },
      awayTeam: { abbreviation: "PHI" },
      date: { gte: new Date() },
    },
  });
  if (!game) {
    console.log("No upcoming PHI@BOS game found");
    process.exit(0);
  }
  console.log(`Analyzing game ${game.id} (PHI@BOS Game 7)`);
  const report = await analyzeMatchup(p, game.id);
  console.log("\n--- modelProjection ---");
  console.log(JSON.stringify(report.modelProjection, null, 2));
  console.log("\n--- notes ---");
  for (const n of report.modelProjection.notes) console.log("  ", n);
  await p.$disconnect();
})();
