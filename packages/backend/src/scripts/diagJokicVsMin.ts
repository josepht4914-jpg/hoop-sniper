// Empirical: how much DID Jokić actually score in his MIN matchups
// vs his overall baseline? Reality-check against the model's -2.49 PPG.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const jok = await p.player.findFirst({
    where: { lastName: "Jokić", firstName: "Nikola" },
    select: { id: true },
  });
  if (!jok) return;

  // Pull all Jokic game logs
  const allLogs = await p.playerGameLog.findMany({
    where: { playerId: jok.id },
    select: {
      points: true,
      rebounds: true,
      assists: true,
      minutes: true,
      gameId: true,
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
    orderBy: { game: { date: "desc" } },
  });

  console.log(`Total Jokic logs: ${allLogs.length}`);

  // Filter MIN games only
  const minGames = allLogs.filter(
    (g) => g.game.homeTeam.abbreviation === "MIN" || g.game.awayTeam.abbreviation === "MIN",
  );
  const otherGames = allLogs.filter(
    (g) => g.game.homeTeam.abbreviation !== "MIN" && g.game.awayTeam.abbreviation !== "MIN",
  );

  const avgPts = (rows: Array<{ points: number; minutes: number }>) =>
    rows.length > 0 ? rows.reduce((a, r) => a + r.points, 0) / rows.length : 0;
  const avgPpm = (rows: Array<{ points: number; minutes: number }>) => {
    const totMin = rows.reduce((a, r) => a + r.minutes, 0);
    const totPts = rows.reduce((a, r) => a + r.points, 0);
    return totMin > 0 ? (totPts / totMin) * 36 : 0; // per-36-min normalized
  };

  console.log(`\nJokic vs MIN (${minGames.length} games):`);
  for (const g of minGames) {
    console.log(
      `  ${g.game.date.toISOString().slice(0, 10)}  vs ${g.game.homeTeam.abbreviation === "MIN" ? "MIN(home)" : "MIN(away)"}  ${g.points} pts / ${g.minutes.toFixed(1)} min`,
    );
  }
  console.log(`  AVG: ${avgPts(minGames).toFixed(1)} PPG  ·  ${avgPpm(minGames).toFixed(1)} per-36-min`);

  console.log(`\nJokic vs everyone else (${otherGames.length} games):`);
  console.log(`  AVG: ${avgPts(otherGames).toFixed(1)} PPG  ·  ${avgPpm(otherGames).toFixed(1)} per-36-min`);

  console.log(`\n=== Reality check ===`);
  const ppgGap = avgPts(otherGames) - avgPts(minGames);
  const per36Gap = avgPpm(otherGames) - avgPpm(minGames);
  console.log(`  PPG gap (others - MIN):   ${ppgGap >= 0 ? "+" : ""}${ppgGap.toFixed(2)}`);
  console.log(`  Per-36 gap (others - MIN): ${per36Gap >= 0 ? "+" : ""}${per36Gap.toFixed(2)}`);
  console.log(`  Model says Gobert directly suppresses Jokic by -2.49 PPG`);
  console.log(`  If actual gap is ~3 PPG, the missing 0.5 PPG is team-defense`);
  console.log(`  presence (Gobert deters drives even when not directly assigned).`);

  // Same for SGA vs OKC's Caruso (another known elite stopper)
  const sga = await p.player.findFirst({
    where: { firstName: "Shai", lastName: "Gilgeous-Alexander" },
    select: { id: true },
  });
  if (sga) {
    const sgaLogs = await p.playerGameLog.findMany({
      where: { playerId: sga.id },
      select: {
        points: true,
        minutes: true,
        game: {
          select: {
            date: true,
            homeTeam: { select: { abbreviation: true } },
            awayTeam: { select: { abbreviation: true } },
          },
        },
      },
    });
    // Caruso is on OKC, so he's on SGA's team — switch to look at SGA vs MIN
    // (also has tough perimeter defenders) instead.
    const sgaVsMin = sgaLogs.filter(
      (g) => g.game.homeTeam.abbreviation === "MIN" || g.game.awayTeam.abbreviation === "MIN",
    );
    const sgaOther = sgaLogs.filter(
      (g) => g.game.homeTeam.abbreviation !== "MIN" && g.game.awayTeam.abbreviation !== "MIN",
    );
    console.log(`\n=== SGA vs MIN (parallel check) ===`);
    console.log(`  vs MIN: ${avgPts(sgaVsMin).toFixed(1)} PPG (n=${sgaVsMin.length})`);
    console.log(`  vs others: ${avgPts(sgaOther).toFixed(1)} PPG (n=${sgaOther.length})`);
    const sgaGap = avgPts(sgaOther) - avgPts(sgaVsMin);
    console.log(`  Gap: ${sgaGap >= 0 ? "+" : ""}${sgaGap.toFixed(2)} PPG`);
  }

  await p.$disconnect();
})();
