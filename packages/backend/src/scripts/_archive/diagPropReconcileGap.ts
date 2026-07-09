// Why are admin player actuals missing for games that ended >24h ago?
// Three layers to check:
//   1) Are the PlayerPropPrediction rows themselves unreconciled?
//   2) Do PlayerGameLog rows exist for those games?
//   3) Is the reconcile cron firing?
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Look at the last 5 days of finished games.
  const finished = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 5 * 86_400_000) },
    },
    orderBy: { date: "desc" },
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  console.log(`Last 5 days of finished games: ${finished.length}`);
  console.log("");
  console.log(`Per-game reconcile state:`);
  console.log(`(props = predicted, logs = ingested actuals, reconciled = stamped)`);
  console.log("");
  for (const g of finished) {
    const props = await p.playerPropPrediction.count({ where: { gameId: g.id } });
    const reconciled = await p.playerPropPrediction.count({
      where: { gameId: g.id, reconciledAt: { not: null } },
    });
    const unreconciled = props - reconciled;
    const logs = await p.playerGameLog.count({ where: { gameId: g.id } });
    const ageH = ((Date.now() - g.date.getTime()) / 3600_000).toFixed(1);
    console.log(
      `  ${g.date.toISOString().slice(0, 16)}  ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation.padEnd(3)}  ` +
      `props=${String(props).padStart(3)}  logs=${String(logs).padStart(2)}  ` +
      `reconciled=${String(reconciled).padStart(3)}  pending=${unreconciled}  age=${ageH}h`,
    );
  }

  console.log(`\n=== Most recent PlayerGameLog row across the system ===`);
  const recent = await p.playerGameLog.findFirst({
    orderBy: { fetchedAt: "desc" },
    select: { fetchedAt: true, gameId: true, playerId: true, points: true, minutes: true },
  });
  if (recent) {
    const ageMin = Math.round((Date.now() - recent.fetchedAt.getTime()) / 60_000);
    console.log(`  fetchedAt: ${recent.fetchedAt.toISOString()} (${ageMin} min ago)`);
    console.log(`  gameId: ${recent.gameId}  playerId: ${recent.playerId}  pts=${recent.points}  min=${recent.minutes}`);
  } else {
    console.log(`  (no logs in DB)`);
  }

  console.log(`\n=== PlayerGameLog ingest cadence (last 7 days) ===`);
  const buckets = new Map<string, number>();
  const last7 = await p.playerGameLog.findMany({
    where: { fetchedAt: { gte: new Date(Date.now() - 7 * 86_400_000) } },
    select: { fetchedAt: true },
    take: 5000,
  });
  for (const l of last7) {
    const d = l.fetchedAt.toISOString().slice(0, 10);
    buckets.set(d, (buckets.get(d) ?? 0) + 1);
  }
  for (const [d, c] of [...buckets.entries()].sort()) {
    console.log(`  ${d}  ${c} logs ingested`);
  }

  console.log(`\n=== Sample unreconciled props for the most recent finished game ===`);
  const lastFinished = finished[0];
  if (lastFinished) {
    const stale = await p.playerPropPrediction.findMany({
      where: { gameId: lastFinished.id, reconciledAt: null },
      select: {
        id: true,
        playerId: true,
        stat: true,
        predictedMid: true,
        bookLine: true,
        actualValue: true,
        dnp: true,
        player: { select: { firstName: true, lastName: true } },
      },
      take: 10,
    });
    console.log(`  ${lastFinished.awayTeam.abbreviation}@${lastFinished.homeTeam.abbreviation}: ${stale.length} unreconciled (showing first 10):`);
    for (const r of stale) {
      const log = await p.playerGameLog.findFirst({
        where: { gameId: lastFinished.id, playerId: r.playerId },
        select: { points: true, rebounds: true, assists: true, threesMade: true, minutes: true },
      });
      console.log(
        `    ${(r.player.firstName + " " + r.player.lastName).padEnd(22)}  ${r.stat.padEnd(10)}  ` +
        `mid=${r.predictedMid}  log=${log ? `pts=${log.points} reb=${log.rebounds} ast=${log.assists} 3s=${log.threesMade} min=${log.minutes}` : "NO LOG"}`,
      );
    }
  }

  await p.$disconnect();
})();
