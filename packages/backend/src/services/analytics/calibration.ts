// Self-calibration — turns past prediction errors into bias corrections that
// future predictions apply automatically.
//
// Workflow per game:
//   1) analyzeMatchup() runs and produces raw projection numbers (total, home
//      margin, home win-prob).
//   2) Before returning, we snapshot those raw values into MatchupPrediction
//      with the *current* correction profile applied — both raw and corrected
//      values are saved so we can audit.
//   3) After the game finishes (cron), reconcilePredictions() pairs each
//      prediction with the actual final score and stamps actualTotal,
//      actualHomeMargin, etc.
//   4) On the next analyze run, getCurrentCorrections() recomputes the
//      bias offsets from all RECONCILED predictions (i.e. games that have
//      already played out).
//
// Only pre-tip snapshots with a known capture policy can be graded.
// Previous versions allowed updates through the end of the game and
// did not timestamp refreshes. Keep them for audit, outside this sample.

import type { PrismaClient } from "@prisma/client";

const SNAPSHOT_VERSION = "v7-pregame:";

export interface Corrections {
  // Global offset — average residual across all reconciled games.
  // Falls back to this when context-specific buckets don't have
  // enough data, and as the baseline that bucket-specific offsets
  // are shrunk toward.
  totalOffset: number; // points: subtract this from raw total
  marginScale: number; // multiply raw margin by this (recalibrate confidence)
  winProbBlend: number; // 0–1 weight toward 50/50; 0 = trust model, 1 = pure coin flip
  basedOnGames: number;
  // Diagnostics so we can show "model has been off by X over Y games"
  mae: { total: number; margin: number; winProbBrier: number };
  // Context-aware total-offset model. The single global scalar is too
  // blunt — fast-paced games and back-to-back games miss differently
  // than slow-paced rested games. We fit a small additive residual
  // model on top of the global offset:
  //
  //   totalCorrection(ctx) = totalOffset
  //                        + paceTotalSlope * ctx.paceVsLeague
  //                        + (b2bTotalEffect if either team B2B)
  //
  // Each coefficient is fit by OLS over reconciled rows that have
  // the corresponding context field stored, then Bayesian-shrunk
  // toward 0 (no contextual adjustment) so cold-start samples
  // don't slap unstable slopes onto today's projection. A single
  // pace point of difference moves the correction by ~paceTotalSlope
  // points; a B2B game moves it by b2bTotalEffect.
  paceTotalSlope: number; // points per unit pace-vs-league
  b2bTotalEffect: number; // points added when at least one team is on a B2B
  // Context-aware MARGIN correction. Symmetric to the total residual
  // model: fits paceMarginSlope (margin shifts with pace) and
  // b2bMarginEffect (B2Bs hurt one team's margin asymmetrically) on
  // top of the global marginScale. Without this, the calibrator was
  // applying the same multiplier in every game regardless of context
  // — which is exactly the rigidity the user noticed: "everything
  // changes at the same rate."
  paceMarginSlope: number; // margin-points per unit pace-vs-league
  b2bMarginEffect: number; // additive margin shift when at least one team is B2B
  // Context-aware WIN-PROB calibration. The blend toward 50/50 used
  // to be a single scalar; now we modulate it by pace and B2B too.
  // High-pace games are higher-variance and arguably deserve more
  // shrinkage toward 50%; B2B games introduce extra variance from
  // rotation fatigue. Coefficients are tiny — typical contribution
  // ±0.05 to the blend.
  paceWinProbSlope: number; // change in winProbBlend per pace point
  b2bWinProbEffect: number; // change in winProbBlend when B2B
  // Extended context coefficients — each is fit independently per
  // output via the same OLS-with-Bayesian-shrinkage pattern as pace
  // and B2B. Slopes are tiny in magnitude because the underlying
  // feature scale is large (offensive rating spans ~105–120; star-out
  // impact spans 0–80 ELO points), so a 0.05 slope on offRating
  // already shifts total by 0.5 points across the typical range.
  offRatingTotalSlope: number;
  offRatingMarginSlope: number;
  offRatingWinProbSlope: number;
  starOutTotalSlope: number;
  starOutMarginSlope: number;
  starOutWinProbSlope: number;
  restDiffTotalSlope: number;
  restDiffMarginSlope: number;
  restDiffWinProbSlope: number;
  defRatingTotalSlope: number;
  defRatingMarginSlope: number;
  defRatingWinProbSlope: number;
  h2hTotalSlope: number;
  h2hMarginSlope: number;
  h2hWinProbSlope: number;
  formDiffTotalSlope: number;
  formDiffMarginSlope: number;
  formDiffWinProbSlope: number;
  // Home-court calibration. Computed from reconciled MatchupPrediction
  // rows by comparing actual home-team performance vs the model's
  // pre-correction prediction. Two complementary terms:
  //   - homeMarginAdjust: additive shift on home margin. If the model
  //     systematically under-credits home (predicts +2 but actual is
  //     +4), this lands at +2.
  //   - homeWinProbAdjust: additive shift on home win prob (clipped
  //     to [-0.1, +0.1] so a single-direction calibration can't lock
  //     in 100% home picks). If model says home 55% but actual is 60%
  //     for that range, this lands at +0.05.
  // Both are Bayesian-shrunk and gated on directional agreement —
  // see fitHomeCourt() for the formula. Cold start = 0/0.
  homeMarginAdjust: number;
  homeWinProbAdjust: number;
  homeCourtSamples: number;
  paceSamples: number; // reconciled rows with pace context (diagnostics)
  b2bShare?: number; // fraction among games with known status
  b2bSamples: number; // reconciled rows with at least one team B2B (diagnostics)
  offRatingSamples: number;
  starOutSamples: number;
  restDiffSamples: number;
  defRatingSamples: number;
  h2hSamples: number;
  formDiffSamples: number;
  // Tag persisted on each prediction so we can audit which correction profile
  // was active.
  version: string;
  // Slopes were fit around these training means. Older snapshots used zero.
  contextMeans?: Partial<Record<keyof PredictionContext, number>>;
}

export const NEUTRAL_CORRECTIONS: Corrections = {
  totalOffset: 0,
  marginScale: 1,
  winProbBlend: 0,
  basedOnGames: 0,
  mae: { total: 0, margin: 0, winProbBrier: 0 },
  paceTotalSlope: 0,
  b2bTotalEffect: 0,
  paceMarginSlope: 0,
  b2bMarginEffect: 0,
  paceWinProbSlope: 0,
  b2bWinProbEffect: 0,
  offRatingTotalSlope: 0,
  offRatingMarginSlope: 0,
  offRatingWinProbSlope: 0,
  starOutTotalSlope: 0,
  starOutMarginSlope: 0,
  starOutWinProbSlope: 0,
  restDiffTotalSlope: 0,
  restDiffMarginSlope: 0,
  restDiffWinProbSlope: 0,
  defRatingTotalSlope: 0,
  defRatingMarginSlope: 0,
  defRatingWinProbSlope: 0,
  h2hTotalSlope: 0,
  h2hMarginSlope: 0,
  h2hWinProbSlope: 0,
  formDiffTotalSlope: 0,
  formDiffMarginSlope: 0,
  formDiffWinProbSlope: 0,
  homeMarginAdjust: 0,
  homeWinProbAdjust: 0,
  homeCourtSamples: 0,
  paceSamples: 0,
  b2bSamples: 0,
  offRatingSamples: 0,
  starOutSamples: 0,
  restDiffSamples: 0,
  defRatingSamples: 0,
  h2hSamples: 0,
  formDiffSamples: 0,
  version: `${SNAPSHOT_VERSION}cold-start`,
};

