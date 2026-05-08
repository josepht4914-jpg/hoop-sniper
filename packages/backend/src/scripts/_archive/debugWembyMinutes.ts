// What does the model actually see for Wemby's last-7 minutes /
// points? The "Cooling off -17 PPG" + "Limited minutes" combination
// the user reported suggests the model's view of his recent games
// doesn't match reality (he's been playing 34-35 min). Diagnose.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const wemby = await p.player.findFirst({
    where: { lastName: { contains: "Wemb" } },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!wemby) { console.log("Wemby not found"); process.exit(1); }
  console.log(`Wemby: ${wemby.firstName} ${wemby.lastName}`);

  const wembyStats = await p.playerStats.findFirst({
    where: { playerId: wemby.id, scope: "season" },
    select: {
      pointsPerGame: true,
      minutesPerGame: true,
      gamesPlayed: true,
    },
  });
  console.log(`PlayerStats season scope: ${wembyStats?.pointsPerGame} PPG / ${wembyStats?.minutesPerGame} MPG over ${wembyStats?.gamesPlayed} games\n`);

  const logs = await p.playerGameLog.findMany({
    where: {
      playerId: wemby.id,
      game: { homeScore: { not: null } },
    },
    orderBy: { game: { date: "desc" } },
    take: 10,
    select: {
      points: true,
      minutes: true,
      game: { select: { date: true, externalId: true } },
    },
  });

  console.log(`Wemby's last 10 logged games:`);
  for (const l of logs) {
    console.log(
      `  ${l.game.date.toISOString().slice(0, 10)} (${l.game.externalId}): ${String(l.points).padStart(3)}pts ${String(l.minutes).padStart(3)}min`,
    );
  }

  // Compute what the projection's "last-7" / "last-3" sees, simulating
  // the gameBaselineWeight + weightedMedianOf logic.
  const referenceMpg = wembyStats?.minutesPerGame && wembyStats.minutesPerGame > 0 ? wembyStats.minutesPerGame : 34;
  console.log(`\nReference MPG (typical): ${referenceMpg}`);
  console.log(`Per-game weights (gameBaselineWeight applied):`);
  const gameWeight = (m: number): number => {
    if (referenceMpg <= 0) return 1;
    const ratio = m / referenceMpg;
    const excludeFloor = Math.max(8, referenceMpg * 0.30);
    if (m < excludeFloor) return 0;
    if (ratio < 0.65) {
      const lower = Math.max(0.30, excludeFloor / referenceMpg);
      const t = (ratio - lower) / Math.max(0.01, 0.65 - lower);
      return 0.25 + Math.max(0, Math.min(1, t)) * 0.40;
    }
    if (ratio < 0.90) {
      const t = (ratio - 0.65) / 0.25;
      return 0.65 + t * 0.30;
    }
    return 1.0;
  };
  for (const l of logs.slice(0, 7)) {
    console.log(
      `  ${l.game.date.toISOString().slice(0, 10)}: pts=${l.points} min=${l.minutes} weight=${gameWeight(l.minutes).toFixed(2)}`,
    );
  }

  // Compute last-3 / last-7 weighted medians for points
  const wmedian = (arr: { value: number; weight: number }[]): number => {
    const filtered = arr.filter((x) => x.weight > 0);
    if (filtered.length === 0) return 0;
    filtered.sort((a, b) => a.value - b.value);
    const total = filtered.reduce((s, x) => s + x.weight, 0);
    let cum = 0;
    for (const it of filtered) {
      cum += it.weight;
      if (cum >= total / 2) return it.value;
    }
    return filtered[filtered.length - 1].value;
  };
  const last3 = logs.slice(0, 3).map((l) => ({ value: l.points, weight: gameWeight(l.minutes) }));
  const last7 = logs.slice(0, 7).map((l) => ({ value: l.points, weight: gameWeight(l.minutes) }));
  const med3 = wmedian(last3);
  const med7 = wmedian(last7);
  console.log(`\nWeighted-median PPG:`);
  console.log(`  last-3: ${med3.toFixed(1)}`);
  console.log(`  last-7: ${med7.toFixed(1)}`);
  console.log(`  cooling-off accel: ${(med3 - med7).toFixed(1)}`);

  // What is "minutesLast7"? Look at how it's computed in matchupAnalyzer
  const minutesLast7Avg =
    logs.slice(0, 7).reduce((s, l) => s + l.minutes, 0) / Math.min(7, logs.length);
  console.log(`\nminutesLast7 (mean of last 7): ${minutesLast7Avg.toFixed(1)}`);
  console.log(`"Limited minutes" fires when minutesLast7 < 28. Status: ${minutesLast7Avg < 28 ? "FIRES" : "skipped"}`);

  await p.$disconnect();
})();
