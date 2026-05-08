// Simulate what /api/admin/results returns for Rui specifically.
// Helps disambiguate whether the admin tab's "10 pts" is the model
// mid (likely) or a stale actual.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const rui = await p.player.findFirst({
    where: { lastName: "Hachimura" },
    select: { id: true },
  });
  if (!rui) process.exit(1);

  // Find tonight's LAL@HOU game (CT today)
  const since = new Date(Date.now() - 36 * 3600 * 1000);
  const games = await p.game.findMany({
    where: { date: { gte: since }, homeScore: { not: null } },
    orderBy: { date: "desc" },
    take: 5,
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: { take: 1, orderBy: { generatedAt: "desc" } },
      playerGameLogs: {
        where: { playerId: rui.id },
        select: { points: true, rebounds: true, assists: true, threesMade: true, minutes: true },
      },
    },
  });
  for (const g of games) {
    if (g.playerGameLogs.length === 0) continue;
    console.log(`\n=== ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation} ${g.date.toISOString()} (final ${g.awayScore}-${g.homeScore}) ===`);
    const log = g.playerGameLogs[0];
    console.log(`Rui ACTUAL: ${log.points}p / ${log.rebounds}r / ${log.assists}a / ${log.threesMade}3pm / ${log.minutes}min`);
    const ma = g.matchupAnalyses[0];
    if (!ma) {
      console.log("No matchup analysis");
      continue;
    }
    const players = (ma.playerProjections as Array<{ playerId?: string; name?: string; projections?: Array<{ stat?: string; mid?: number; low?: number; high?: number; bookLine?: { value?: number } }> }>) ?? [];
    const ruiProj = players.find((p) => p.playerId === rui.id);
    if (!ruiProj) {
      console.log("Rui not in matchup_analyses player list");
      continue;
    }
    console.log(`Rui MODEL projections (cached at ${ma.generatedAt.toISOString()}):`);
    for (const sp of ruiProj.projections ?? []) {
      console.log(`  ${(sp.stat ?? "?").padEnd(8)} mid=${sp.mid} low=${sp.low} high=${sp.high} bookLine=${sp.bookLine?.value ?? "—"}`);
    }
  }
  await p.$disconnect();
})();
