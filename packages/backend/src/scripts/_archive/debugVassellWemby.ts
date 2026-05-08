// Why does the "Teammate returns: Wemby" factor still fire on Vassell
// when Wemby has been back for the past few games? Hypothesis: recent
// game logs are MISSING from PlayerGameLog (game log backfill blocked
// by NBA throttle), so the recent baseline window picks up older
// games where Wemby was actually out.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const vassell = await p.player.findFirst({
    where: { lastName: { contains: "Vassell" } },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  const wemby = await p.player.findFirst({
    where: { lastName: { contains: "Wemb" } },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!vassell || !wemby) {
    console.log("Player not found"); process.exit(1);
  }
  console.log(`Vassell: ${vassell.firstName} ${vassell.lastName} (team=${vassell.teamId})`);
  console.log(`Wemby:   ${wemby.firstName} ${wemby.lastName} (team=${wemby.teamId})\n`);

  // Last 10 SAS games (any player on team), to see roster appearances
  const sasGames = await p.game.findMany({
    where: {
      OR: [{ homeTeamId: vassell.teamId }, { awayTeamId: vassell.teamId }],
      homeScore: { not: null },
    },
    orderBy: { date: "desc" },
    take: 10,
    select: { id: true, date: true, externalId: true },
  });
  console.log(`Last 10 finished SAS games:\n`);

  for (const g of sasGames) {
    const vassellLog = await p.playerGameLog.findFirst({
      where: { playerId: vassell.id, gameId: g.id },
      select: { points: true, minutes: true },
    });
    const wembyLog = await p.playerGameLog.findFirst({
      where: { playerId: wemby.id, gameId: g.id },
      select: { points: true, minutes: true },
    });
    console.log(
      `  ${g.date.toISOString().slice(0, 10)} (${g.externalId}): ` +
        `Vassell ${vassellLog ? `${vassellLog.points}pts ${vassellLog.minutes}min` : "NO LOG"} | ` +
        `Wemby ${wembyLog ? `${wembyLog.points}pts ${wembyLog.minutes}min` : "NO LOG"}`,
    );
  }

  // What does the recent-baseline-context function see for Vassell?
  const recentLogs = await p.playerGameLog.findMany({
    where: { playerId: vassell.id, game: { homeScore: { not: null } } },
    orderBy: { game: { date: "desc" } },
    take: 7,
    select: { gameId: true, game: { select: { date: true } } },
  });
  console.log(`\nVassell's last 7 logged games (what loadRecentBaselineContext sees):`);
  for (const l of recentLogs) {
    console.log(`  ${l.game.date.toISOString().slice(0, 10)} gameId=${l.gameId}`);
  }
  // For each of those games, did Wemby have a log?
  console.log(`\nFor each of those 7 games, did Wemby play (have a PlayerGameLog row)?`);
  let wembyOutCount = 0;
  for (const l of recentLogs) {
    const wembyLog = await p.playerGameLog.findFirst({
      where: { playerId: wemby.id, gameId: l.gameId },
      select: { id: true, points: true, minutes: true },
    });
    const status = wembyLog ? `played (${wembyLog.points}p, ${wembyLog.minutes}m)` : `OUT (no log)`;
    if (!wembyLog) wembyOutCount++;
    console.log(`  ${l.game.date.toISOString().slice(0, 10)}: Wemby ${status}`);
  }
  console.log(
    `\n→ exposureToTeammateOut = ${wembyOutCount}/${recentLogs.length} = ${((wembyOutCount / Math.max(1, recentLogs.length)) * 100).toFixed(0)}%`,
  );
  console.log(`(Factor fires when exposure ≥ 15%)`);
  await p.$disconnect();
})();