// Minimum reconciled games before we trust the corrections. Below this we
// fall back to neutral (no correction) — small samples are noisy and a single
// blowout would skew the model in a bad direction.
const MIN_RECONCILED_FOR_CORRECTION = 10;
// Cap total offset so a few wild games can't slam the model way off.
// MAX_TOTAL_OFFSET = 4 (May 2026, lowered from 8). At N=25 reconciled
// games the standard error of the mean residual is ~2.4 pts. Anything
// outside ±2·SE = ±4.8 pts is statistically indistinguishable from
// noise. Capping at 4 forces the system to stay inside the noise band
// until data accumulates. As N grows past 50 the cap stops binding
// naturally because real bias becomes detectable.
const MAX_TOTAL_OFFSET = 4;
// Cap margin scale within reasonable bounds.
const MIN_MARGIN_SCALE = 0.5;
const MAX_MARGIN_SCALE = 1.5;
// Caps on contextual coefficients. Pace effect: ±2 pts per pace
// point — a +5 pace differential vs league moves correction by at
// most ±10 pts before the global offset, which is plenty. B2B
// effect: ±3 pts — historically real but small.
const MAX_PACE_SLOPE = 2;
const MAX_B2B_EFFECT = 3;
// Margin context coefficients are smaller — margin variability
// across NBA games is roughly half the variability of total points
// (one team's pace correlates with the other's), so we cap tighter.
const MAX_PACE_MARGIN_SLOPE = 1;
const MAX_B2B_MARGIN_EFFECT = 2;
// Win-prob context coefficients shift the blend toward 50/50 by at
// most these amounts. Tiny because the blend itself caps at 0.1.
const MAX_PACE_WINPROB_SLOPE = 0.02;
const MAX_B2B_WINPROB_EFFECT = 0.05;
// Extended context features — caps reflect the underlying feature
// scale. Off-rating spans 105–120 (range ~15), so a 0.5 slope
// translates to at most ±7.5 pts on total. Star-out impact ranges
// 0–80 ELO points; a 0.1 slope is up to ±8 pts. Rest-diff is small
// (-3 to +3 days typically).
const MAX_OFF_RATING_TOTAL_SLOPE = 0.5;
const MAX_OFF_RATING_MARGIN_SLOPE = 0.3;
const MAX_OFF_RATING_WINPROB_SLOPE = 0.005;
const MAX_STAR_OUT_TOTAL_SLOPE = 0.1;
const MAX_STAR_OUT_MARGIN_SLOPE = 0.08;
const MAX_STAR_OUT_WINPROB_SLOPE = 0.003;
const MAX_REST_DIFF_TOTAL_SLOPE = 1.5;
const MAX_REST_DIFF_MARGIN_SLOPE = 1.0;
const MAX_REST_DIFF_WINPROB_SLOPE = 0.02;
// Defensive rating same scale as offensive rating (the underlying
// feature distribution is symmetric — both centered around 113).
const MAX_DEF_RATING_TOTAL_SLOPE = 0.5;
const MAX_DEF_RATING_MARGIN_SLOPE = 0.3;
const MAX_DEF_RATING_WINPROB_SLOPE = 0.005;
// H2H delta is in raw points (centered on 226). Cap reflects that
// short H2H samples (1-3 meetings) carry high variance.
const MAX_H2H_TOTAL_SLOPE = 0.4;
const MAX_H2H_MARGIN_SLOPE = 0.25;
const MAX_H2H_WINPROB_SLOPE = 0.005;
// Form differential is in [-1, +1] (winning percentage delta). Slope
// caps are correspondingly larger because the feature scale is small.
const MAX_FORM_DIFF_TOTAL_SLOPE = 8;
const MAX_FORM_DIFF_MARGIN_SLOPE = 6;
const MAX_FORM_DIFF_WINPROB_SLOPE = 0.10;

// Generic OLS slope fit with Bayesian shrinkage. Used by every
// (output, feature) pair so each new context feature is one helper
// call instead of 60 lines of copy-pasted math.
function fitSlope(opts: {
  rows: Array<{ x: number | null; residual: number }>;
  mean: number;
  cap: number;
  shrinkK?: number;
  minSamples?: number;
  responseScale?: number; // dampening factor (e.g. winProb features)
}): { slope: number; samples: number } {
  const shrinkK = opts.shrinkK ?? CTX_SHRINK_K;
  const minSamples = opts.minSamples ?? MIN_CTX_SAMPLES;
  const responseScale = opts.responseScale ?? 1;
  let sxx = 0;
  let sxy = 0;
  let count = 0;
  for (const r of opts.rows) {
    if (r.x == null || !Number.isFinite(r.x)) continue;
    const xc = r.x - opts.mean;
    sxx += xc * xc;
    sxy += xc * r.residual;
    count++;
  }
  if (count < minSamples || sxx === 0) {
    return { slope: 0, samples: count };
  }
  const rawSlope = sxy / sxx;
  const shrink = count / (count + shrinkK);
  let slope = rawSlope * shrink * responseScale;
  slope = Math.max(-opts.cap, Math.min(opts.cap, slope));
  return { slope, samples: count };
}
// Bayesian shrinkage constant for contextual coefficients. Same
// principle as the per-factor calibration: shrink toward zero
// (no contextual effect) until we have enough samples to trust
// the slope estimate. At N = 30 fires the slope is trusted ~50%.
const CTX_SHRINK_K = 30;
// MIN_CTX_SAMPLES = 30. Tried lowering to 15 (May 2026 follow-up
// based on user request for non-flat calibration) and immediately
// saw 5 of the 16 slopes peg at their amplitude caps simultaneously
// at n=25 — the exact noise-fitting signature the original raise
// from 10→30 was preventing. Bayesian shrinkage at 0.45 (n=25) is
// not aggressive enough to pull raw OLS coefficients back inside
// the caps when there are 8+ correlated features competing for the
// same residual variance.
//
// Real fix is data accumulation, not threshold relaxation. Once
// we have ~30+ reconciled games per feature (≈1 week of NBA at
// current pace), context slopes unlock automatically and the
// values are trustworthy.
//
// In the meantime, the calibration system runs on the global
// `marginScale` (Bayesian-shrunk to 1.0 with 25 samples = effectively
// off) and `totalOffset` (the only flat correction currently active).
// That's a known compromise; flagged for the user.
const MIN_CTX_SAMPLES = 30;

// A true status on either side settles this indicator. Both sides must
// be explicitly false to classify the game as a rested matchup.
function backToBack(home?: boolean | null, away?: boolean | null): boolean | null {
  return home === true || away === true ? true : home === false && away === false ? false : null;
}

export function backToBackContrast(c: Corrections, context: PredictionContext): number {
  const indicator = backToBack(context.homeBackToBack, context.awayBackToBack);
  return indicator == null ? 0 : Number(indicator) - (c.b2bShare ?? 0);
}

// The same observations must qualify for the rolling report and model fit.
// A non-finite measurement would poison every average and residual.
function usableResult(r: {
  actualTotal: number | null; actualHomeMargin: number | null; actualHomeWon: boolean | null;
  predictedTotal: number; predictedHomeMargin: number; predictedHomeWinProb: number;
}): boolean {
  return Number.isFinite(r.actualTotal) && Number.isFinite(r.actualHomeMargin) &&
    typeof r.actualHomeWon === "boolean" && Number.isFinite(r.predictedTotal) &&
    Number.isFinite(r.predictedHomeMargin) && Number.isFinite(r.predictedHomeWinProb) &&
    r.predictedHomeWinProb >= 0 && r.predictedHomeWinProb <= 1;
}

