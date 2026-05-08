import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const may6 = await p.game.findUnique({
    where: { externalId: "nbagame_0042500212" },
    select: { id: true, homeTeamId: true, homeScore: true, awayScore: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } },
  });
  if (!may6) return;
  console.log(
    `May 6: ${may6.awayTeam.abbreviation} @ ${may6.homeTeam.abbreviation}  ${may6.awayScore}-${may6.homeScore}`,
  );
  const e = await p.eloHistory.findMany({
    where: { gameId: may6.id },
    include: { team: { select: { abbreviation: true } } },
  });
  for (const r of e) {
    console.log(
      `  ${r.team.abbreviation}  Δ=${r.delta.toFixed(2).padStart(7)}  pre=${(r.postRating - r.delta).toFixed(0).padStart(4)}  post=${r.postRating.toFixed(0).padStart(4)}  date=${r.gameDate.toISOString().slice(0, 10)}`,
    );
  }
  await p.$disconnect();
})();
