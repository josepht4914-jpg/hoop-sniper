import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const games = await prisma.game.findMany({
    where: {
      date: { gte: new Date(Date.now() - 6 * 3600000), lt: new Date(Date.now() + 30 * 3600000) },
      homeScore: null,
    },
    include: { homeTeam: true, awayTeam: true, expertPicks: { include: { player: true } } },
    orderBy: { date: "asc" },
  });
  for (const g of games) {
    const matched = g.expertPicks.filter((e) => e.playerId);
    console.log(`\n${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}  ${g.date.toISOString().slice(0,16).replace("T"," ")}  (${matched.length} matched picks)`);
    for (const e of matched) {
      const p = e.player ? `${e.player.firstName} ${e.player.lastName}` : "?";
      console.log(`  ${p.padEnd(24)} ${e.stat.padEnd(8)} ${(e.side ?? "?").padEnd(5)} ${e.line ?? "?"}  src=${e.source}`);
    }
  }
  await prisma.$disconnect();
})();