export async function getCurrentCorrections(
  prisma: PrismaClient,
  asOf: Date = new Date(),
): Promise<Corrections> {
  const cutoff = new Date(Math.min(Date.now(), asOf.getTime()));
  const reconciled = await prisma.matchupPrediction.findMany({
    where: {
      correctionVersion: { startsWith: SNAPSHOT_VERSION },
      reconciledAt: { lt: cutoff },
    },
    select: {
      predictedTotal: true,
      predictedHomeMargin: true,
      predictedHomeWinProb: true,
      actualTotal: true,
      actualHomeMargin: true,
      actualHomeWon: true,
      ctxPaceVsLeague: true,
      ctxHomeBackToBack: true,
      ctxAwayBackToBack: true,
      ctxOffRatingAvg: true,
      ctxStarOutImpact: true,
      ctxRestDiff: true,
      ctxDefRatingAvg: true,
      ctxH2HTotalDelta: true,
      ctxFormDiff: true,
    },
    // Recent games matter more than ancient ones — cap at the last 100.
    orderBy: { reconciledAt: "desc" },
    take: 100,
  });

  const valid = reconciled.filter(usableResult);
  if (valid.length < MIN_RECONCILED_FOR_CORRECTION) {
    return { ...NEUTRAL_CORRECTIONS, basedOnGames: valid.length };
  }

  // Total offset = mean(predicted - actual). If predictions average +3 over
  // actual, we should subtract 3 from new predictions.
  let totalErrSum = 0;
  let totalAbsErrSum = 0;
  for (const r of valid) {
    const e = r.predictedTotal - (r.actualTotal ?? 0);
    totalErrSum += e;
    totalAbsErrSum += Math.abs(e);
  }
  const rawTotalOffset = totalErrSum / valid.length;
  const totalOffset = Math.max(-MAX_TOTAL_OFFSET, Math.min(MAX_TOTAL_OFFSET, rawTotalOffset));
  const totalMae = totalAbsErrSum / valid.length;

  // Margin scale: empirical regression slope of actual ~ α + β·predicted.
  //
  // History (May 2026, rewrite): the prior implementation was
  //   rawMarginScale = mean(|actual|) / mean(|predicted|)
  // which measures DISPERSION-MATCHING, not calibration. It conflates
  // irreducible per-game noise (~14 PPG SD on NBA margins) with
  // systematic bias and inflates whenever predictions are conservative
  // even if the slope is correct. A 1,293-game backtest showed this
  // formula returned 2.11 (capped to 1.50) when the true OLS slope
  // was 0.98 — the model was already perfectly calibrated and the
  // multiplier was actively hurting MAE (11.41 → 11.87).
  //
  // Fix per Gneiting & Katzfuss "Probabilistic Forecasting" (2014) +
  // FiveThirtyEight RAPTOR methodology + research agent review:
  //   1. Fit OLS with intercept: actual = α + β·pred + ε
  //   2. James-Stein shrink β toward 1.0 with k=100: β* = 1 + (n/(n+k))·(β̂-1)
  //   3. Gate: if |β−1| < 2·SE(β), apply identity (calibration unnecessary)
  //   4. The intercept α becomes the home-margin-adjust offset
  //      (any systematic bias in the home/away direction).
  // Incremental means keep identical decimal values exactly centered.
  // Repeated sums can leave tiny nonzero residuals even for a constant
  // feature, creating a spurious slope that can reach the clipping limit.
  let meanPred = 0;
  let meanAct = 0;
  let nPairs = 0;
  let marginAbsErr = 0;
  for (const r of valid) {
    const pred = r.predictedHomeMargin;
    const act = r.actualHomeMargin ?? 0;
    nPairs++;
    meanPred += (pred - meanPred) / nPairs;
    meanAct += (act - meanAct) / nPairs;
    marginAbsErr += Math.abs(pred - act);
  }
  // OLS slope and intercept (with intercept):
  //   β = Σ(pred − μP)(act − μA) / Σ(pred − μP)²
  //   α = μA − β·μP
  let xVar = 0;
  let xyCov = 0;
  for (const r of valid) {
    const dx = r.predictedHomeMargin - meanPred;
    xVar += dx * dx;
    xyCov += dx * ((r.actualHomeMargin ?? 0) - meanAct);
  }
  const rawMarginScale = xVar > 0 ? xyCov / xVar : 1;
  const interceptAdj = meanAct - rawMarginScale * meanPred;
  // Standard error of slope: SE(β) = sqrt(MSE / Σ(pred − μP)²)
  // where MSE = mean squared residual after fitting α + β·pred.
  let ssRes = 0;
  for (const r of valid) {
    const pred = r.predictedHomeMargin;
    const act = r.actualHomeMargin ?? 0;
    const fit = interceptAdj + rawMarginScale * pred;
    ssRes += (act - fit) ** 2;
  }
  const mse = ssRes / Math.max(1, nPairs - 2);
  const seBeta = xVar > 0 ? Math.sqrt(mse / xVar) : Infinity;
  // James-Stein style shrinkage toward 1.0 with k=100 games. Prevents
  // small-sample noise from yanking the multiplier far from identity
  // before evidence is strong. With nPairs=1000+, shrinkWeight ≈ 0.91
  // (mostly the data); at nPairs=20, shrinkWeight = 0.17 (mostly prior).
  const SHRINK_K = 100;
  const shrinkWeight = nPairs / (nPairs + SHRINK_K);
  const shrunkSlope = 1 + shrinkWeight * (rawMarginScale - 1);
  // Gate: if slope is within 2·SE of identity, the model is already
  // well-calibrated and ANY scaling adds variance without removing
  // bias. Apply identity (slope = 1) in that case.
  const significantlyDifferent = Math.abs(shrunkSlope - 1) > 2 * seBeta;
  const gatedSlope = significantlyDifferent ? shrunkSlope : 1;
  const marginScale = Math.max(MIN_MARGIN_SCALE, Math.min(MAX_MARGIN_SCALE, gatedSlope));
  const marginMae = marginAbsErr / valid.length;

  // Win-prob calibration via Brier score. If we're underconfident or
  // overconfident, blend toward 0.5 by some weight. We compute a simple
  // "miscalibration score" = mean Brier score relative to baseline 0.25
  // (max for a coin flip). High Brier → over-eager probabilities → blend
  // toward 0.5 more heavily.
  let brierSum = 0;
  for (const r of valid) {
    const o = r.actualHomeWon ? 1 : 0;
    const p = r.predictedHomeWinProb;
    brierSum += (p - o) ** 2;
  }
  const brier = brierSum / valid.length;
  // Reduced max blend (0.2 instead of 0.4) so calibration doesn't
  // squeeze elite-team predictions toward coin-flip. With max 0.2:
  // raw 80% → calibrated 74% in worst case (acceptable). With the old
  // 0.4: raw 80% → calibrated 68% — too much compression.
  // Threshold also tightened: only kicks in when brier > 0.22, which
  // already indicates real miscalibration.
  const winProbBlend =
    brier <= 0.23 ? 0 : brier >= 0.31 ? 0.1 : ((brier - 0.23) / 0.08) * 0.1;

  // Context-aware coefficients. Each fits a residual-vs-feature
  // slope (or per-bucket effect) on the subset of reconciled rows
  // that have the corresponding context populated. Older rows
  // pre-date the schema fields and just contribute to the global
  // offset above.
  //
  // Pace slope: simple OLS of (paceVsLeague, residual) using
  // residuals already centered on the global offset (so the slope
  // captures additional context-dependent error on top of the
  // global bias). Slope is then Bayesian-shrunk toward 0 by
  // sample size.
  let paceMean = 0;
  let paceCount = 0;
  for (const r of valid) {
    if (r.ctxPaceVsLeague != null && Number.isFinite(r.ctxPaceVsLeague)) {
      paceCount++;
      paceMean += (r.ctxPaceVsLeague - paceMean) / paceCount;
    }
  }
  let sxx = 0;
  let sxy = 0;
  for (const r of valid) {
    if (r.ctxPaceVsLeague == null || !Number.isFinite(r.ctxPaceVsLeague)) continue;
    const x = r.ctxPaceVsLeague - paceMean;
    const residual = r.predictedTotal - (r.actualTotal ?? 0) - rawTotalOffset;
    sxx += x * x;
    sxy += x * residual;
  }
  let paceTotalSlope = 0;
  if (paceCount >= MIN_CTX_SAMPLES && sxx > 0) {
    const rawSlope = sxy / sxx;
    const shrink = paceCount / (paceCount + CTX_SHRINK_K);
    paceTotalSlope = rawSlope * shrink;
    paceTotalSlope = Math.max(-MAX_PACE_SLOPE, Math.min(MAX_PACE_SLOPE, paceTotalSlope));
  }

  // B2B effect: difference in mean residual between rows where at
  // least one team is on a back-to-back vs rows where neither team
  // is. Simple group-mean comparison since the feature is binary.
  let b2bSum = 0;
  let b2bCount = 0;
  let nonB2bSum = 0;
  let nonB2bCount = 0;
  for (const r of valid) {
    const hasB2B = backToBack(r.ctxHomeBackToBack, r.ctxAwayBackToBack);
    if (hasB2B == null) continue;
    const residual = r.predictedTotal - (r.actualTotal ?? 0) - rawTotalOffset;
    if (hasB2B) {
      b2bSum += residual;
      b2bCount++;
    } else {
      nonB2bSum += residual;
      nonB2bCount++;
    }
  }
  let b2bTotalEffect = 0;
  if (b2bCount >= MIN_CTX_SAMPLES && nonB2bCount >= MIN_CTX_SAMPLES) {
    const b2bMean = b2bSum / b2bCount;
    const nonB2bMean = nonB2bSum / nonB2bCount;
    const rawEffect = b2bMean - nonB2bMean;
    const minN = Math.min(b2bCount, nonB2bCount);
    const shrink = minN / (minN + CTX_SHRINK_K);
    b2bTotalEffect = rawEffect * shrink;
    b2bTotalEffect = Math.max(-MAX_B2B_EFFECT, Math.min(MAX_B2B_EFFECT, b2bTotalEffect));
  }

  // ---- Margin context coefficients (same OLS / group-mean treatment
  //      as total above, but on margin residuals). The "rigid scalar
  //      marginScale" was the issue the user flagged: a single
  //      multiplier applied uniformly meant calibration couldn't
  //      distinguish a fast-paced game from a slow-paced one or a
  //      B2B from a fully-rested matchup. Now each context feature
  //      has its own additive coefficient on the margin residual.
  let marginSxx = 0;
  let marginSxy = 0;
  for (const r of valid) {
    if (r.ctxPaceVsLeague == null || !Number.isFinite(r.ctxPaceVsLeague)) continue;
    const x = r.ctxPaceVsLeague - paceMean;
    // Margin residual after the marginScale multiplier was applied.
    // We're learning the additional context-dependent error on top
    // of the global multiplicative correction.
    const scaledPredMargin = r.predictedHomeMargin * marginScale;
    const residual = scaledPredMargin - (r.actualHomeMargin ?? 0);
    marginSxx += x * x;
    marginSxy += x * residual;
  }
  let paceMarginSlope = 0;
  if (paceCount >= MIN_CTX_SAMPLES && marginSxx > 0) {
    const rawSlope = marginSxy / marginSxx;
    const shrink = paceCount / (paceCount + CTX_SHRINK_K);
    paceMarginSlope = rawSlope * shrink;
    paceMarginSlope = Math.max(-MAX_PACE_MARGIN_SLOPE, Math.min(MAX_PACE_MARGIN_SLOPE, paceMarginSlope));
  }
  let b2bMarginSum = 0;
  let nonB2bMarginSum = 0;
  for (const r of valid) {
    const hasB2B = backToBack(r.ctxHomeBackToBack, r.ctxAwayBackToBack);
    if (hasB2B == null) continue;
    const residual = r.predictedHomeMargin * marginScale - (r.actualHomeMargin ?? 0);
    if (hasB2B) b2bMarginSum += residual;
    else nonB2bMarginSum += residual;
  }
  let b2bMarginEffect = 0;
  if (b2bCount >= MIN_CTX_SAMPLES && nonB2bCount >= MIN_CTX_SAMPLES) {
    const rawEffect = b2bMarginSum / b2bCount - nonB2bMarginSum / nonB2bCount;
    const minN = Math.min(b2bCount, nonB2bCount);
    const shrink = minN / (minN + CTX_SHRINK_K);
    b2bMarginEffect = rawEffect * shrink;
    b2bMarginEffect = Math.max(-MAX_B2B_MARGIN_EFFECT, Math.min(MAX_B2B_MARGIN_EFFECT, b2bMarginEffect));
  }

  // ---- Win-prob context coefficients. We're learning whether high-
  //      pace games or B2Bs warrant more aggressive shrinkage toward
  //      50% than low-pace, non-B2B games. Coefficients are
  //      proportional to Brier-residual differences, capped to small
  //      additions (≤0.05) on top of the base winProbBlend.
  let wpSxx = 0;
  let wpSxy = 0;
  for (const r of valid) {
    if (r.ctxPaceVsLeague == null || !Number.isFinite(r.ctxPaceVsLeague)) continue;
    const x = r.ctxPaceVsLeague - paceMean;
    const o = r.actualHomeWon ? 1 : 0;
    const brierResidual = (r.predictedHomeWinProb - o) ** 2 - 0.25;
    wpSxx += x * x;
    wpSxy += x * brierResidual;
  }
  let paceWinProbSlope = 0;
  if (paceCount >= MIN_CTX_SAMPLES && wpSxx > 0) {
    const rawSlope = wpSxy / wpSxx;
    const shrink = paceCount / (paceCount + CTX_SHRINK_K);
    paceWinProbSlope = rawSlope * shrink * 0.1; // small influence — Brier squared
    paceWinProbSlope = Math.max(-MAX_PACE_WINPROB_SLOPE, Math.min(MAX_PACE_WINPROB_SLOPE, paceWinProbSlope));
  }
  let b2bBrierSum = 0;
  let nonB2bBrierSum = 0;
  for (const r of valid) {
    const hasB2B = backToBack(r.ctxHomeBackToBack, r.ctxAwayBackToBack);
    if (hasB2B == null) continue;
    const o = r.actualHomeWon ? 1 : 0;
    const brier = (r.predictedHomeWinProb - o) ** 2;
    if (hasB2B) b2bBrierSum += brier;
    else nonB2bBrierSum += brier;
  }
  let b2bWinProbEffect = 0;
  if (b2bCount >= MIN_CTX_SAMPLES && nonB2bCount >= MIN_CTX_SAMPLES) {
    const rawEffect = (b2bBrierSum / b2bCount) - (nonB2bBrierSum / nonB2bCount);
    const minN = Math.min(b2bCount, nonB2bCount);
    const shrink = minN / (minN + CTX_SHRINK_K);
    // Convert Brier-residual delta to a small blend addition. Higher
    // Brier in B2B games → more shrinkage toward 50/50.
    b2bWinProbEffect = rawEffect * shrink * 0.5;
    b2bWinProbEffect = Math.max(-MAX_B2B_WINPROB_EFFECT, Math.min(MAX_B2B_WINPROB_EFFECT, b2bWinProbEffect));
  }

  // ---- Extended context features ----
  // For each new feature (offRatingAvg, starOutImpact, restDiff) we
  // build three residual datasets (total, margin, winProb-Brier) and
  // fit one slope per output via the generic helper. The same shrinkage
  // and threshold rules apply as the pace coefficients above.
  const buildResiduals = (
    extract: (r: typeof valid[number]) => number | null,
  ): {
    forTotal: Array<{ x: number | null; residual: number }>;
    forMargin: Array<{ x: number | null; residual: number }>;
    forWinProb: Array<{ x: number | null; residual: number }>;
    mean: number;
    samples: number;
  } => {
    let mean = 0;
    let count = 0;
    for (const r of valid) {
      const v = extract(r);
      if (v != null && Number.isFinite(v)) {
        count++;
        mean += (v - mean) / count;
      }
    }
    const forTotal: Array<{ x: number | null; residual: number }> = [];
    const forMargin: Array<{ x: number | null; residual: number }> = [];
    const forWinProb: Array<{ x: number | null; residual: number }> = [];
    for (const r of valid) {
      const x = extract(r);
      const totalResidual = r.predictedTotal - (r.actualTotal ?? 0) - rawTotalOffset;
      const marginResidual =
        r.predictedHomeMargin * marginScale - (r.actualHomeMargin ?? 0);
      const o = r.actualHomeWon ? 1 : 0;
      const brierResidual = (r.predictedHomeWinProb - o) ** 2 - 0.25;
      forTotal.push({ x, residual: totalResidual });
      forMargin.push({ x, residual: marginResidual });
      forWinProb.push({ x, residual: brierResidual });
    }
    return { forTotal, forMargin, forWinProb, mean, samples: count };
  };

  const offData = buildResiduals((r) => r.ctxOffRatingAvg);
  const starData = buildResiduals((r) => r.ctxStarOutImpact);
  const restData = buildResiduals((r) => r.ctxRestDiff);
  const defData = buildResiduals((r) => r.ctxDefRatingAvg);
  const h2hData = buildResiduals((r) => r.ctxH2HTotalDelta);
  const formData = buildResiduals((r) => r.ctxFormDiff);

  const offTotalFit = fitSlope({
    rows: offData.forTotal, mean: offData.mean, cap: MAX_OFF_RATING_TOTAL_SLOPE,
  });
  const offMarginFit = fitSlope({
    rows: offData.forMargin, mean: offData.mean, cap: MAX_OFF_RATING_MARGIN_SLOPE,
  });
  const offWinProbFit = fitSlope({
    rows: offData.forWinProb, mean: offData.mean, cap: MAX_OFF_RATING_WINPROB_SLOPE,
    responseScale: 0.1,
  });
  const starTotalFit = fitSlope({
    rows: starData.forTotal, mean: starData.mean, cap: MAX_STAR_OUT_TOTAL_SLOPE,
  });
  const starMarginFit = fitSlope({
    rows: starData.forMargin, mean: starData.mean, cap: MAX_STAR_OUT_MARGIN_SLOPE,
  });
  const starWinProbFit = fitSlope({
    rows: starData.forWinProb, mean: starData.mean, cap: MAX_STAR_OUT_WINPROB_SLOPE,
    responseScale: 0.1,
  });
  const restTotalFit = fitSlope({
    rows: restData.forTotal, mean: restData.mean, cap: MAX_REST_DIFF_TOTAL_SLOPE,
  });
  const restMarginFit = fitSlope({
    rows: restData.forMargin, mean: restData.mean, cap: MAX_REST_DIFF_MARGIN_SLOPE,
  });
  const restWinProbFit = fitSlope({
    rows: restData.forWinProb, mean: restData.mean, cap: MAX_REST_DIFF_WINPROB_SLOPE,
    responseScale: 0.5,
  });
  const defTotalFit = fitSlope({
    rows: defData.forTotal, mean: defData.mean, cap: MAX_DEF_RATING_TOTAL_SLOPE,
  });
  const defMarginFit = fitSlope({
    rows: defData.forMargin, mean: defData.mean, cap: MAX_DEF_RATING_MARGIN_SLOPE,
  });
  const defWinProbFit = fitSlope({
    rows: defData.forWinProb, mean: defData.mean, cap: MAX_DEF_RATING_WINPROB_SLOPE,
    responseScale: 0.1,
  });
  const h2hTotalFit = fitSlope({
    rows: h2hData.forTotal, mean: h2hData.mean, cap: MAX_H2H_TOTAL_SLOPE,
  });
  const h2hMarginFit = fitSlope({
    rows: h2hData.forMargin, mean: h2hData.mean, cap: MAX_H2H_MARGIN_SLOPE,
  });
  const h2hWinProbFit = fitSlope({
    rows: h2hData.forWinProb, mean: h2hData.mean, cap: MAX_H2H_WINPROB_SLOPE,
    responseScale: 0.1,
  });
  const formTotalFit = fitSlope({
    rows: formData.forTotal, mean: formData.mean, cap: MAX_FORM_DIFF_TOTAL_SLOPE,
  });
  const formMarginFit = fitSlope({
    rows: formData.forMargin, mean: formData.mean, cap: MAX_FORM_DIFF_MARGIN_SLOPE,
  });
  const formWinProbFit = fitSlope({
    rows: formData.forWinProb, mean: formData.mean, cap: MAX_FORM_DIFF_WINPROB_SLOPE,
    responseScale: 0.5,
  });

  // Home-court calibration. Compute the average residual on:
  //   margin: actual_home_margin - scaled_home_margin
  //   winProb: I(actual_home_won) - predicted_home_win_prob
  // averaged across ALL reconciled rows. If predictions systematically
  // under-credit home (e.g., model predicts +2 margin but actual averages
  // +4), homeMarginAdjust lands at +2.
  //
  // Anti-overfitting:
  //   - Bayesian shrinkage with K=20 — at 20 reconciled games, halfway
  //     between zero (prior) and the empirical mean.
  //   - Hard caps: ±2.5 pts on margin (NBA's home-court advantage is
  //     historically ~2.5 pts, so anything above that is noise) and
  //     ±0.08 on win prob (~8pp shift max — beyond that we'd be saying
  //     home teams win 60% in coin-flip games which contradicts published
  //     data).
  //   - Directional sanity: if margin and winProb residuals point opposite
  //     directions (margin says home is under-credited but winProb says
  //     they're over-credited), we shrink both toward 0 — the signal
  //     isn't internally consistent.
  const HOME_K = 20;
  const HOME_MAX_MARGIN = 2.5;
  const HOME_MAX_WINPROB = 0.08;
  let marginResidualSum = 0;
  let winProbResidualSum = 0;
  let homeCountedSamples = 0;
  for (const r of valid) {
    if (r.actualHomeMargin == null) continue;
    if (r.actualHomeWon == null) continue;
    if (r.predictedHomeWinProb == null) continue;
    marginResidualSum += r.actualHomeMargin - r.predictedHomeMargin * marginScale;
    winProbResidualSum += (r.actualHomeWon ? 1 : 0) - r.predictedHomeWinProb;
    homeCountedSamples++;
  }
  let homeMarginAdjust = 0;
  let homeWinProbAdjust = 0;
  if (homeCountedSamples >= MIN_RECONCILED_FOR_CORRECTION) {
    const avgMargin = marginResidualSum / homeCountedSamples;
    const avgWinProb = winProbResidualSum / homeCountedSamples;
    const shrink = homeCountedSamples / (homeCountedSamples + HOME_K);
    let mAdj = avgMargin * shrink;
    let wAdj = avgWinProb * shrink;
    // Directional sanity: margin and winProb should agree on which side
    // is under-predicted. If they disagree, the signal is noisy — pull
    // both toward 0 by 50%.
    const sameSign =
      (mAdj > 0 && wAdj > 0) || (mAdj < 0 && wAdj < 0) || mAdj === 0 || wAdj === 0;
    if (!sameSign) {
      mAdj *= 0.5;
      wAdj *= 0.5;
    }
    homeMarginAdjust = Math.max(-HOME_MAX_MARGIN, Math.min(HOME_MAX_MARGIN, mAdj));
    homeWinProbAdjust = Math.max(-HOME_MAX_WINPROB, Math.min(HOME_MAX_WINPROB, wAdj));
  }

  const version =
    `${SNAPSHOT_VERSION}ols:N=${valid.length}|tOff=${totalOffset.toFixed(2)}|mScale=${marginScale.toFixed(2)}` +
    `|olsRaw=${rawMarginScale.toFixed(2)}|olsAlpha=${interceptAdj.toFixed(2)}|seBeta=${seBeta.toFixed(2)}` +
    `|wpBlend=${winProbBlend.toFixed(2)}` +
    `|pace[T${paceTotalSlope.toFixed(2)}/M${paceMarginSlope.toFixed(2)}]` +
    `|b2b[T${b2bTotalEffect.toFixed(2)}/M${b2bMarginEffect.toFixed(2)}]` +
    `|off[T${offTotalFit.slope.toFixed(2)}/M${offMarginFit.slope.toFixed(2)}]` +
    `|def[T${defTotalFit.slope.toFixed(2)}/M${defMarginFit.slope.toFixed(2)}]` +
    `|star[T${starTotalFit.slope.toFixed(2)}/M${starMarginFit.slope.toFixed(2)}]` +
    `|rest[T${restTotalFit.slope.toFixed(2)}/M${restMarginFit.slope.toFixed(2)}]` +
    `|h2h[T${h2hTotalFit.slope.toFixed(2)}/M${h2hMarginFit.slope.toFixed(2)}]` +
    `|form[T${formTotalFit.slope.toFixed(2)}/M${formMarginFit.slope.toFixed(2)}]` +
    `|home[M${homeMarginAdjust.toFixed(2)}/W${homeWinProbAdjust.toFixed(3)}]` +
    `|n=${paceCount}/${b2bCount}/${offData.samples}/${defData.samples}/${starData.samples}/${restData.samples}/${h2hData.samples}/${formData.samples}`;
  return {
    totalOffset,
    marginScale,
    winProbBlend,
    basedOnGames: valid.length,
    mae: { total: totalMae, margin: marginMae, winProbBrier: brier },
    paceTotalSlope,
    b2bTotalEffect,
    paceMarginSlope,
    b2bMarginEffect,
    paceWinProbSlope,
    b2bWinProbEffect,
    offRatingTotalSlope: offTotalFit.slope,
    offRatingMarginSlope: offMarginFit.slope,
    offRatingWinProbSlope: offWinProbFit.slope,
    starOutTotalSlope: starTotalFit.slope,
    starOutMarginSlope: starMarginFit.slope,
    starOutWinProbSlope: starWinProbFit.slope,
    restDiffTotalSlope: restTotalFit.slope,
    restDiffMarginSlope: restMarginFit.slope,
    restDiffWinProbSlope: restWinProbFit.slope,
    defRatingTotalSlope: defTotalFit.slope,
    defRatingMarginSlope: defMarginFit.slope,
    defRatingWinProbSlope: defWinProbFit.slope,
    h2hTotalSlope: h2hTotalFit.slope,
    h2hMarginSlope: h2hMarginFit.slope,
    h2hWinProbSlope: h2hWinProbFit.slope,
    formDiffTotalSlope: formTotalFit.slope,
    formDiffMarginSlope: formMarginFit.slope,
    formDiffWinProbSlope: formWinProbFit.slope,
    homeMarginAdjust,
    homeWinProbAdjust,
    homeCourtSamples: homeCountedSamples,
    paceSamples: paceCount,
    b2bSamples: b2bCount,
    b2bShare: b2bCount / Math.max(1, b2bCount + nonB2bCount),
    offRatingSamples: offData.samples,
    starOutSamples: starData.samples,
    restDiffSamples: restData.samples,
    defRatingSamples: defData.samples,
    h2hSamples: h2hData.samples,
    formDiffSamples: formData.samples,
    contextMeans: {
      paceVsLeague: paceMean, offRatingAvg: offData.mean, starOutImpact: starData.mean,
      restDiff: restData.mean, defRatingAvg: defData.mean, h2hTotalDelta: h2hData.mean,
      formDiff: formData.mean,
    },
    version,
  };
}

