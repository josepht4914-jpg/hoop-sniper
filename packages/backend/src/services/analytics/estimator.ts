/**
 * Probabilistic Estimator Service
 *
 * Converts historical shot and play data into probability distributions for player
 * performance outcomes. Uses bootstrap resampling and binomial/Poisson approximations.
 *
 * Supported metrics:
 * - "points": probability of scoring >= N points (Poisson approximation)
 * - "3pm": probability of making >= N three-pointers (binomial)
 * - "fg%": confidence interval for field goal percentage (bootstrap)
 *
 * IMPORTANT: This module returns statistical outputs only (probabilities, EVs,
 * confidence intervals). It does NOT implement bet placement, bankroll management,
 * or automated wagering logic.
 *
 * Upgrade path: Replace Poisson with negative binomial for overdispersed data,
 * or use Bayesian hierarchical models for small samples. See docs/analytics.md.
 */

interface ShotData {
  made: boolean;
  shotType: string;
  x: number;
  y: number;
}

interface PlayData {
  points: number;
  eventType: string;
}

export interface EstimateRequest {
  playerId: string;
  opponentTeamId?: string;
  date?: string;
  metric: "points" | "3pm" | "fg%";
  threshold?: number; // For "points" or "3pm": what N to compute P(X >= N)
}

interface ProbabilityResult {
  metric: string;
  mean: number;
  median: number;
  stdDev: number;
  confidenceInterval: [number, number]; // 90% CI
  // For threshold-based queries
  threshold?: number;
  probabilityOverThreshold?: number;
  expectedValue: number;
}

// --- Poisson distribution helpers ---

function poissonPmf(k: number, lambda: number): number {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i++) logP -= Math.log(i);
  return Math.exp(logP);
}

/** P(X >= threshold) for Poisson(lambda) */
function poissonCdfComplement(threshold: number, lambda: number): number {
  let cdf = 0;
  for (let k = 0; k < threshold; k++) {
    cdf += poissonPmf(k, lambda);
  }
  return 1 - cdf;
}

// --- Binomial helpers ---

function binomialPmf(k: number, n: number, p: number): number {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  // Use log-space for numerical stability
  let logP = 0;
  for (let i = 0; i < k; i++) {
    logP += Math.log(n - i) - Math.log(i + 1);
  }
  logP += k * Math.log(p) + (n - k) * Math.log(1 - p);
  return Math.exp(logP);
}

/** P(X >= threshold) for Binomial(n, p) */
function binomialCdfComplement(threshold: number, n: number, p: number): number {
  let cdf = 0;
  for (let k = 0; k < Math.min(threshold, n + 1); k++) {
    cdf += binomialPmf(k, n, p);
  }
  return 1 - cdf;
}

// --- Bootstrap ---

