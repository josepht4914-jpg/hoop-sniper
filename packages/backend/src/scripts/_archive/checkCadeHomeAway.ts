import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const cade = await p.player.findFirst({
    where: {
      AND: [
        { firstName: { contains: "Cade", mode: "insensitive" } },
        { lastName: { contains: "Cunningham", mode: "insensitive" } },
      ],
    },
    select: { id: true, teamId: true },
  });
  if (!cade) { console.log("not found"); process.exit(1); }

  // Pull last 30 days of game logs for him
  const since = new Date(Date.now() - 30 * 86_400_000);
  const logs = await p.playerGameLog.findMany({
    where: {
      playerId: cade.id,
      game: { homeScore: { not: null }, date: { gte: since } },
    },
    select: {
      points: true,
      assists: true,
      minutes: true,
      game: {
        select: {
          date: true,
          homeTeamId: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
    orderBy: { game: { date: "desc" } },
  });

  // Apply the same injury-aware filter the projection uses
  const seasonStats = await p.playerStats.findFirst({
    where: { playerId: cade.id, scope: "season" },
    select: { minutesPerGame: true },
  });
  const cutoff = Math.max(12, (seasonStats?.minutesPerGame ?? 0) * 0.5);
  const filtered = logs.filter((l) => l.minutes >= cutoff);

  const homeLogs = filtered.filter((l) => l.game.homeTeamId === cade.teamId);
  const awayLogs = filtered.filter((l) => l.game.homeTeamId !== cade.teamId);
  const avg = (arr: typeof filtered, sel: (g: typeof filtered[number]) => number) =>
    arr.length === 0 ? 0 : arr.reduce((s, g) => s + sel(g), 0) / arr.length;

  console.log(`\nCade Cunningham — last 30d, post-injury-filter (cutoff ${cutoff.toFixed(1)} min):`);
  console.log(`  HOME: ${homeLogs.length} games, ${avg(homeLogs, (g) => g.points).toFixed(1)} PPG, ${avg(homeLogs, (g) => g.assists).toFixed(1)} APG`);
  console.log(`  AWAY: ${awayLogs.length} games, ${avg(awayLogs, (g) => g.points).toFixed(1)} PPG, ${avg(awayLogs, (g) => g.assists).toFixed(1)} APG`);

  const ptsBaseline = avg(filtered, (g) => g.points);
  const ptsGap = avg(homeLogs, (g) => g.points) - avg(awayLogs, (g) => g.points);
  const ptsThreshold = Math.max(0.7, ptsBaseline * 0.06);
  const ptsAdj = Math.max(-ptsBaseline * 0.12, Math.min(ptsBaseline * 0.12, ptsGap * 0.3));
  console.log(`\nPoints split gate check:`);
  console.log(`  baseline ≈ ${ptsBaseline.toFixed(1)} PPG`);
  console.log(`  gap (home - away) = ${ptsGap.toFixed(1)} PPG`);
  console.log(`  threshold to fire = ${ptsThreshold.toFixed(2)} PPG`);
  console.log(`  pre-cap adjustment = ${(ptsGap * 0.3).toFixed(2)} → clamped = ${ptsAdj.toFixed(2)}`);
  const wouldFire =
    homeLogs.length >= 4 &&
    awayLogs.length >= 4 &&
    Math.abs(ptsGap) >= ptsThreshold &&
    Math.abs(ptsAdj) >= 0.3;
  console.log(`  WOULD FACTOR FIRE? ${wouldFire ? "YES" : "NO"}`);
  if (!wouldFire) {
    if (homeLogs.length < 4 || awayLogs.length < 4) {
      console.log(`    → blocked: not enough games on one side (need ≥4 each)`);
    } else if (Math.abs(ptsGap) < ptsThreshold) {
      console.log(`    → blocked: gap below threshold (this is the noise filter)`);
    } else if (Math.abs(ptsAdj) < 0.3) {
      console.log(`    → blocked: adjustment after shrinkage too small to display`);
    }
  }

  await p.$disconnect();
})();