export interface RawPrediction {
  total: number;
  homeMargin: number;
  homeWinProb: number;
}

// Context features for the bias-correction model. Same fields we
// persist on MatchupPrediction at write time, plus we use them at
// read time to apply the right context-specific correction.
//
// The model fits an independent slope coefficient per (output, feature)
// — so each of total / margin / winProb learns its own response to
// pace, star availability, off-rating quality, etc. This is what
// replaces the old single-scalar correction: a richer feature vector
// means the calibrator understands the situation rather than applying
// the same number to every game.
export interface PredictionContext {
  paceVsLeague: number | null;
  homeBackToBack: boolean | null;
  awayBackToBack: boolean | null;
  // Average offensive rating across both teams, mean-centered at
  // league-average (113). High value = both teams efficient on offense
  // → matchup likely to overshoot a vanilla model total.
  offRatingAvg: number | null;
  // Total injury drain across both teams (sum of impactByPlayer
  // weighted by status). Captures star availability — "Wemby out"
  // shows up as a large positive value here, "everyone healthy" near 0.
  starOutImpact: number | null;
  // Rest mismatch — home days of rest minus away days of rest.
  // Positive favors home; negative favors away. Distinct from the
  // binary B2B flags above which only flag "≤ 0 days of rest."
  restDiff: number | null;
  // Average defensive rating across both teams, mean-centered at 113.
  // Mirrors offRatingAvg but for defense — a high value means both
  // teams play POOR defense (higher-scoring games independent of
  // offensive efficiency).
  defRatingAvg: number | null;
  // Recent head-to-head context: average total points across the
  // most-recent meetings between these teams, minus league average
  // (226). Captures the "rivalry scoring rhythm" — some matchups
  // historically run higher or lower than each team's general profile.
  h2hTotalDelta: number | null;
  // Recent form differential — home team's last-10 winning percentage
  // minus away team's last-10 winning percentage. Captures hot/cold
  // streaks beyond what season ELO has caught up to.
  formDiff: number | null;
}

