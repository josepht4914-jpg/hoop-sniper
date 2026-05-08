import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const game = await p.game.findFirst({
    where: {
      homeTeam: { abbreviation: "BOS" },
      awayTeam: { abbreviation: "PHI" },
      date: { gte: new Date() },
    },
    include: { homeTeam: true, awayTeam: true },
  });
  if (!game) {
    console.log("No upcoming PHI@BOS game found");
    process.exit(0);
  }
  console.log(`Game: ${game.id} on ${game.date.toISOString()}`);
  const FRESH_DAYS = 3;
  const freshAfter = new Date(game.date.getTime() - FRESH_DAYS * 86_400_000);
  const reports = await p.injuryReport.findMany({
    where: {
      reportedAt: { gte: freshAfter, lte: game.date },
      OR: [
        { player: { teamId: game.homeTeamId } },
        { player: { teamId: game.awayTeamId } },
      ],
    },
    include: { player: { select: { firstName: true, lastName: true, teamId: true, impactValue: true } } },
    orderBy: { reportedAt: "desc" },
  });
  console.log(`\n${reports.length} fresh injury reports in window ${freshAfter.toISOString()} → ${game.date.toISOString()}`);
  for (const r of reports.slice(0, 30)) {
    const team = r.player?.teamId === game.homeTeamId ? "BOS" : r.player?.teamId === game.awayTeamId ? "PHI" : "?";
    console.log(`  [${team}] ${r.player?.firstName} ${r.player?.lastName} (impact=${r.player?.impactValue?.toFixed(0)}) — ${r.status} — reported ${r.reportedAt.toISOString()}`);
  }

  // Also check ALL injury reports (without time filter) for these teams to see how stale they are
  console.log(`\nAll-time most recent injury reports per player on these teams (top 10):`);
  const allRecent = await p.injuryReport.findMany({
    where: {
      OR: [
        { player: { teamId: game.homeTeamId } },
        { player: { teamId: game.awayTeamId } },
      ],
    },
    include: { player: { select: { firstName: true, lastName: true, teamId: true, impactValue: true } } },
    orderBy: { reportedAt: "desc" },
    take: 20,
  });
  for (const r of allRecent) {
    const team = r.player?.teamId === game.homeTeamId ? "BOS" : "PHI";
    console.log(`  [${team}] ${r.player?.firstName} ${r.player?.lastName} (impact=${r.player?.impactValue?.toFixed(0)}) — ${r.status} — reported ${r.reportedAt.toISOString()}`);
  }
  await p.$disconnect();
})();
