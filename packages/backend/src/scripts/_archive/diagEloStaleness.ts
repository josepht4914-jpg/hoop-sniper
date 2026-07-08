import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("=== EloRating freshness (top 8 by lastGameDate) ===");
  const ratings = await p.eloRating.findMany({
    include: { team: { select: { abbreviation: true } } },
    orderBy: { lastGameDate: "desc" },
    take: 8,
  });
  for (const r of ratings) {
    console.log(
      `  ${r.team.abbreviation.padEnd(4)} rating=${r.rating.toFixed(0)}  GP=${r.gamesPlayed}  lastGame=${r.lastGameDate?.toISOString().slice(0, 10) ?? "never"}  updatedAt=${r.updatedAt.toISOString().slice(0, 16)}`,
    );
  }

  console.log("\n=== Latest EloHistory rows (across all teams) ===");
  const latest = await p.eloHistory.findMany({
    orderBy: { gameDate: "desc" },
    take: 8,
    include: { team: { select: { abbreviation: true } } },
  });
  for (const h of latest) {
    console.log(
      `  ${h.gameDate.toISOString().slice(0, 10)}  ${h.team.abbreviation.padEnd(4)}  delta=${h.delta.toFixed(2).padStart(7)}  post=${h.postRating.toFixed(0)}`,
    );
  }

  console.log("\n=== Latest finished games (do they have EloHistory?) ===");
  const finished = await p.game.findMany({
    where: { homeScore: { not: null }, awayScore: { not: null } },
    orderBy: { date: "desc" },
    take: 8,
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  for (const g of finished) {
    const inElo = await p.eloHistory.count({ where: { gameId: g.id } });
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation}  ${g.awayScore}-${g.homeScore}  inEloHistory=${inElo}`,
    );
  }

  const totalFinished = await p.game.count({ where: { homeScore: { not: null } } });
  const eloHistoryCount = await p.eloHistory.count();
  console.log(
    `\nTotal finished games: ${totalFinished}  |  EloHistory rows: ${eloHistoryCount} (expected ~${totalFinished * 2})`,
  );
  await p.$disconnect();
})();