export interface CalibratedPrediction extends RawPrediction {
  calibratedTotal: number;
  calibratedHomeMargin: number;
  calibratedHomeWinProb: number;
  correctionVersion: string;
  // The total adjustment that was actually applied (in points).
  // Useful for the diagnostic panel: "calibration moved this total
  // by 3.8 pts" — and lets the UI show the breakdown when
  // contextual coefficients are kicking in vs just the global
  // offset.
  totalAdjustmentApplied: number;
  // Reuse this bounded global + contextual blend when the final margin
  // changes later. Earlier prediction records may omit it.
  winProbBlendApplied?: number;
}

export function applyCorrections(
  raw: RawPrediction,
  c: Corrections,
  context?: PredictionContext | null,
): CalibratedPrediction {
  // Total / margin / winProb corrections are each composed from a
  // global term plus context-specific terms. Pure model-as-a-function:
  //
  //   correction = global +
  //                paceSlope * paceVsLeague +
  //                b2bEffect (if B2B) +
  //                offRatingSlope * offRatingAvg +
  //                starOutSlope * starOutImpact +
  //                restDiffSlope * restDiff
  //
  // Each slope is fit independently from reconciled past games. The
  // model "understands the situation" because each contextual feature
  // contributes its own learned shift — no single rigid scalar
  // applied to every game.
  let totalAdjustment = c.totalOffset;
  let marginAdjust = 0;
  let blend = c.winProbBlend;
  if (context) {
    // The global intercept already contains the average context contribution.
    // Evaluate each fitted slope on the same centered scale used by OLS.
    if (typeof context.paceVsLeague === "number" && Number.isFinite(context.paceVsLeague)) {
      const x = context.paceVsLeague - (c.contextMeans?.paceVsLeague ?? 0);
      totalAdjustment += c.paceTotalSlope * x;
      marginAdjust += c.paceMarginSlope * x;
      blend += c.paceWinProbSlope * x;
    }
    // Each fitted binary effect is a difference between two groups,
    // not a shift from the global intercept to the positive group.
    const b2b = backToBackContrast(c, context);
    totalAdjustment += c.b2bTotalEffect * b2b;
    marginAdjust += c.b2bMarginEffect * b2b;
    blend += c.b2bWinProbEffect * b2b;
    if (typeof context.offRatingAvg === "number" && Number.isFinite(context.offRatingAvg)) {
      const x = context.offRatingAvg - (c.contextMeans?.offRatingAvg ?? 0);
      totalAdjustment += c.offRatingTotalSlope * x;
      marginAdjust += c.offRatingMarginSlope * x;
      blend += c.offRatingWinProbSlope * x;
    }
    if (typeof context.starOutImpact === "number" && Number.isFinite(context.starOutImpact)) {
      const x = context.starOutImpact - (c.contextMeans?.starOutImpact ?? 0);
      totalAdjustment += c.starOutTotalSlope * x;
      marginAdjust += c.starOutMarginSlope * x;
      blend += c.starOutWinProbSlope * x;
    }
    if (typeof context.restDiff === "number" && Number.isFinite(context.restDiff)) {
      const x = context.restDiff - (c.contextMeans?.restDiff ?? 0);
      totalAdjustment += c.restDiffTotalSlope * x;
      marginAdjust += c.restDiffMarginSlope * x;
      blend += c.restDiffWinProbSlope * x;
    }
    if (typeof context.defRatingAvg === "number" && Number.isFinite(context.defRatingAvg)) {
      const x = context.defRatingAvg - (c.contextMeans?.defRatingAvg ?? 0);
      totalAdjustment += c.defRatingTotalSlope * x;
      marginAdjust += c.defRatingMarginSlope * x;
      blend += c.defRatingWinProbSlope * x;
    }
    if (typeof context.h2hTotalDelta === "number" && Number.isFinite(context.h2hTotalDelta)) {
      const x = context.h2hTotalDelta - (c.contextMeans?.h2hTotalDelta ?? 0);
      totalAdjustment += c.h2hTotalSlope * x;
      marginAdjust += c.h2hMarginSlope * x;
      blend += c.h2hWinProbSlope * x;
    }
    if (typeof context.formDiff === "number" && Number.isFinite(context.formDiff)) {
      const x = context.formDiff - (c.contextMeans?.formDiff ?? 0);
      // formDiffTotalSlope DROPPED (May 2026 audit, Fix 3). Form fires
      // through 3 channels with the same sign:
      //   (1) ELO ratings drift up after wins — directly absorbs form
      //   (2) Per-player "Heating up / Cooling off" factors emit on
      //       last-3 vs last-7 deltas, summing into team total
      //   (3) [removed] formDiffTotalSlope — measured the same signal
      //       again at game level
      // The audit found the per-player "Heating up" factor was even
      // sign-flipped (rawScale -2.02 for points, predicting +1.00 PPG
      // when actuals come in at -2.03). Stacking three correlated
      // form channels was over-amplifying the ELO drift's effect on
      // total predictions. Removed the game-level slope; ELO + per-
      // player factors carry the signal. Kept formDiffMarginSlope
      // and formDiffWinProbSlope because margin/winProb need a
      // direct form-difference channel that ELO drift takes too
      // long to fully absorb (margin is a single-game read where
      // ELO's ~20-game half-life misses sharp recent shifts).
      marginAdjust += c.formDiffMarginSlope * x;
      blend += c.formDiffWinProbSlope * x;
    }
  }
  // Cap the totals so a wild combination of contextual coefficients
  // can't produce an absurd correction. Caps are wide enough to allow
  // meaningful per-game variation without runaway adjustments.
  totalAdjustment = Math.max(-15, Math.min(15, totalAdjustment));
  marginAdjust = Math.max(-8, Math.min(8, marginAdjust));
  blend = Math.max(0, Math.min(0.30, blend));

  const calibratedTotal = raw.total - totalAdjustment;
  // Home-court calibration: additive shift on home margin (positive
  // means historical actual home margin runs ABOVE the model's pre-
  // correction prediction, so we boost home). Applied AFTER margin-
  // scale + context-driven margin shift so the home-court delta
  // doesn't get amplified or shrunk by the existing context terms —
  // it's its own independent residual learned from data.
  const calibratedHomeMargin =
    raw.homeMargin * c.marginScale - marginAdjust + (c.homeMarginAdjust ?? 0);
  // Home-court win-prob shift: additive on the blended prob, then
  // re-clipped to [0.02, 0.98] so it can't lock in 0% or 100%.
  const blendedWinProb = raw.homeWinProb * (1 - blend) + 0.5 * blend;
  const calibratedHomeWinProb = Math.max(
    0.02,
    Math.min(0.98, blendedWinProb + (c.homeWinProbAdjust ?? 0)),
  );

  return {
    ...raw,
    calibratedTotal,
    calibratedHomeMargin,
    calibratedHomeWinProb,
    correctionVersion: c.version,
    totalAdjustmentApplied: totalAdjustment,
    winProbBlendApplied: blend,
  };
}

