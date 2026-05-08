import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const ant = await p.player.findFirst({
    where: { firstName: "Anthony", lastName: { contains: "Edwards" } },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!ant) { console.log("Edwards not found"); process.exit(1); }
  console.log(`Player: ${ant.firstName} ${ant.lastName}\n`);

  const since = new Date(Date.now() - 75 * 86_400_000);
  const logs = await p.playerGameLog.findMany({
    where: {
      playerId: ant.id,
      minutes: { gt: 0 },
      game: { date: { gte: since }, homeScore: { not: null } },
    },
    select: {
      points: true, rebounds: true, assists: true, minutes: true,
      game: { select: { date: true, externalId: true, homeTeamId: true, awayTeamId: true } },
    },
    orderBy: { game: { date: "asc" } },
  });
  console.log(`Total games in 75-day window: ${logs.length}`);

  const enriched = logs.map((l) => ({
    ...l,
    isHome: l.game.homeTeamId === ant.teamId,
  }));
  const home = enriched.filter((l) => l.isHome);
  const road = enriched.filter((l) => !l.isHome);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const stdDev = (xs: number[], mean: number) =>
    Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, xs.length - 1));
  const homePts = home.map((l) => l.points);
  const roadPts = road.map((l) => l.points);
  const homeMean = avg(homePts);
  const roadMean = avg(roadPts);
  const homeSD = stdDev(homePts, homeMean);
  const roadSD = stdDev(roadPts, roadMean);
  const seDiff = Math.sqrt((homeSD ** 2) / Math.max(1, home.length) + (roadSD ** 2) / Math.max(1, road.length));
  const tStat = (homeMean - roadMean) / seDiff;
  console.log(`\nHOME (${home.length} games):  mean ${homeMean.toFixed(1)} PPG · SD ${homeSD.toFixed(1)}`);
  console.log(`ROAD (${road.length} games):  mean ${roadMean.toFixed(1)} PPG · SD ${roadSD.toFixed(1)}`);
  console.log(`Diff:  ${(homeMean - roadMean).toFixed(1)} PPG`);
  console.log(`SE of diff: ${seDiff.toFixed(2)}`);
  console.log(`t-stat: ${tStat.toFixed(2)} (>2 ≈ 95% confident, >1.4 directional, <1 noise)`);

  const apr25 = new Date("2026-04-25");
  console.log(`\nGames within 14 days of 4/25 (sub-par perf would suppress baseline):`);
  for (const l of enriched.filter(
    (l) => Math.abs(l.game.date.getTime() - apr25.getTime()) < 14 * 86_400_000,
  )) {
    const flag = l.isHome ? "H" : "A";
    console.log(
      `  ${l.game.date.toISOString().slice(0, 10)} [${flag}] ${String(l.points).padStart(3)}pts ${String(l.rebounds).padStart(2)}reb ${String(l.assists).padStart(2)}ast | ${String(l.minutes).padStart(2)}min`,
    );
  }
  console.log(`\nFull list (most recent 15):`);
  for (const l of enriched.slice(-15)) {
    const flag = l.isHome ? "H" : "A";
    console.log(
      `  ${l.game.date.toISOString().slice(0, 10)} [${flag}] ${String(l.points).padStart(3)}pts | ${String(l.minutes).padStart(2)}min`,
    );
  }
  await p.$disconnect();
})();
