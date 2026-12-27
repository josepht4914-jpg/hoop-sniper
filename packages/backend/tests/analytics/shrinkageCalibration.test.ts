import {
  applyCorrections, getCurrentCorrections, NEUTRAL_CORRECTIONS, type PredictionContext,
} from "../../src/services/analytics/calibration";
import {
  deriveFactorCorrections, resolveCorrection, summarizeReconciledRows, type ReconciledPropRow,
} from "../../src/services/analytics/playerPropCalibration";
import { ridgeFit } from "../../src/services/analytics/ridgeRegression";

const game = {
  predictedTotal: 223.8, actualTotal: 222, predictedHomeMargin: 1.2, actualHomeMargin: 2,
  actualHomeWon: true, predictedHomeWinProb: 0.55, ctxPaceVsLeague: 0.1,
  ctxOffRatingAvg: 112.2, ctxFormDiff: 0.1,
};
const fit = (rows: unknown[]) => getCurrentCorrections({
  matchupPrediction: { findMany: async () => rows },
} as unknown as Parameters<typeof getCurrentCorrections>[0]);

it("keeps constant decimal features neutral instead of fitting roundoff at the slope caps", async () => {
  const c = await fit(Array(30).fill(game));
  expect(c).toMatchObject({
    marginScale: 1, paceMarginSlope: 0, paceWinProbSlope: 0, offRatingMarginSlope: 0,
    offRatingWinProbSlope: 0, formDiffMarginSlope: 0, formDiffWinProbSlope: 0,
  });
  const context: PredictionContext = {
    paceVsLeague: 2, offRatingAvg: 118, formDiff: 0.5, restDiff: null, homeBackToBack: null,
    awayBackToBack: null, starOutImpact: null, defRatingAvg: null, h2hTotalDelta: null,
  };
  const result = applyCorrections({ total: 222, homeMargin: 2, homeWinProb: 0.55 }, c, context);
  // Only the home residual contributes. (2 - 1.2) × 30/50 = 0.48.
  expect(result.calibratedHomeMargin).toBeCloseTo(2.48, 10);
  expect(result.calibratedHomeWinProb).toBeCloseTo(0.63, 10);
});

it("uses eligible games for the margin prior and the applied slope for home bias", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => {
    const x = i % 2 ? 2 : -2;
    return { ...game, predictedHomeMargin: x, actualHomeMargin: 2 * x + 1,
      predictedHomeWinProb: 0.5, actualHomeWon: x > 0 };
  });
  const c = await fit([...rows, { ...game, predictedTotal: NaN }, { ...game, actualHomeMargin: Infinity }]);
  expect(c.basedOnGames).toBe(20);
  expect(c.marginScale).toBeCloseTo(1 + 20 / 120, 10);
  expect(c.homeMarginAdjust).toBeCloseTo(0.5, 10);
  expect((await fit(rows.slice(0, 9))).marginScale).toBe(1);
});

it("exposes the bounded blend for final margin reconciliation including neutral and zero cases", async () => {
  const raw = { total: 220, homeMargin: 5, homeWinProb: 0.8 };
  const c = { ...NEUTRAL_CORRECTIONS, winProbBlend: 0.08, paceWinProbSlope: 0.02,
    b2bShare: 0.5, b2bWinProbEffect: 0.04 };
  expect(applyCorrections(raw, await fit([])).winProbBlendApplied).toBe(0);
  expect(applyCorrections(raw, c).winProbBlendApplied).toBe(0.08);
  for (const [paceVsLeague, expected] of [[2, 0.14], [-10, 0], [15, 0.30]]) {
    const result = applyCorrections(raw, c, {
      paceVsLeague, homeBackToBack: true, awayBackToBack: false, offRatingAvg: null,
      formDiff: null, restDiff: null, starOutImpact: null, defRatingAvg: null, h2hTotalDelta: null,
    });
    expect(result.winProbBlendApplied).toBeCloseTo(expected, 10);
    expect(result.calibratedHomeWinProb).toBeCloseTo(0.8 - 0.3 * expected, 10);
  }
});