// Snapshot of the sportsbook line at pick time. Locked at first capture so
// the admin tab can grade real ATS bets against the number we actually had
// when the model gave its initial recommendation.
export interface CapturedLine {
  homeSpread?: number; // home perspective: negative = home is the favorite
  spreadBook?: string;
  total?: number;
  totalBook?: string;
}

// Refresh the model snapshot until tipoff. Keep the first book line
// separately timestamped. A delayed reconciliation must never allow
// post-tip information to overwrite a forecast.
export async function recordPrediction(
  prisma: PrismaClient,
  gameId: string,
  prediction: CalibratedPrediction,
  capturedLine?: CapturedLine | null,
  context?: PredictionContext | null,
): Promise<void> {
  const [game, existing] = await Promise.all([
    prisma.game.findUnique({
      where: { id: gameId },
      select: { date: true, homeScore: true, awayScore: true },
    }),
    prisma.matchupPrediction.findUnique({
      where: { gameId },
      select: { id: true, reconciledAt: true, bookSpreadHome: true, bookTotal: true },
    }),
  ]);
  const predictedAt = new Date();
  if (!game || game.date <= predictedAt || game.homeScore != null ||
      game.awayScore != null || existing?.reconciledAt != null) return;
  const data: {
    predictedTotal: number;
    predictedHomeMargin: number;
    predictedHomeWinProb: number;
    calibratedTotal: number;
    calibratedHomeMargin: number;
    correctionVersion: string;
    ctxPaceVsLeague?: number | null;
    ctxHomeBackToBack?: boolean | null;
    ctxAwayBackToBack?: boolean | null;
    ctxOffRatingAvg?: number | null;
    ctxStarOutImpact?: number | null;
    ctxRestDiff?: number | null;
    ctxDefRatingAvg?: number | null;
    ctxH2HTotalDelta?: number | null;
    ctxFormDiff?: number | null;
  } = {
    predictedTotal: prediction.total,
    predictedHomeMargin: prediction.homeMargin,
    predictedHomeWinProb: prediction.homeWinProb,
    calibratedTotal: prediction.calibratedTotal,
    calibratedHomeMargin: prediction.calibratedHomeMargin,
    // Truncate to 400 chars as a safety net — the column was widened
    // to 400 to accommodate the expanded factor list, but a future
    // factor expansion could push past it again. Truncation is
    // benign: the leading prefix uniquely identifies the calibration
    // version we care about (other fields are summary stats).
    correctionVersion: prediction.correctionVersion.slice(0, 400),
  };
  // Store the context features used for THIS prediction so the
  // calibrator can fit residual coefficients later. Update on every
  // re-analyze so context tracks the current state of the world
  // (rest situation can change between an early-morning analyze
  // and a tip-time analyze if a game gets postponed, etc.).
  if (context) {
    data.ctxPaceVsLeague = context.paceVsLeague;
    data.ctxHomeBackToBack = context.homeBackToBack;
    data.ctxAwayBackToBack = context.awayBackToBack;
    data.ctxOffRatingAvg = context.offRatingAvg;
    data.ctxStarOutImpact = context.starOutImpact;
    data.ctxRestDiff = context.restDiff;
    data.ctxDefRatingAvg = context.defRatingAvg;
    data.ctxH2HTotalDelta = context.h2hTotalDelta;
    data.ctxFormDiff = context.formDiff;
  }
  // Only attach the line snapshot if (a) we have one, AND (b) it hasn't been
  // captured yet for this game. Subsequent runs preserve the original number.
  // Both markets share one timestamp. A later spread must not overwrite
  // a previously captured total, or vice versa.
  const validSpread = Number.isFinite(capturedLine?.homeSpread) && !!capturedLine?.spreadBook;
  const validTotal = Number.isFinite(capturedLine?.total) && (capturedLine?.total ?? 0) > 0 && !!capturedLine?.totalBook;
  const lineFields =
    capturedLine && (validSpread || validTotal) && existing?.bookSpreadHome == null && existing?.bookTotal == null
      ? {
          bookSpreadHome: validSpread ? capturedLine.homeSpread : null,
          bookSpreadBook: validSpread ? capturedLine.spreadBook : null,
          bookTotal: validTotal ? capturedLine.total : null,
          bookTotalBook: validTotal ? capturedLine.totalBook : null,
          bookCapturedAt: predictedAt,
        }
      : {};
  if (existing) {
    await prisma.matchupPrediction.updateMany({
      where: { id: existing.id, reconciledAt: null, predictedAt: { lte: predictedAt } },
      data: { predictedAt, ...data, ...lineFields },
    });
    return;
  }
  await prisma.matchupPrediction.create({ data: { gameId, predictedAt, ...data, ...lineFields } });
}

