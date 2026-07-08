// Fix the stale NYK/PHI tonight projection:
// 1. Run ELO backfill so May 6 (and any other backlog) gets processed.
// 2. Delete the stale MatchupAnalysis for tonight so the next read
//    triggers a fresh re-analyze with current data.
// 3. Verify ELO updated and projection refreshes.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { runEloBackfill } from "../services/analytics/eloEngine";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Snapshot ELO state before
  const nyk = await p.team.findFirst({ where: { abbreviation: "NYK" } });
  const phi = await p.team.findFirst({ where: { abbreviation: "PHI" } });
  if (!nyk || !phi) throw new Error("Missing teams");
  const nykBefore = await p.eloRating.findUnique({ where: { teamId: nyk.id } });
  const phiBefore = await p.eloRating.findUnique({ where: { teamId: phi.id } });
  console.log(`Before — NYK=${nykBefore?.rating.toFixed(0)}  PHI=${phiBefore?.rating.toFixed(0)}`);
  const eloRowsBefore = await p.eloHistory.count();
  const finishedGames = await p.game.count({
    where: { homeScore: { not: null }, awayScore: { not: null } },
  });
  console.log(`EloHistory rows = ${eloRowsBefore}, finished games = ${finishedGames}`);
  console.log(`Backlog (gap) = ${finishedGames - eloRowsBefore / 2}`); // 2 rows per game

  // 1. Run ELO backfill — idempotent, processes only new games
  console.log("\n[1] Running runEloBackfill against prod...");
  const result = await runEloBackfill(p);
  console.log(`  result: ${JSON.stringify(result)}`);

  // 2. Snapshot ELO state after
  const nykAfter = await p.eloRating.findUnique({ where: { teamId: nyk.id } });
  const phiAfter = await p.eloRating.findUnique({ where: { teamId: phi.id } });
  console.log(`\nAfter  — NYK=${nykAfter?.rating.toFixed(0)}  PHI=${phiAfter?.rating.toFixed(0)}`);
  console.log(
    `  NYK Δ = ${((nykAfter?.rating ?? 0) - (nykBefore?.rating ?? 0)).toFixed(2)}, PHI Δ = ${((phiAfter?.rating ?? 0) - (phiBefore?.rating ?? 0)).toFixed(2)}`,
  );

  // 3. Delete the stale MatchupAnalysis for tonight so the next request regenerates
  const tonightGame = await p.game.findUnique({
    where: { externalId: "nbagame_0042500213" },
    select: { id: true },
  });
  if (tonightGame) {
    const before = await p.matchupAnalysis.count({ where: { gameId: tonightGame.id } });
    await p.matchupAnalysis.deleteMany({ where: { gameId: tonightGame.id } });
    console.log(`\n[2] Cleared ${before} stale MatchupAnalysis row(s) for tonight's game.`);
  }

  // 4. Also clear MatchupAnalysis for all other PHI/NYK upcoming series games so
  //    they regenerate with fresh ELO too (game 4, 5, etc. were also generated pre-game-2)
  const otherSeriesGames = await p.game.findMany({
    where: {
      OR: [
        { homeTeamId: nyk.id, awayTeamId: phi.id },
        { homeTeamId: phi.id, awayTeamId: nyk.id },
      ],
      homeScore: null,
      date: { gt: new Date() },
    },
    select: { id: true, date: true, externalId: true },
  });
  let cleared = 0;
  for (const g of otherSeriesGames) {
    const r = await p.matchupAnalysis.deleteMany({ where: { gameId: g.id } });
    cleared += r.count;
  }
  console.log(`[3] Cleared ${cleared} stale MatchupAnalysis rows for ${otherSeriesGames.length} upcoming series games.`);

  // 5. Final summary: confirm ELO now has May 6 game
  const may6Game = await p.game.findUnique({
    where: { externalId: "nbagame_0042500212" },
    select: { id: true },
  });
  if (may6Game) {
    const e = await p.eloHistory.count({ where: { gameId: may6Game.id } });
    console.log(`\n[verify] EloHistory rows for May 6 NYK/PHI game = ${e} (was 0)`);
  }

  // 6. Project what the new matchup margin SHOULD show now
  const diff = (nykAfter?.rating ?? 0) - (phiAfter?.rating ?? 0);
  const phiHomeAdv = -3.5;
  const projMargin = diff / 28 + phiHomeAdv;
  console.log(
    `\n[verify] NEW projected margin tonight (PHI home) = ${projMargin.toFixed(1)} (positive = NYK favored). Was ~14.6 stale.`,
  );

  await p.$disconnect();
})();
