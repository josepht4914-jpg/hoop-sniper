// Did SAS play on 5/6? Or is the user expecting a game they actually
// don't have? Show every SAS game between 5/4 and 5/8 inclusive.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const TEAM_ID = "cmnt4ow2k000q6jlgsh3xkfjq";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const games = await p.game.findMany({
    where: {
      OR: [{ homeTeamId: TEAM_ID }, { awayTeamId: TEAM_ID }],
      date: { gte: new Date("2026-05-03"), lte: new Date("2026-05-09") },
    },
    orderBy: { date: "asc" },
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      externalId: true,
      homeTeam: { select: { abbreviation: true, id: true } },
      awayTeam: { select: { abbreviation: true, id: true } },
    },
  });
  console.log(`SAS games between 5/3 and 5/9:`);
  for (const g of games) {
    const isHome = g.homeTeam.id === TEAM_ID;
    const opp = isHome ? g.awayTeam.abbreviation : g.homeTeam.abbreviation;
    const venue = isHome ? "vs" : "@";
    const score =
      g.homeScore != null
        ? `${isHome ? g.homeScore : g.awayScore}-${isHome ? g.awayScore : g.homeScore}`
        : "scheduled";
    console.log(
      `  ${g.date.toISOString().slice(0, 16)}  ${venue} ${opp}  ${score}  extId=${g.externalId}`,
    );
  }

  console.log(`\nAny finished game in DB on 2026-05-06 (any team)?`);
  const may6 = await p.game.findMany({
    where: {
      date: { gte: new Date("2026-05-06"), lt: new Date("2026-05-07") },
    },
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  for (const g of may6) {
    console.log(
      `  ${g.date.toISOString().slice(0, 16)}  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}  ${g.awayScore ?? "-"}-${g.homeScore ?? "-"}`,
    );
  }
  await p.$disconnect();
})();