it("counts valid features only, shrinks at the sample threshold and clips after shrinkage", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => {
    const sign = i % 2 ? 1 : -1;
    return { ...game, ctxPaceVsLeague: 2 * sign, ctxRestDiff: sign, predictedTotal: 222 + 4 * sign };
  });
  const badContext = { ...game, ctxPaceVsLeague: Infinity, ctxRestDiff: NaN };
  const c = await fit([...rows, badContext]);
  expect(c).toMatchObject({ basedOnGames: 31, paceSamples: 30, restDiffSamples: 30 });
  expect(c.paceTotalSlope).toBeCloseTo(2 * 30 / 60, 10);
  expect(c.restDiffTotalSlope).toBe(1.5);
  const thin = await fit([...rows.slice(1), badContext]);
  expect(thin.paceTotalSlope).toBe(0);
  expect(thin.restDiffTotalSlope).toBe(0);
});

const asOf = Date.UTC(2026, 4, 31);
const prop: ReconciledPropRow = {
  playerId: "p", archetype: "role", stat: "points", baseline: 10, predictedMid: 12,
  actualValue: 11, bookLine: null, hitOver: null, dnp: false, reconciledAt: new Date(asOf),
  factors: [{ label: "Pace", delta: 2 }],
};

it("uses raw eligibility counts and decayed mass for each of the four correction priors", () => {
  const old = { ...prop, reconciledAt: new Date(asOf - 21 * 86400000) };
  const rows = [...Array(12).fill(prop), ...Array(16).fill(old)];
  const c = deriveFactorCorrections(rows, asOf);
  // 12 fresh + 16 half-weight = 20 effective observations. Raw ratio = 1/2.
  for (const [key, prior] of [
    ["p:p::points::Pace", 15], ["a:role::points::Pace", 20],
    ["points::Pace", 30], ["*::Pace", 40],
  ] as const) {
    expect(c[key].samples).toBe(28);
    expect(c[key].scale).toBeCloseTo(1 - 10 / (20 + prior), 10);
  }
  const thin = deriveFactorCorrections(rows.slice(0, 24), asOf);
  expect(resolveCorrection("points", "Pace", thin, "p", "role")).toBe(thin["a:role::points::Pace"]);
});

it("isolates malformed measurements and excludes future reconciliations from training", () => {
  const clean = Array(30).fill(prop);
  const rows = [...clean, { ...prop, baseline: NaN }, { ...prop, actualValue: Infinity },
    { ...prop, factors: [{ label: "Pace", delta: NaN }] }];
  const future = { ...prop, reconciledAt: new Date(asOf + 1) };
  expect(deriveFactorCorrections([...rows, future], asOf)).toEqual(deriveFactorCorrections(clean, asOf));
  expect(summarizeReconciledRows(rows).byFactor).toEqual(summarizeReconciledRows(clean).byFactor);
});

it.each([[1, 1], [3, -1]])("keeps exact forecasts neutral with contributions %s and %s", (a, b) => {
  const exact = { ...prop, baseline: 20, predictedMid: 22, actualValue: 22,
    factors: [{ label: "A", delta: a }, { label: "B", delta: b }] };
  const c = deriveFactorCorrections(Array(30).fill(exact), asOf);
  for (const label of ["A", "B"]) {
    expect(c["points::" + label]).toMatchObject({ samples: 30, scale: 1, rawScale: 1, hitRate: 1 });
  }
});

it("allocates one forecast miss by applied magnitude and uses pre-correction denominators", () => {
  const sample = { ...prop, baseline: 20, predictedMid: 22, actualValue: 24,
    factors: [{ label: "A", delta: 3, rawDelta: 6 }, { label: "B", delta: -1 }] };
  const c = deriveFactorCorrections(Array(30).fill(sample), asOf);
  // The +2 residual splits into +1.5 and +0.5. Targets sum to 4, not 8.
  expect(c["points::A"].rawScale).toBeCloseTo(4.5 / 6);
  expect(c["points::B"].rawScale).toBeCloseTo(-0.5 / -1);
  expect(c["points::A"].scale).toBeCloseTo(0.875);
  expect(c["points::B"].scale).toBeCloseTo(0.75);
});

