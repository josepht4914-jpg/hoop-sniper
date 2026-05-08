// Two more games whose scoreFastPoll missed the final tick:
//   5/7 CLE @ DET → DET 107 CLE 97 (Final per boxscoresummaryv2)
//   5/8 LAL @ OKC → OKC 125 LAL 107 (Final)
// Patch scores, run ELO backfill, invalidate stale MA for upcoming
// games of all four affected teams.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { runEloBackfill } from "../services/analytics/eloEngine";

const FIXES = [
  { externalId: "nbagame_0042500202", awayPts: 97, homePts: 107, label: "CLE @ DET 5/7" },
  { externalId: "nbagame_0042500222", awayPts: 107, homePts: 125, label: "LAL @ OKC 5/8" },
];

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const affectedTeamIds = new Set<string>();
  for (const fix of FIXES) {
    const game = await p.game.findUnique({
      where: { externalId: fix.externalId },
      select: { id: true, homeTeamId: true, awayTeamId: true, homeScore: true, awayScore: true },
    });
    if (!game) {
      console.log(`  ${fix.label}: not in DB, skip`);
      continue;
    }
    if (game.homeScore != null && game.awayScore != null) {
      console.log(`  ${fix.label}: already populated (${game.awayScore}-${game.homeScore})`);
      continue;
    }
    await p.game.update({
      where: { externalId: fix.externalId },
      data: { homeScore: fix.homePts, awayScore: fix.awayPts },
    });
    affectedTeamIds.add(game.homeTeamId);
    affectedTeamIds.add(game.awayTeamId);
    console.log(`  ${fix.label}: patched ${fix.awayPts}-${fix.homePts}`);
  }

  console.log("\n[2] Running runEloBackfill...");
  const result = await runEloBackfill(p);
  console.log(`  ${JSON.stringify(result)}`);

  console.log(`\n[3] Invalidating MatchupAnalysis for upcoming games of affected teams (${affectedTeamIds.size} teams)`);
  let cleared = 0;
  for (const teamId of affectedTeamIds) {
    const upcoming = await p.game.findMany({
      where: {
        OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
        homeScore: null,
        date: { gt: new Date() },
      },
      select: { id: true },
    });
    for (const g of upcoming) {
      const r = await p.matchupAnalysis.deleteMany({ where: { gameId: g.id } });
      cleared += r.count;
    }
  }
  console.log(`  Cleared ${cleared} stale MatchupAnalysis rows`);

  console.log(`\n[4] Final ratings:`);
  const teams = await p.team.findMany({
    where: { abbreviation: { in: ["CLE", "DET", "LAL", "OKC", "MIN", "SAS"] } },
    select: { abbreviation: true, eloRating: { select: { rating: true, lastGameDate: true } } },
  });
  for (const t of teams.sort((a, b) => (b.eloRating?.rating ?? 0) - (a.eloRating?.rating ?? 0))) {
    console.log(`  ${t.abbreviation.padEnd(4)} ${t.eloRating?.rating.toFixed(0)}  lastGame=${t.eloRating?.lastGameDate?.toISOString().slice(0, 10)}`);
  }

  await p.$disconnect();
})();
