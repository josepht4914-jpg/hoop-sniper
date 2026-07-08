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
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: { date: "asc" },
    take: 20,
  });
  console.log(
    `${"date".padEnd(12)} ${"matchup".padEnd(13)} ${"PPP_total".padStart(9)} ${"PPP_alive".padStart(9)} ${"PPP_dnpT".padStart(8)} ${"PPP_dnpN".padStart(8)} ${"PPP_dnpF".padStart(8)} MA`,
  );
  for (const g of upcoming) {
    const all = await p.playerPropPrediction.count({ where: { gameId: g.id } });
    const dnpTrue = await p.playerPropPrediction.count({
      where: { gameId: g.id, dnp: true },
    });
    const dnpFalse = await p.playerPropPrediction.count({
      where: { gameId: g.id, dnp: false },
    });
    const dnpNull = await p.playerPropPrediction.count({
      where: { gameId: g.id, dnp: null },
    });
    // Prisma `not: true` on nullable Boolean misses NULL rows (SQL
    // semantics). Use OR-with-null to count all non-DNP rows.
    const alive = await p.playerPropPrediction.count({
      where: { gameId: g.id, OR: [{ dnp: false }, { dnp: null }] },
    });
    const ma = await p.matchupAnalysis.findFirst({
      where: { gameId: g.id },
      select: { generatedAt: true },
    });
    console.log(
      `${g.date.toISOString().slice(0, 10).padEnd(12)} ${(g.awayTeam.abbreviation + " @ " + g.homeTeam.abbreviation).padEnd(13)} ${String(all).padStart(9)} ${String(alive).padStart(9)} ${String(dnpTrue).padStart(8)} ${String(dnpNull).padStart(8)} ${String(dnpFalse).padStart(8)} ${ma ? ma.generatedAt.toISOString().slice(11, 16) : "null"}`,
    );
  }
  await p.$disconnect();
})();