it("preserves an existing scale in the empirical ratio on an exact corrected forecast", () => {
  const exact = { ...prop, predictedMid: 11, factors: [{ label: "Pace", delta: 1, rawDelta: 2 }] };
  const c = deriveFactorCorrections(Array(30).fill(exact), asOf);
  expect(c["points::Pace"].rawScale).toBe(0.5);
});

it("uses the published midpoint even when the factor list omits another adjustment", () => {
  const sample = { ...prop, baseline: 18, actualValue: 23, factors: [{ label: "A", delta: 1 }] };
  for (const [predictedMid, rawScale] of [[19, 5], [20, 4]]) {
    const c = deriveFactorCorrections(Array(30).fill({ ...sample, predictedMid }), asOf);
    expect(c["points::A"].rawScale).toBe(rawScale);
    expect(c["points::A"].scale).toBe(2);
    expect(c["p:p::points::A"].scale).toBe(1.5);
  }
});

it("counts one normalized label per forecast and rejects canceling or invalid terms", () => {
  const sample = { ...prop, factors: [
    { label: "Minutes lift (32 of 30)", delta: 1 }, { label: "Points · Minutes lift", delta: 1 },
    { label: "A", delta: 1 }, { label: "A", delta: -1 }, { label: "B", delta: 1, rawDelta: 0 },
    { label: "C", delta: -1, rawDelta: Infinity },
  ] };
  const c = deriveFactorCorrections(Array(20).fill(sample), asOf);
  expect(resolveCorrection("points", "Minutes lift (34 of 30)", c)).toMatchObject({
    samples: 20, rawScale: 0.5,
  });
  expect(Object.keys(c)).toHaveLength(4);
});

it("aligns positive and negative observations before computing a pooled scale", () => {
  const opposite = { ...prop, predictedMid: 8, actualValue: 9, factors: [{ label: "Pace", delta: -2 }] };
  const c = deriveFactorCorrections([...Array(15).fill(prop), ...Array(15).fill(opposite)], asOf);
  expect(c["points::Pace"]).toMatchObject({ samples: 30, rawScale: 0.5, scale: 0.75, hitRate: 1 });
});

it("penalizes only the feature in a manually weighted intercept fit", () => {
  // Weights 4 and 1. Centered sums are Sxx=4/5 and Sxy=4, with lambda=1.
  const fit = ridgeFit([[2, 0], [1, 1]], [20, 15], 1, false, true)!;
  expect(fit.coefs[0]).toBeCloseTo(95 / 9, 10);
  expect(fit.coefs[1]).toBeCloseTo(20 / 9, 10);
  expect(fit.rss).toBeCloseTo(500 / 81, 10);
});

it("counts a fixture once per calibration tier even with many teammates or stats", () => {
  const stack = Array.from({ length: 30 }, (_, i) => ({
    ...prop, gameId: "one-game", playerId: String(i), actualValue: 20,
  }));
  const pooled = deriveFactorCorrections([...stack, ...stack.map(r => ({ ...r, stat: "assists" }))], asOf);
  for (const key of ["*::Pace", "points::Pace", "a:role::points::Pace", "p:0::points::Pace"]) {
    expect(pooled[key]).toMatchObject({ samples: 1, scale: 1, rawScale: null });
  }
  const other = Array.from({ length: 14 }, (_, i) => ({ ...prop, gameId: String(i) }));
  const simple = deriveFactorCorrections([stack[0], ...other], asOf);
  const crowded = deriveFactorCorrections([...other, ...stack], asOf);
  expect(crowded["points::Pace"].samples).toBe(15);
  expect(crowded["points::Pace"].scale).toBeCloseTo(simple["points::Pace"].scale, 10);
  expect(crowded["points::Pace"].rawScale).toBeCloseTo((10 + 14) / (15 * 2), 10);
  expect(crowded["*::Pace"]).toEqual(simple["*::Pace"]);
});
