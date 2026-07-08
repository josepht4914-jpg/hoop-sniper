// Compare NYK at PHI vs PHI at NYK MAs — same prediction or different?
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const games = await p.game.findMany({
    where: {
      OR: [
        { homeTeam: { abbreviation: "NYK" }, awayTeam: { abbreviation: "PHI" } },
        { homeTeam: { abbreviation: "PHI" }, awayTeam: { abbreviation: "NYK" } },
      ],
      date: { gte: new Date(Date.now() - 6 * 3600 * 1000) },
    },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: { take: 1, orderBy: { generatedAt: "desc" } },
    },
    orderBy: { date: "asc" },
  });
  console.log(`Found ${games.length} NYK-PHI games (recent + upcoming)`);
  for (const g of games) {
    console.log(`\n${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}  ${g.date.toISOString()}`);
    const ma = g.matchupAnalyses[0];
    if (!ma) {
      console.log("  no MA");
      continue;
    }
    console.log(`  MA generated: ${ma.generatedAt.toISOString()} (${Math.round((Date.now() - ma.generatedAt.getTime()) / 60_000)} min ago)`);
    const mp = (ma.modelProjection ?? {}) as {
      impliedMargin?: number;
      impliedTotal?: number;
      homePoints?: number;
      awayPoints?: number;
      homeWinProb?: number;
    };
    console.log(`  impliedMargin: ${mp.impliedMargin?.toFixed(2)} (positive = home favored)`);
    console.log(`  impliedTotal:  ${mp.impliedTotal?.toFixed(2)}`);
    console.log(`  homePoints:    ${mp.homePoints?.toFixed(1)}`);
    console.log(`  awayPoints:    ${mp.awayPoints?.toFixed(1)}`);
    console.log(`  homeWinProb:   ${mp.homeWinProb?.toFixed(3)}`);
    console.log(`  homeMismatchScore: ${ma.homeMismatchScore?.toFixed(3) ?? "—"}`);
    console.log(`  awayMismatchScore: ${ma.awayMismatchScore?.toFixed(3) ?? "—"}`);
  }
  await p.$disconnect();
})();
