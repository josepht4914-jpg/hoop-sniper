import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const wagner = await p.player.findFirst({
    where: { lastName: "Wagner", firstName: "Franz" },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  const black = await p.player.findFirst({
    where: { lastName: "Black", firstName: "Anthony" },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!wagner || !black) {
    console.log("not found");
    process.exit(1);
  }
  const wagnerInjury = await p.injuryReport.findFirst({
    where: { playerId: wagner.id },
    orderBy: { reportedAt: "desc" },
  });
  console.log(`Franz Wagner status: ${wagnerInjury?.status} | reported: ${wagnerInjury?.reportedAt.toISOString().slice(0, 10)}`);
  console.log(`Note: ${wagnerInjury?.note?.slice(0, 100)}`);
  const stints = await p.playerInjuryStint.findMany({
    where: { playerId: wagner.id },
    orderBy: { startDate: "desc" },
    take: 3,
  });
  console.log(`\nWagner injury stints (last 3):`);
  for (const s of stints) {
    console.log(`  ${s.startDate.toISOString().slice(0, 10)} → ${s.endDate?.toISOString().slice(0, 10) ?? "still out"} (${s.gamesMissed}g)`);
  }
  const woEffects = await p.teammateOutEffect.findMany({
    where: { beneficiaryId: black.id, outTeammateId: wagner.id },
  });
  if (woEffects.length === 0) {
    console.log(`\nNo TeammateOutEffect rows for (Black, Wagner)`);
  } else {
    console.log(`\nTeammateOutEffect (Black, Wagner):`);
    for (const e of woEffects) {
      console.log(`  stat=${e.stat} samples=${e.samples} shrunkDelta=${e.shrunkDelta.toFixed(2)}`);
    }
  }
  const recentLogs = await p.playerGameLog.findMany({
    where: { playerId: black.id, game: { homeScore: { not: null } } },
    orderBy: { game: { date: "desc" } },
    take: 7,
    select: { gameId: true, points: true, minutes: true, game: { select: { date: true } } },
  });
  console.log(`\nBlack's last 7 games (and Wagner's status):`);
  for (const log of recentLogs) {
    const wPlayed = await p.playerGameLog.findFirst({
      where: { playerId: wagner.id, gameId: log.gameId },
      select: { id: true },
    });
    console.log(
      `  ${log.game.date.toISOString().slice(0, 10)}: Black ${log.points}p/${log.minutes}m · Wagner ${wPlayed ? "PLAYED" : "OUT"}`,
    );
  }
  await p.$disconnect();
})();
