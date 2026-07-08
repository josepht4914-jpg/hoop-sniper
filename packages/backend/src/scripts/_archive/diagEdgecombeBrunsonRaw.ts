// Show every game where Edgecombe was credited as a defender on Brunson,
// with raw NBA boxscorematchupsv3 numbers — points, FG, possessions per
// game. The user wants to verify where the "+4.85 per-100" comes from.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const brunson = await p.player.findFirst({
    where: { lastName: "Brunson", firstName: "Jalen" },
    select: { id: true },
  });
  const edgecombe = await p.player.findFirst({
    where: { lastName: "Edgecombe" },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!brunson || !edgecombe) return;

  // Pull every PlayerDefenderMatchup row where Edgecombe defended Brunson
  const matchups = await p.playerDefenderMatchup.findMany({
    where: {
      shooterId: brunson.id,
      defenderId: edgecombe.id,
    },
    select: {
      gameId: true,
      partialPossessions: true,
      matchupMinutes: true,
      fga: true,
      fgm: true,
      points: true,
      threesAttempted: true,
      threesMade: true,
      assists: true,
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
    orderBy: { game: { date: "asc" } },
  });

  console.log(`Source: NBA boxscorematchupsv3 — every game where Edgecombe was a credited defender on Brunson:`);
  console.log("");
  console.log(
    `${"date".padEnd(12)}  ${"matchup".padEnd(13)}  ${"poss".padStart(6)}  ${"mins".padStart(5)}  ${"fga".padStart(4)}  ${"fgm".padStart(4)}  ${"pts".padStart(4)}  ${"3a".padStart(3)}  ${"3m".padStart(3)}  pts/100`,
  );
  let totPoss = 0, totPts = 0;
  for (const m of matchups) {
    const matchup = `${m.game.awayTeam.abbreviation}@${m.game.homeTeam.abbreviation}`;
    const per100 = m.partialPossessions > 0 ? (m.points / m.partialPossessions) * 100 : 0;
    totPoss += m.partialPossessions;
    totPts += m.points;
    console.log(
      `${m.game.date.toISOString().slice(0, 10).padEnd(12)}  ${matchup.padEnd(13)}  ${m.partialPossessions.toFixed(1).padStart(6)}  ${m.matchupMinutes.toFixed(1).padStart(5)}  ${String(m.fga).padStart(4)}  ${String(m.fgm).padStart(4)}  ${String(m.points).padStart(4)}  ${String(m.threesAttempted).padStart(3)}  ${String(m.threesMade).padStart(3)}  ${per100.toFixed(1).padStart(7)}`,
    );
  }
  const totPer100 = totPoss > 0 ? (totPts / totPoss) * 100 : 0;
  console.log(
    `${"TOTAL".padEnd(12)}  ${"".padEnd(13)}  ${totPoss.toFixed(1).padStart(6)}  ${"".padStart(5)}  ${"".padStart(4)}  ${"".padStart(4)}  ${String(totPts).padStart(4)}  ${"".padStart(3)}  ${"".padStart(3)}  ${totPer100.toFixed(1).padStart(7)}`,
  );

  // Brunson's overall baseline per-100 across all defenders
  const allBrunsonMatchups = await p.playerDefenderMatchup.findMany({
    where: { shooterId: brunson.id },
    select: { partialPossessions: true, points: true },
  });
  const baselinePoss = allBrunsonMatchups.reduce((a, m) => a + m.partialPossessions, 0);
  const baselinePts = allBrunsonMatchups.reduce((a, m) => a + m.points, 0);
  const baselinePer100 = (baselinePts / baselinePoss) * 100;
  console.log(`\nBrunson's overall baseline (all defenders, all games): ${baselinePer100.toFixed(2)} pts per 100 partial possessions`);
  console.log(`Brunson's per-100 vs Edgecombe specifically:           ${totPer100.toFixed(2)}`);
  console.log(`Raw delta vs baseline:                                  ${(totPer100 - baselinePer100).toFixed(2)}`);
  console.log(`(this is what gets Bayesian-shrunk to the 'shrunkPtsDelta' = +4.85 stored in DSE table)`);

  await p.$disconnect();
})();
