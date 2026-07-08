// SAS won 133-95 vs MIN on 5/6 (NBA confirms Final) but our DB has
// homeScore=null. Our score-fast-poll missed the final tick. Patch the
// score directly, then run runEloBackfill so the game gets an ELO row,
// then invalidate any cached MatchupAnalysis that ranks SAS.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { runEloBackfill } from "../services/analytics/eloEngine";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Verified live from boxscoresummaryv2:
  //   SAS (home) 133, MIN (away) 95
  const externalId = "nbagame_0042500232";
  const game = await p.game.findUnique({
    where: { externalId },
    select: {
      id: true,
      homeTeamId: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  if (!game) throw new Error("game not found");
  console.log(
    `Before — ${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}  ${game.awayScore}-${game.homeScore}`,
  );

  if (game.homeScore == null || game.awayScore == null) {
    await p.game.update({
      where: { externalId },
      data: { homeScore: 133, awayScore: 95 },
    });
    console.log("[1] Patched final score: SAS 133, MIN 95");
  } else {
    console.log("[1] Score already populated, skipping patch.");
  }

  // ELO backfill (idempotent — only processes games not yet in EloHistory)
  console.log("\n[2] Running runEloBackfill...");
  const result = await runEloBackfill(p);
  console.log(`  ${JSON.stringify(result)}`);

  // Verify SAS now has an EloHistory row tied to this game
  const sasElo = await p.eloHistory.findFirst({
    where: { gameId: game.id, teamId: game.homeTeamId },
    select: { delta: true, postRating: true, preRating: true, gameDate: true },
  });
  console.log(
    `\n[3] SAS ELO for 5/6 game: pre=${sasElo?.preRating.toFixed(0)} → post=${sasElo?.postRating.toFixed(0)} (Δ=${sasElo?.delta.toFixed(2)})`,
  );

  // Invalidate any MatchupAnalysis that uses SAS so projections refresh
  // (any unfinished SAS games on the schedule)
  const sasUpcoming = await p.game.findMany({
    where: {
      OR: [{ homeTeamId: game.homeTeamId }, { awayTeamId: game.homeTeamId }],
      homeScore: null,
      date: { gt: new Date() },
    },
    select: { id: true, externalId: true },
  });
  let cleared = 0;
  for (const g of sasUpcoming) {
    const r = await p.matchupAnalysis.deleteMany({ where: { gameId: g.id } });
    cleared += r.count;
  }
  console.log(`\n[4] Cleared ${cleared} stale MatchupAnalysis rows for ${sasUpcoming.length} upcoming SAS games`);

  await p.$disconnect();
})();
