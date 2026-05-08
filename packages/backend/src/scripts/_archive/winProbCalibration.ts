// Win-probability calibration diagnostic.
//
// Checks whether the model's `predictedHomeWinProb` tracks actual
// home_won outcomes — bucketed by predicted probability AND by
// home-favored vs away-favored separately so we can see if there's
// asymmetric bias (e.g. home favorites over-predict, away
// favorites under-predict, etc.).
//
// Output: per-bucket actual hit rate vs predicted midpoint. A
// well-calibrated model has actual ≈ predicted in every bucket.
// Bias appears as systematic offsets (e.g. home-favored 0.6-0.7
// bucket has predicted=0.65 but actual=0.55 → over-predicting
// home wins by 10pp in that range).
//
// Also runs the post-game calibration recompute (`computeCorrections`)
// and prints the new pace/B2B/star-out/rest/def-rating slopes so you
// can see how the most-recent reconciled rows shifted weights.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getCurrentCorrections } from "../services/analytics/calibration";

interface ReconciledRow {
  predictedHomeWinProb: number;
  predictedHomeMargin: number;
  actualHomeWon: boolean;
  reconciledAt: Date;
}

function bucketize(rows: ReconciledRow[], bucketSize = 0.1): Map<
  string,
  { count: number; predSum: number; actualWins: number }
> {
  const buckets = new Map<string, { count: number; predSum: number; actualWins: number }>();
  for (const r of rows) {
    const lo = Math.floor(r.predictedHomeWinProb / bucketSize) * bucketSize;
    const key = lo.toFixed(2);
    const cur = buckets.get(key) ?? { count: 0, predSum: 0, actualWins: 0 };
    cur.count++;
    cur.predSum += r.predictedHomeWinProb;
    if (r.actualHomeWon) cur.actualWins++;
    buckets.set(key, cur);
  }
  return buckets;
}

