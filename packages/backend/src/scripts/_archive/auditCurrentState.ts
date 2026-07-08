import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const upcoming = await p.game.findMany({
    where: {
      homeScore: null,
      date: { gt: new Date(), lt: new Date(Date.now() + 7 * 86_400_000) },
    },
    select: {
      id: true,
      date: true,
      externalId: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: { date: "asc" },
    take: 20,
  });
  for (const g of upcoming) {
    const ppp = await p.playerPropPrediction.count({
      // Prisma quirk: `dnp: { not: true }` on a nullable Boolean does
      // NOT match `dnp = NULL` rows (SQL's `dnp != true` evaluates to
      // NULL for null values, which doesn't pass WHERE). Unreconciled
      // PPP rows have `dnp = NULL`. Use OR-with-null to match correctly.
      where: { gameId: g.id, OR: [{ dnp: false }, { dnp: null }] },
    });
    const ma = await p.matchupAnalysis.findFirst({
      where: { gameId: g.id },
      select: { generatedAt: true },
    });
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${g.awayTeam.abbreviation.padEnd(3)} @ ${g.homeTeam.abbreviation.padEnd(3)}  PPP=${ppp.toString().padStart(3)}  MA=${ma ? ma.generatedAt.toISOString().slice(11, 16) : "null"}`,
    );
  }
  await p.$disconnect();
})();
