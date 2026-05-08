// Why are 13 games still showing in the admin tab after the May 5
// reset? Check if NBA primetime games tonight (May 4 ET) are
// timestamped in the database as May 5 UTC due to timezone shift.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const cutoff = new Date("2026-05-05T00:00:00Z");
  const games = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: cutoff },
    },
    select: {
      date: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: { date: "desc" },
    take: 30,
  });
  console.log(`Games dated >= May 5 UTC (currently passing filter): ${games.length}\n`);
  for (const g of games) {
    console.log(`  ${g.date.toISOString()}  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}`);
  }
  // Most-recent finished game regardless of date
  const latest = await p.game.findMany({
    where: { homeScore: { not: null } },
    orderBy: { date: "desc" },
    take: 5,
    select: {
      date: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  console.log(`\nMost recent finished games (any date):`);
  for (const g of latest) {
    console.log(`  ${g.date.toISOString()}  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}`);
  }
  await p.$disconnect();
})();