// Reconciliation pass: for every prediction that doesn't have an actual
// outcome filled in, look up the game and write actual scores if it's
// finished. Idempotent — safe to run on a schedule.
export interface ReconcileResult {
  reconciled: number;
  pending: number;
  skipped: number;
}

export async function reconcilePredictions(prisma: PrismaClient): Promise<ReconcileResult> {
  const pending = await prisma.matchupPrediction.findMany({
    where: { reconciledAt: null },
    select: { id: true, gameId: true, predictedAt: true },
  });
  let reconciled = 0;
  let skipped = 0;
  let stillPending = 0;
  for (const p of pending) {
    const game = await prisma.game.findUnique({
      where: { id: p.gameId },
      select: { homeScore: true, awayScore: true, date: true },
    });
    if (!game || p.predictedAt >= game.date) {
      skipped++;
      continue;
    }
    if (game.date > new Date() || game.homeScore == null || game.awayScore == null ||
        game.homeScore <= 0 || game.awayScore <= 0 || game.homeScore === game.awayScore) {
      stillPending++;
      continue;
    }
    const actualTotal = game.homeScore + game.awayScore;
    const actualHomeMargin = game.homeScore - game.awayScore;
    const actualHomeWon = game.homeScore > game.awayScore;
    await prisma.matchupPrediction.update({
      where: { id: p.id },
      data: {
        actualTotal,
        actualHomeMargin,
        actualHomeWon,
        reconciledAt: new Date(),
      },
    });
    reconciled++;
  }
  return { reconciled, pending: stillPending, skipped };
}

