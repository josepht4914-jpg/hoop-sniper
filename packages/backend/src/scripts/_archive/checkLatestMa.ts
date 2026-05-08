import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const ma = await p.matchupAnalysis.findMany({
    orderBy: { generatedAt: "desc" },
    take: 5,
    select: { id: true, generatedAt: true, gameId: true, game: { select: { homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } } } },
  });
  console.log("Latest 5 matchupAnalyses:");
  for (const m of ma) {
    console.log(`  ${m.generatedAt.toISOString()} ${m.game.awayTeam.abbreviation}@${m.game.homeTeam.abbreviation}`);
  }
  await p.$disconnect();
})();
