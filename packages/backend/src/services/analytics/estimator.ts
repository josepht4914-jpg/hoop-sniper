import { isFreeThrow, pointsForShot } from "./shotAggregation";

interface ShotData { gameId?: string; made: boolean; shotType: string; x: number; y: number }
interface PlayData { gameId?: string; points: number; eventType: string }

export interface EstimateRequest {
  playerId: string;
  opponentTeamId?: string;
  date?: string;
  metric: "points" | "3pm" | "fg%";
  threshold?: number;
}

export interface Appearance {
  points: number;
  threesMade: number;
  threesAttempted: number | null;
  fgMade: number;
  fgAttempted: number;
}

export interface ProbabilityResult {
  metric: string;
  sampleSize: number;
  mean: number;
  median: number;
  stdDev: number;
  confidenceInterval: [number, number];
  intervalKind: "prediction" | "wilson";
  threshold?: number;
  probabilityOverThreshold?: number;
  expectedValue: number;
}

const bounded = (p: number) => Math.max(0, Math.min(1, p));
const round = (x: number, digits = 2) => Number(x.toFixed(digits));
const total = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const count = (n: number | null): n is number => n != null && Number.isSafeInteger(n) && n >= 0;

export function poissonPmf(k: number, lambda: number): number {
  if (!count(k)) return 0;
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i++) logP -= Math.log(i);
  return Math.exp(logP);
}

// P(X >= threshold). Use recurrence to avoid recomputing k! at every step.
export function poissonCdfComplement(threshold: number, lambda: number): number {
  if (threshold <= 0) return 1;
  if (lambda <= 0) return 0;
  let mass = Math.exp(-lambda), cdf = 0;
  for (let k = 0; k < threshold && mass > 0; k++) {
    cdf += mass;
    mass *= lambda / (k + 1);
  }
  return bounded(1 - cdf);
}

export function binomialPmf(k: number, n: number, p: number): number {
  if (!count(k) || !count(n) || k > n) return 0;
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  let logP = k * Math.log(p) + (n - k) * Math.log1p(-p);
  for (let i = 0; i < k; i++) logP += Math.log(n - i) - Math.log(i + 1);
  return Math.exp(logP);
}

export function binomialCdfComplement(threshold: number, n: number, p: number): number {
  if (threshold <= 0) return 1;
  if (threshold > n) return 0;
  let cdf = 0;
  for (let k = 0; k < threshold; k++) cdf += binomialPmf(k, n, p);
  return bounded(1 - cdf);
}

function describe(values: number[], digits: number) {
  const n = values.length;
  const sorted = [...values].sort((a, b) => a - b);
  const mean = n ? total(values) / n : 0;
  const median = n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : 0;
  const variance = n ? total(values.map(x => (x - mean) ** 2)) / n : 0;
  return { sampleSize: n, median: round(median, digits), stdDev: round(Math.sqrt(variance), digits) };
}

// Invert the discrete distribution, never returning negative or fractional counts.
function interval(survival: (k: number) => number, upper: number): [number, number] {
  function quantile(p: number) {
    let low = 0, high = upper;
    while (low < high) {
      const k = Math.floor((low + high) / 2);
      if (survival(k + 1) <= 1 - p) high = k;
      else low = k + 1;
    }
    return low;
  }
  return [quantile(0.05), quantile(0.95)];
}

// The database has a unique (gameId,playerId) key. The caller filters inactive
// players and incomplete games, retaining scoreless appearances.
export function estimateFromGameLogs(request: EstimateRequest, games: Appearance[]): ProbabilityResult {
  const { metric } = request;
  if (metric === "fg%") {
    const eligible = games.filter(g => count(g.fgAttempted) && g.fgAttempted > 0 &&
      count(g.fgMade) && g.fgMade <= g.fgAttempted);
    const attempts = total(eligible.map(g => g.fgAttempted));
    const p = attempts ? total(eligible.map(g => g.fgMade)) / attempts : 0;
    // 90% Wilson score interval. Avoid non-repeatable Monte Carlo output on identical inputs.
    const z = 1.6448536269514722, denom = attempts + z * z;
    const center = (p * attempts + z * z / 2) / denom;
    const radius = z * Math.sqrt(attempts * p * (1 - p) + z * z / 4) / denom;
    return {
      metric, ...describe(eligible.map(g => g.fgMade / g.fgAttempted), 4),
      mean: round(p, 4), expectedValue: round(p, 4), intervalKind: "wilson",
      confidenceInterval: attempts ? [round(bounded(center - radius), 4), round(bounded(center + radius), 4)] : [0, 0],
    };
  }

  const threshold = request.threshold ?? (metric === "points" ? 20 : 2);
  let values: number[], upper: number, survival: (k: number) => number;
  if (metric === "points") {
    // Reject corrupt counts outside the numerical range for a player game.
    values = games.map(g => g.points).filter(v => count(v) && v <= 500);
    const lambda = values.length ? total(values) / values.length : 0;
    upper = Math.ceil(lambda + 10 * Math.sqrt(lambda) + 10);
    survival = k => poissonCdfComplement(k, lambda);
  } else {
    const volumes: number[] = [];
    values = [];
    for (const g of games) {
      if (!count(g.threesAttempted) || g.threesAttempted > 200 ||
          !count(g.threesMade) || g.threesMade > g.threesAttempted) continue;
      volumes.push(g.threesAttempted);
      values.push(g.threesMade);
    }
    const attempts = total(volumes);
    const p = attempts ? total(values) / attempts : 0;
    upper = Math.max(0, ...volumes);
    // Mix the binomial tails over observed game volumes, including zero attempts.
    // Rounding one average volume would alter both P(X >= k) and the mean.
    survival = k => volumes.length
      ? total(volumes.map(n => binomialCdfComplement(k, n, p))) / volumes.length : 0;
  }
  const mean = values.length ? round(total(values) / values.length) : 0;
  return {
    metric, ...describe(values, 2), mean, expectedValue: mean, threshold, intervalKind: "prediction",
    probabilityOverThreshold: values.length ? round(bounded(survival(threshold)), 4) : 0,
    confidenceInterval: values.length ? interval(survival, upper) : [0, 0],
  };
}

// Compatibility for callers with event data. A batch with no IDs denotes one
// game. It cannot represent games with no events. API callers use box scores.
export function estimateOutcome(request: EstimateRequest, shots: ShotData[], plays: PlayData[]) {
  const games = new Map<string, Appearance>();
  function row(id = "") {
    let g = games.get(id);
    if (!g) {
      g = { points: 0, threesMade: 0, threesAttempted: 0, fgMade: 0, fgAttempted: 0 };
      games.set(id, g);
    }
    return g;
  }
  for (const play of plays) if (count(play.points)) row(play.gameId).points += play.points;
  for (const shot of shots) {
    if (isFreeThrow(shot.shotType)) continue;
    const g = row(shot.gameId);
    g.fgAttempted++;
    if (shot.made) g.fgMade++;
    if (pointsForShot(shot.shotType, true) === 3) {
      g.threesAttempted = (g.threesAttempted ?? 0) + 1;
      if (shot.made) g.threesMade++;
    }
  }
  return estimateFromGameLogs(request, [...games.values()]);
}