// Public summary for the UI. Returns rolling accuracy over the last N games
// and the current correction profile in human-readable form.
export interface CalibrationSummary {
  reconciledCount: number;
  rollingSampleSize: number;
  rollingTotalMae: number;
  rollingMarginMae: number;
  rollingBrier: number;
  rollingWinPct: number; // % of games where the team we picked won
  totalOffsetActive: number;
  marginScaleActive: number;
  winProbBlendActive: number;
  // Per-feature context coefficients — surfaced so the UI can show
  // "the live correction varies by game (pace −0.47 pts per pace
  // point, off-rating −0.50 pts per rating point, star-out 0 pts
  // per ELO drained, rest-diff 0 pts per day)" instead of a single
  // misleading scalar.
  contextSlopes: {
    paceTotal: number;
    paceMargin: number;
    b2bTotal: number;
    b2bMargin: number;
    offRatingTotal: number;
    offRatingMargin: number;
    defRatingTotal: number;
    defRatingMargin: number;
    starOutTotal: number;
    starOutMargin: number;
    restDiffTotal: number;
    restDiffMargin: number;
    h2hTotal: number;
    h2hMargin: number;
    formDiffTotal: number;
    formDiffMargin: number;
  };
  contextSamples: {
    pace: number;
    b2b: number;
    offRating: number;
    defRating: number;
    starOut: number;
    restDiff: number;
    h2h: number;
    formDiff: number;
  };
  recentGames: Array<{
    gameId: string;
    predictedTotal: number;
    actualTotal: number;
    predictedMargin: number;
    actualMargin: number;
    pickedWinner: boolean;
  }>;
}

export async function getCalibrationSummary(
  prisma: PrismaClient,
): Promise<CalibrationSummary> {
  const corrections = await getCurrentCorrections(prisma);
  const recent = await prisma.matchupPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      correctionVersion: { startsWith: SNAPSHOT_VERSION },
    },
    orderBy: { reconciledAt: "desc" },
    take: 20,
  });
  const valid = recent.filter(usableResult);
  let totalAbsErr = 0;
  let marginAbsErr = 0;
  let brierSum = 0;
  let correctPicks = 0;
  for (const r of valid) {
    totalAbsErr += Math.abs(r.predictedTotal - (r.actualTotal ?? 0));
    marginAbsErr += Math.abs(r.predictedHomeMargin - (r.actualHomeMargin ?? 0));
    const o = r.actualHomeWon ? 1 : 0;
    brierSum += (r.predictedHomeWinProb - o) ** 2;
    const modelPickedHome = r.predictedHomeWinProb >= 0.5;
    if (modelPickedHome === r.actualHomeWon) correctPicks++;
  }
  const n = valid.length || 1;
  // The rolling window and total lifetime count describe different samples.
  const snapshotCount = await prisma.matchupPrediction.count({
    where: {
      reconciledAt: { not: null },
      correctionVersion: { startsWith: SNAPSHOT_VERSION },
    },
  });
  return {
    reconciledCount: snapshotCount,
    rollingSampleSize: valid.length,
    rollingTotalMae: totalAbsErr / n,
    rollingMarginMae: marginAbsErr / n,
    rollingBrier: brierSum / n,
    rollingWinPct: valid.length ? correctPicks / valid.length : 0,
    totalOffsetActive: corrections.totalOffset,
    marginScaleActive: corrections.marginScale,
    winProbBlendActive: corrections.winProbBlend,
    contextSlopes: {
      paceTotal: corrections.paceTotalSlope,
      paceMargin: corrections.paceMarginSlope,
      b2bTotal: corrections.b2bTotalEffect,
      b2bMargin: corrections.b2bMarginEffect,
      offRatingTotal: corrections.offRatingTotalSlope,
      offRatingMargin: corrections.offRatingMarginSlope,
      defRatingTotal: corrections.defRatingTotalSlope,
      defRatingMargin: corrections.defRatingMarginSlope,
      starOutTotal: corrections.starOutTotalSlope,
      starOutMargin: corrections.starOutMarginSlope,
      restDiffTotal: corrections.restDiffTotalSlope,
      restDiffMargin: corrections.restDiffMarginSlope,
      h2hTotal: corrections.h2hTotalSlope,
      h2hMargin: corrections.h2hMarginSlope,
      formDiffTotal: corrections.formDiffTotalSlope,
      formDiffMargin: corrections.formDiffMarginSlope,
    },
    contextSamples: {
      pace: corrections.paceSamples,
      b2b: corrections.b2bSamples,
      offRating: corrections.offRatingSamples,
      defRating: corrections.defRatingSamples,
      starOut: corrections.starOutSamples,
      restDiff: corrections.restDiffSamples,
      h2h: corrections.h2hSamples,
      formDiff: corrections.formDiffSamples,
    },
    recentGames: valid.slice(0, 10).map((r) => ({
      gameId: r.gameId,
      predictedTotal: r.predictedTotal,
      actualTotal: r.actualTotal ?? 0,
      predictedMargin: r.predictedHomeMargin,
      actualMargin: r.actualHomeMargin ?? 0,
      pickedWinner:
        (r.predictedHomeWinProb >= 0.5 ? true : false) === r.actualHomeWon,
    })),
  };
}