function bootstrap(values: number[], nIterations: number = 1000): { mean: number; ci: [number, number] } {
  if (values.length === 0) return { mean: 0, ci: [0, 0] };

  const means: number[] = [];
  for (let i = 0; i < nIterations; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) {
      sum += values[Math.floor(Math.random() * values.length)];
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return {
    mean: means[Math.floor(means.length / 2)],
    ci: [means[Math.floor(means.length * 0.05)], means[Math.floor(means.length * 0.95)]],
  };
}

// --- Main estimator ---

export function estimateOutcome(
  request: EstimateRequest,
  shots: ShotData[],
  plays: PlayData[],
): ProbabilityResult {
  const threshold = request.threshold ?? 20;

  if (request.metric === "points") {
    return estimatePoints(plays, threshold);
  } else if (request.metric === "3pm") {
    return estimateThreePointers(shots, threshold);
  } else {
    return estimateFgPct(shots);
  }
}

function estimatePoints(plays: PlayData[], threshold: number): ProbabilityResult {
  // Group plays by game and sum points (approximation: use plays as-is for per-game totals)
  // Since we don't have game grouping here, use per-play point totals aggregated
  const pointValues = plays.filter((p) => p.points > 0).map((p) => p.points);

  if (pointValues.length === 0) {
    return {
      metric: "points",
      mean: 0,
      median: 0,
      stdDev: 0,
      confidenceInterval: [0, 0],
      threshold,
      probabilityOverThreshold: 0,
      expectedValue: 0,
    };
  }

  // Total points across sample, average per-scoring-play
  const totalPts = pointValues.reduce((a, b) => a + b, 0);
  const lambda = totalPts / Math.max(pointValues.length / 10, 1); // rough per-game average

  const sorted = [...pointValues].sort((a, b) => a - b);
  const mean = totalPts / pointValues.length;
  const median = sorted[Math.floor(sorted.length / 2)];
  const variance = pointValues.reduce((sum, v) => sum + (v - mean) ** 2, 0) / pointValues.length;
  const stdDev = Math.sqrt(variance);

  const probOver = poissonCdfComplement(threshold, lambda);

  return {
    metric: "points",
    mean: Math.round(lambda * 100) / 100,
    median,
    stdDev: Math.round(stdDev * 100) / 100,
    confidenceInterval: [
      Math.round(Math.max(0, lambda - 1.645 * Math.sqrt(lambda)) * 100) / 100,
      Math.round((lambda + 1.645 * Math.sqrt(lambda)) * 100) / 100,
    ],
    threshold,
    probabilityOverThreshold: Math.round(probOver * 10000) / 10000,
    expectedValue: Math.round(lambda * 100) / 100,
  };
}

function estimateThreePointers(shots: ShotData[], threshold: number): ProbabilityResult {
  const threes = shots.filter(
    (s) => s.shotType.includes("3") || s.shotType.toLowerCase().includes("three"),
  );
  const made = threes.filter((s) => s.made).length;
  const attempts = threes.length;
  const p = attempts > 0 ? made / attempts : 0;

  // Assume ~8 three-point attempts per game (NBA average)
  const avgAttemptsPerGame = Math.min(attempts, 8);

  const probOver = attempts > 0 ? binomialCdfComplement(threshold, avgAttemptsPerGame, p) : 0;

  const mean = avgAttemptsPerGame * p;
  const stdDev = Math.sqrt(avgAttemptsPerGame * p * (1 - p));

  return {
    metric: "3pm",
    mean: Math.round(mean * 100) / 100,
    median: Math.round(mean),
    stdDev: Math.round(stdDev * 100) / 100,
    confidenceInterval: [
      Math.round(Math.max(0, mean - 1.645 * stdDev) * 100) / 100,
      Math.round((mean + 1.645 * stdDev) * 100) / 100,
    ],
    threshold,
    probabilityOverThreshold: Math.round(probOver * 10000) / 10000,
    expectedValue: Math.round(mean * 100) / 100,
  };
}

function estimateFgPct(shots: ShotData[]): ProbabilityResult {
  const values: number[] = shots.map((s) => (s.made ? 1 : 0));

  if (values.length === 0) {
    return {
      metric: "fg%",
      mean: 0,
      median: 0,
      stdDev: 0,
      confidenceInterval: [0, 0],
      expectedValue: 0,
    };
  }

  const { mean: bootMean, ci } = bootstrap(values, 2000);
  const rawMean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - rawMean) ** 2, 0) / values.length;

  return {
    metric: "fg%",
    mean: Math.round(rawMean * 10000) / 10000,
    median: Math.round(bootMean * 10000) / 10000,
    stdDev: Math.round(Math.sqrt(variance) * 10000) / 10000,
    confidenceInterval: [Math.round(ci[0] * 10000) / 10000, Math.round(ci[1] * 10000) / 10000],
    expectedValue: Math.round(rawMean * 10000) / 10000,
  };
}

// Re-export helpers for testing
export { poissonPmf, poissonCdfComplement, binomialPmf, binomialCdfComplement, bootstrap };
export type { ProbabilityResult };
