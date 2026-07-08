// Force-regenerate the NYK at PHI MatchupAnalysis using the deployed
// analyzer, then dump every factor + note + decomposition signal so
// we can attribute each point of margin to a specific component.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const game = await p.game.findFirst({
    where: { externalId: "nbagame_0042500213" },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  if (!game) {
    console.log("game not found");
    return;
  }
  console.log(`Regenerating MA for ${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation} (${game.id})`);
  console.log(`(this runs the full analyzeMatchup pipeline; takes 10-30s)\n`);

  const t0 = Date.now();
  const result = await analyzeMatchup(p, game.id);
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  if (!result) {
    console.log("analyzeMatchup returned null");
    return;
  }

  const mp = result.modelProjection ?? {};
  console.log("=== Final modelProjection ===");
  console.log(`  impliedMargin:   ${mp.impliedMargin?.toFixed(2)} (negative = home/${game.homeTeam.abbreviation} loses)`);
  console.log(`  impliedTotal:    ${mp.impliedTotal?.toFixed(2)}`);
  // (homePoints / awayPoints not on ModelProjectionSummary; impliedTotal/impliedMargin are the canonical fields)
  console.log(`  homeWinProb:     ${mp.homeWinProb?.toFixed(3)}`);

  // The analyzer pushes notes as it goes — these are the per-step adjustments
  console.log("\n=== Notes (chronological adjustment trail) ===");
  const notes = (mp as { notes?: string[] }).notes ?? [];
  for (let i = 0; i < notes.length; i++) {
    console.log(`  [${i + 1}] ${notes[i]}`);
  }

  // Game-level factors include series adjustments, schedule context,
  // h2h MC, star defender margin, etc.
  console.log("\n=== Game-level factors (margin/total adjustments) ===");
  type GameFactor = { label?: string; delta?: number; detail?: string; marketSide?: string };
  const gf = (mp as { gameFactors?: GameFactor[] }).gameFactors ?? [];
  if (gf.length === 0) {
    console.log("  (none stored separately)");
  } else {
    for (const f of gf) {
      const labelPart = (f.label ?? "?").padEnd(40);
      const deltaPart = (f.delta ?? 0).toFixed(2).padStart(7);
      const sidePart = f.marketSide ? `[${f.marketSide}]` : "";
      console.log(`  ${labelPart} ${deltaPart} ${sidePart}`);
      if (f.detail) console.log(`       ${f.detail}`);
    }
  }

  // Sum of all gameFactor deltas should explain the margin movement
  // beyond the base eloMargin + formAdj + netRatingAdj
  const totalGameFactorDelta = gf.reduce((a, f) => a + (f.delta ?? 0), 0);
  console.log(`\n  Sum of gameFactor deltas: ${totalGameFactorDelta.toFixed(2)} PPG`);

  // Also dump the seriesContext if present
  console.log("\n=== Series context (if playoff) ===");
  const sc = (mp as { seriesContext?: { homeWinsBefore?: number; awayWinsBefore?: number; gameNumber?: number; recentMomentum?: number } }).seriesContext;
  if (sc) {
    console.log(`  Series state: ${sc.homeWinsBefore}-${sc.awayWinsBefore}, Game ${sc.gameNumber}`);
    console.log(`  Recent momentum: ${sc.recentMomentum?.toFixed(2)}`);
  } else {
    console.log("  (not stored on modelProjection)");
  }

  await p.$disconnect();
})();
