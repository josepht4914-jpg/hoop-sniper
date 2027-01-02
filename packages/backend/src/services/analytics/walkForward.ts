// Model/version and market define one predeclared experiment. Never feed a
// corrected number back as its baseline. A paired challenger (e.g. changed
// rotations) must be stored alongside the baseline BEFORE tip, even where
// the two agree. No postgame features or generated explanations enter here.
export interface CalibrationRow {
  gameId: string;
  targetId: string;
  model: string;
  market: string;
  tip: string;
  captured: string;
  generated?: string;
  settled: string;
  predicted: number;
  actual: number;
  challenger?: number;
}

export interface CalibrationResult {
  market: string;
  model: string;
  metric: "Brier" | "MAE";
  paired: boolean;
  observations: number;
  games: number;
  trainingGames: number;
  trainingDays: number;
  testGames: number;
  windows: number;
  baseline: number | null;
  challenger: number | null;
  bias: number; // actual minus forecast, each game gets one vote
  candidate: number;
  adjustment: number; // only nonzero for validated, additive experiments
  status: "collecting" | "testing" | "rejected" | "validated";
}

// Fixed before observing the first test result. Limit each additive
// correction in the prediction's native units. Winner is P(home wins).
const cap: Record<string, number> = {
  winner: 0.02, margin: 1.5, total: 2.5, points: 1, rebounds: 0.5, assists: 0.5, threes: 0.25, pra: 1.5,
};
const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
const clip = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));
const day = (tip: number) => Math.floor((tip - 12 * 3600_000) / 86400_000); // keep the US evening slate together

export function correctedForecast(market: string, predicted: number, adjustment: number) {
  if (!adjustment || !Object.hasOwn(cap, market)) return predicted;
  const value = predicted + clip(adjustment, -cap[market], cap[market]);
  if (market === "winner") return clip(value, 0.001, 0.999);
  return market === "margin" ? value : Math.max(0, value);
}

type Game = {
  tip: number; captured: number; settled: number;
  targets: Map<string, CalibrationRow>;
  captures: Map<string, CalibrationRow>;
  conflict: boolean;
};
type Score = { original: number; proposed: number; secondaryGain: number };

function score(g: Game, correction: number): Score {
  const result = { original: 0, proposed: 0, secondaryGain: 0 };
  for (const r of g.targets.values()) {
    const p = r.predicted, q = r.challenger ?? correctedForecast(r.market, p, correction);
    const a = r.actual;
    if (r.market === "winner") {
      // Also veto overconfident changes that worsen log loss.
      result.original += (p - a) ** 2;
      result.proposed += (q - a) ** 2;
      const log = (v: number) => Math.log(clip(a === 1 ? v : 1 - v, 1e-9, 1));
      result.secondaryGain += log(q) - log(p);
    } else {
      result.original += Math.abs(p - a);
      result.proposed += Math.abs(q - a);
      result.secondaryGain += (p - a) ** 2 - (q - a) ** 2;
    }
  }
  result.original /= g.targets.size;
  result.proposed /= g.targets.size;
  result.secondaryGain /= g.targets.size;
  return result;
}

function validValue(market: string, x: number) {
  return Number.isFinite(x) &&
    (market === "winner" ? x >= 0 && x <= 1 : Math.abs(x) <= 600 && (market === "margin" || x >= 0));
}