function printBucketTable(
  label: string,
  buckets: Map<string, { count: number; predSum: number; actualWins: number }>,
): void {
  console.log(`\n${label}:`);
  console.log(
    `  ${"bucket".padEnd(12)} ${"n".padStart(5)} ${"predicted".padStart(11)} ${"actual".padStart(8)} ${"diff".padStart(8)}`,
  );
  const sorted = [...buckets.entries()].sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]));
  for (const [key, v] of sorted) {
    if (v.count < 5) continue; // skip tiny buckets
    const pred = v.predSum / v.count;
    const actual = v.actualWins / v.count;
    const diff = actual - pred;
    const flag = Math.abs(diff) >= 0.08 ? (diff > 0 ? "↑" : "↓") : " ";
    const lo = parseFloat(key);
    const range = `${(lo * 100).toFixed(0)}-${((lo + 0.1) * 100).toFixed(0)}%`;
    console.log(
      `  ${flag} ${range.padEnd(10)} ${String(v.count).padStart(5)} ${(pred * 100).toFixed(1).padStart(10)}% ${(actual * 100).toFixed(1).padStart(7)}% ${(diff * 100).toFixed(1).padStart(7)}%`,
    );
  }
}

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });

  // Look back 60 days of reconciled predictions.
  const since = new Date(Date.now() - 60 * 86_400_000);
  const reconciled = await prisma.matchupPrediction.findMany({
    where: {
      reconciledAt: { not: null, gte: since },
      actualHomeWon: { not: null },
    },
    select: {
      predictedHomeWinProb: true,
      predictedHomeMargin: true,
      actualHomeWon: true,
      reconciledAt: true,
    },
  });

  const rows: ReconciledRow[] = reconciled
    .filter((r) => r.predictedHomeWinProb != null && r.actualHomeWon != null)
    .map((r) => ({
      predictedHomeWinProb: r.predictedHomeWinProb!,
      predictedHomeMargin: r.predictedHomeMargin ?? 0,
      actualHomeWon: r.actualHomeWon!,
      reconciledAt: r.reconciledAt!,
    }));

  console.log(`Reconciled sample: ${rows.length} games (last 60d)`);
  if (rows.length === 0) {
    console.log("Cold start — no reconciled predictions yet.");
    await prisma.$disconnect();
    return;
  }

  // EMPIRICAL HOME-COURT ADVANTAGE — measured from actual outcomes
  // across ALL finished games in the last year (not just reconciled
  // predictions). This is the answer to "how much is home court worth?"
  // independent of what the model predicted.
  const yearAgo = new Date(Date.now() - 365 * 86_400_000);
  const finishedGames = await prisma.game.findMany({
    where: {
      date: { gte: yearAgo },
      homeScore: { not: null },
      awayScore: { not: null },
    },
    select: { homeScore: true, awayScore: true },
  });
  const homeMargins = finishedGames.map((g) => (g.homeScore ?? 0) - (g.awayScore ?? 0));
  const homeWins = finishedGames.filter((g) => (g.homeScore ?? 0) > (g.awayScore ?? 0)).length;
  const avgHomeMargin =
    homeMargins.length > 0
      ? homeMargins.reduce((s, m) => s + m, 0) / homeMargins.length
      : 0;
  const homeWinPct = finishedGames.length > 0 ? homeWins / finishedGames.length : 0;
  console.log(`\n=== Empirical home-court advantage (last 365 days, ${finishedGames.length} games) ===`);
  console.log(`  Average home margin: ${avgHomeMargin >= 0 ? "+" : ""}${avgHomeMargin.toFixed(2)} pts`);
  console.log(`  Home team win rate:  ${(homeWinPct * 100).toFixed(1)}%`);
  console.log(
    `  → Home court is worth ~${avgHomeMargin.toFixed(1)} pts on the spread + ${((homeWinPct - 0.5) * 100).toFixed(1)}pp on win probability vs a neutral-court 50/50.`,
  );
  // For reference: the league-wide multi-decade average is +2.5–3.0 pts
  // and ~58–60% home win rate. Modern era (post-2018) has compressed
  // toward +2 / 56% as travel/load-management/analytics balance things
  // out. Playoff samples skew higher because seeding rewards better
  // teams with home-court advantage.
  const leagueRefMargin = 2.5;
  const leagueRefWin = 0.58;
  console.log(
    `  Multi-decade NBA reference: +${leagueRefMargin.toFixed(1)} pts margin, ${(leagueRefWin * 100).toFixed(0)}% home win rate.`,
  );
  if (Math.abs(avgHomeMargin - leagueRefMargin) > 1.5 || Math.abs(homeWinPct - leagueRefWin) > 0.05) {
    console.log(
      `  ⚠ Your sample diverges from the league reference — most likely playoff-heavy sample (home court matters more) or small sample variance.`,
    );
  }

  // Overall calibration table (all games)
  printBucketTable("OVERALL home-win-prob calibration", bucketize(rows));

  // Home-favored = predicted > 0.5; Away-favored = predicted ≤ 0.5
  const homeFavored = rows.filter((r) => r.predictedHomeWinProb > 0.5);
  const awayFavored = rows.filter((r) => r.predictedHomeWinProb <= 0.5);
  printBucketTable(
    `HOME-FAVORED only (model picked home; ${homeFavored.length} games)`,
    bucketize(homeFavored),
  );
  printBucketTable(
    `AWAY-FAVORED only (model picked away; ${awayFavored.length} games)`,
    bucketize(awayFavored),
  );

  // Aggregate bias check
  const homeFavActual =
    homeFavored.length > 0
      ? homeFavored.filter((r) => r.actualHomeWon).length / homeFavored.length
      : 0;
  const homeFavPred =
    homeFavored.length > 0
      ? homeFavored.reduce((s, r) => s + r.predictedHomeWinProb, 0) / homeFavored.length
      : 0;
  const awayFavActual =
    awayFavored.length > 0
      ? 1 - awayFavored.filter((r) => r.actualHomeWon).length / awayFavored.length
      : 0;
  const awayFavPred =
    awayFavored.length > 0
      ? 1 - awayFavored.reduce((s, r) => s + r.predictedHomeWinProb, 0) / awayFavored.length
      : 0;

  console.log("\nAggregate bias check:");
  console.log(
    `  HOME picks: model says ${(homeFavPred * 100).toFixed(1)}% conf → actual ${(homeFavActual * 100).toFixed(1)}% hit rate (diff ${((homeFavActual - homeFavPred) * 100).toFixed(1)} pp)`,
  );
  console.log(
    `  AWAY picks: model says ${(awayFavPred * 100).toFixed(1)}% conf → actual ${(awayFavActual * 100).toFixed(1)}% hit rate (diff ${((awayFavActual - awayFavPred) * 100).toFixed(1)} pp)`,
  );
  if (Math.abs((homeFavActual - homeFavPred) - (awayFavActual - awayFavPred)) > 0.05) {
    const hd = homeFavActual - homeFavPred;
    const ad = awayFavActual - awayFavPred;
    console.log(
      `  ⚠ Asymmetric bias: HOME picks ${hd > 0 ? "under-confident" : "over-confident"} by ${Math.abs(hd * 100).toFixed(1)}pp; AWAY picks ${ad > 0 ? "under-confident" : "over-confident"} by ${Math.abs(ad * 100).toFixed(1)}pp.`,
    );
  } else {
    console.log("  ✓ Symmetric — home/away calibration in line with each other.");
  }

  // Post-game calibration recompute
  console.log("\n=== Post-game calibration scales ===");
  const corrections = await getCurrentCorrections(prisma);
  console.log(`  pace samples: ${corrections.paceSamples}`);
  console.log(`    pace total slope:    ${corrections.paceTotalSlope.toFixed(3)}`);
  console.log(`    pace margin slope:   ${corrections.paceMarginSlope.toFixed(3)}`);
  console.log(`  star-out samples: ${corrections.starOutSamples}`);
  console.log(`    star-out total:      ${corrections.starOutTotalSlope.toFixed(4)}`);
  console.log(`    star-out margin:     ${corrections.starOutMarginSlope.toFixed(4)}`);
  console.log(`    star-out winprob:    ${corrections.starOutWinProbSlope.toFixed(4)}`);
  console.log(`  rest-diff samples: ${corrections.restDiffSamples}`);
  console.log(`    rest total:          ${corrections.restDiffTotalSlope.toFixed(3)}`);
  console.log(`    rest margin:         ${corrections.restDiffMarginSlope.toFixed(3)}`);
  console.log(`  off-rating samples: ${corrections.offRatingSamples}`);
  console.log(`    off total slope:     ${corrections.offRatingTotalSlope.toFixed(3)}`);
  console.log(`    off margin slope:    ${corrections.offRatingMarginSlope.toFixed(3)}`);
  console.log(`  def-rating samples: ${corrections.defRatingSamples}`);
  console.log(`    def total slope:     ${corrections.defRatingTotalSlope.toFixed(3)}`);
  console.log(`  form-diff samples: ${corrections.formDiffSamples}`);
  console.log(`    form margin slope:   ${corrections.formDiffMarginSlope.toFixed(3)}`);
  console.log(`    form winprob slope:  ${corrections.formDiffWinProbSlope.toFixed(4)}`);
  console.log(`  h2h samples: ${corrections.h2hSamples}`);
  console.log(`    h2h total slope:     ${corrections.h2hTotalSlope.toFixed(3)}`);
  console.log(`  b2b: total ${corrections.b2bTotalEffect.toFixed(2)} | margin ${corrections.b2bMarginEffect.toFixed(2)} | winprob ${corrections.b2bWinProbEffect.toFixed(4)}`);
  console.log(
    `  home-court (NEW): margin adjust ${(corrections.homeMarginAdjust ?? 0).toFixed(2)} pts | winprob adjust ${((corrections.homeWinProbAdjust ?? 0) * 100).toFixed(1)} pp | samples ${corrections.homeCourtSamples ?? 0}`,
  );
  if (corrections.homeMarginAdjust > 0.5) {
    console.log(`    → model under-credits home teams by ${corrections.homeMarginAdjust.toFixed(2)} pts on margin; adjustment now boosts home picks.`);
  } else if (corrections.homeMarginAdjust < -0.5) {
    console.log(`    → model over-credits home teams by ${(-corrections.homeMarginAdjust).toFixed(2)} pts on margin; adjustment now dampens home picks.`);
  }
  console.log(`  version: ${corrections.version}`);

  await prisma.$disconnect();
})();