function evaluate(model: string, market: string, games: Game[]): CalibrationResult {
  const rows = games.flatMap(g => [...g.targets.values()]);
  const paired = rows.some(r => r.challenger !== undefined);
  const residual = (g: Game) => mean([...g.targets.values()].map(r => r.actual - r.predicted));
  const result: CalibrationResult = {
    model, market, paired, metric: market === "winner" ? "Brier" : "MAE",
    games: games.length, observations: rows.length, trainingGames: 0, trainingDays: 0, testGames: 0,
    windows: 0, baseline: null, challenger: null, bias: mean(games.map(residual)),
    candidate: 0, adjustment: 0, status: "collecting",
  };
  // Never fill holes in a stored challenger with a fitted correction.
  if (paired && rows.some(r => r.challenger === undefined || !validValue(market, r.challenger))) {
    return { ...result, status: "rejected" };
  }

  // Freeze one candidate when enough independent fixtures are settled.
  // Sort by result availability, including simultaneous updates as a batch.
  games.sort((a, b) => a.settled - b.settled || a.tip - b.tip);
  const dates = new Set<number>();
  const training: Game[] = [];
  let cutoff = 0, lastDay = -Infinity;
  for (const g of games) {
    if (training.length >= 100 && dates.size >= 14 && g.settled > cutoff) break;
    training.push(g);
    dates.add(day(g.tip));
    cutoff = g.settled;
    lastDay = Math.max(lastDay, day(g.tip));
  }
  result.trainingGames = training.length;
  result.trainingDays = dates.size;
  if (training.length < 100 || dates.size < 14) return result;
  result.status = "testing";
  if (!paired) {
    // Limit one outlying matchup's influence, then shrink toward no change
    // with a zero-bias prior equivalent to 100 games.
    const limit = cap[market];
    const maxError = market === "winner" ? 1 : 8 * limit;
    const sum = training.reduce((s, g) => s + clip(residual(g), -maxError, maxError), 0);
    result.candidate = clip(sum / (training.length + 100), -limit, limit);
  }

  const byDay = new Map<number, Score[]>();
  for (const g of games.sort((a, b) => a.tip - b.tip)) {
    // Forecast time, not tip time, controls whether the correction could
    // have been known. A single earlier target excludes the entire fixture.
    const d = day(g.tip);
    if (d <= lastDay || g.captured <= cutoff) continue;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(score(g, result.candidate));
  }
  const tests: Score[] = [];
  let window: Score[] = [], windowDays = 0;
  const gains: number[] = [];
  const gain = (s: Score) => s.original - s.proposed;
  let passed = true;
  for (const slate of byDay.values()) {
    if (result.windows < 3) gains.push(mean(slate.map(gain)));
    window.push(...slate);
    windowDays++;
    if (window.length < 50 || windowDays < 7) continue;
    result.windows++;
    tests.push(...window);
    const improvement = mean(window.map(gain));
    // Each window must win independently. The secondary loss catches a
    // candidate that improves typical errors by making the tail worse.
    passed = passed && improvement > 0 && mean(window.map(s => s.secondaryGain)) >= 0;
    if (result.windows === 3) {
      // Cluster observations by game date: a dozen player rows from one
      // fixture are not a dozen independent votes. Use a conservative
      // dispersion screen, not a claim of statistical independence.
      const avg = mean(gains);
      const se = Math.sqrt(mean(gains.map(x => (x - avg) ** 2)) / (gains.length - 1));
      passed = passed && avg > 3.5 * se && mean(tests.map(gain)) >= 0.01 * mean(tests.map(s => s.original));
    }
    // More data may veto an earlier pass but cannot rescue a failed
    // experiment by repeatedly retesting until a favorable period appears.
    window = [];
    windowDays = 0;
  }
  result.testGames = tests.length;
  if (tests.length) {
    result.baseline = mean(tests.map(s => s.original));
    result.challenger = mean(tests.map(s => s.proposed));
  }
  if (result.windows >= 3) {
    result.status = passed ? "validated" : "rejected";
    if (passed) result.adjustment = result.candidate;
  }
  return result;
}

export function assessCalibration(rows: readonly CalibrationRow[], asOf = Date.now()): CalibrationResult[] {
  const groups = new Map<string, Map<string, Game>>();
  for (const row of rows) {
    const { model, market, gameId, targetId, actual, predicted, challenger } = row;
    const captured = Date.parse(row.captured), tip = Date.parse(row.tip), settled = Date.parse(row.settled);
    // Cached projections can be recorded well after they were issued.
    // Ingestion must not turn an older forecast into a new holdout.
    const issued = row.generated == null ? captured : Date.parse(row.generated);
    if (!model || !gameId || !targetId || !Object.hasOwn(cap, market) ||
        !(issued <= captured && captured < tip && tip < settled && settled <= asOf)) continue;
    // Keep an otherwise eligible outcome even if the candidate is corrupt.
    // Dropping that game would allow a challenger to select its holdout.
    if (!validValue(market, actual) || !validValue(market, predicted) ||
        (market === "winner" && actual !== 0 && actual !== 1)) continue;

    const key = JSON.stringify([model, market]);
    if (!groups.has(key)) groups.set(key, new Map());
    const group = groups.get(key)!;
    if (!group.has(gameId)) group.set(gameId, { tip, captured, settled, targets: new Map(), captures: new Map(), conflict: false });
    const g = group.get(gameId)!;
    const old = g.targets.get(targetId);
    // Keep the earliest prediction for scoring, but compare every same-time
    // pair, including later updates. An early row must not mask a conflict.
    const captureKey = JSON.stringify([targetId, captured]);
    const same = g.captures.get(captureKey);
    if (tip !== g.tip || (old && old.actual !== actual) ||
        (same && (same.predicted !== predicted || same.challenger !== challenger))) {
      g.conflict = true;
    }
    if (!same) g.captures.set(captureKey, row);
    if (!old || captured < Date.parse(old.captured)) g.targets.set(targetId, row);
    g.captured = Math.min(g.captured, issued);
    g.settled = Math.max(g.settled, settled);
  }
  const results: CalibrationResult[] = [];
  for (const group of groups.values()) {
    // Stable summation order for simultaneous settlements and players.
    const games = [...group.keys()].sort().map(id => group.get(id)!).filter(g => !g.conflict);
    for (const g of games) {
      if (g.targets.size > 1) {
        g.targets = new Map([...g.targets.keys()].sort().map(id => [id, g.targets.get(id)!] as const));
      }
    }
    if (!games.length) continue;
    const row = [...games[0].targets.values()][0];
    results.push(evaluate(row.model, row.market, games));
  }
  return results.sort((a, b) => a.market.localeCompare(b.market) || a.model.localeCompare(b.model));
}
