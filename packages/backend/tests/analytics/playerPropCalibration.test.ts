import {
  ReconciledPropRow,
  summarizeReconciledRows,
} from "../../src/services/analytics/playerPropCalibration";

function row(overrides: Partial<ReconciledPropRow>): ReconciledPropRow {
  return {
    stat: "points",
    predictedMid: 20,
    baseline: 18,
    bookLine: 19.5,
    factors: [{ label: "Heating up", delta: 1.5 }],
    actualValue: 22,
    dnp: false,
    hitOver: true,
    reconciledAt: new Date("2026-04-20T00:00:00Z"),
    ...overrides,
  };
}

describe("summarizeReconciledRows", () => {
  it("returns empty arrays on cold start", () => {
    const s = summarizeReconciledRows([]);
    expect(s.totalReconciled).toBe(0);
    expect(s.byStat).toEqual([]);
    expect(s.byFactor).toEqual([]);
    expect(s.oldestReconciledAt).toBeNull();
    expect(s.newestReconciledAt).toBeNull();
  });

  it("counts hits when predicted lean matches actual outcome", () => {
    // Predicted mid 22, line 19.5 → predicted OVER. Actual hit OVER. ✓
    // Predicted mid 18, line 21.5 → predicted UNDER. Actual hit UNDER (hitOver=false). ✓
    const rows = [
      row({ stat: "points", predictedMid: 22, bookLine: 19.5, hitOver: true }),
      row({ stat: "points", predictedMid: 18, bookLine: 21.5, hitOver: false }),
    ];
    const s = summarizeReconciledRows(rows);
    const points = s.byStat.find((b) => b.stat === "points");
    expect(points?.picksWithLine).toBe(2);
    expect(points?.hitRate).toBe(1);
  });

  it("counts misses when predicted lean is wrong", () => {
    // Predicted OVER but actual went UNDER.
    const rows = [
      row({ stat: "points", predictedMid: 22, bookLine: 19.5, hitOver: false }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byStat.find((b) => b.stat === "points")?.hitRate).toBe(0);
  });

  it("computes positive bias when predictions run hot vs actuals", () => {
    // Predicted 22 / 21 / 23, actual 18 / 17 / 19 → bias = +4 each → mean +4.
    const rows = [
      row({ predictedMid: 22, actualValue: 18 }),
      row({ predictedMid: 21, actualValue: 17 }),
      row({ predictedMid: 23, actualValue: 19 }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byStat[0].bias).toBeCloseTo(4, 1);
    expect(s.byStat[0].mae).toBeCloseTo(4, 1);
  });

  it("computes negative bias when predictions run cold vs actuals", () => {
    const rows = [
      row({ predictedMid: 18, actualValue: 22 }),
      row({ predictedMid: 17, actualValue: 21 }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byStat[0].bias).toBeCloseTo(-4, 1);
  });

  it("excludes DNP rows from picks but counts them separately", () => {
    const rows = [
      row({ predictedMid: 20, actualValue: 19, hitOver: false, dnp: false }),
      row({ predictedMid: 18, actualValue: 0, hitOver: null, dnp: true }),
      row({ predictedMid: 16, actualValue: 0, hitOver: null, dnp: true }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byStat[0].picksWithLine).toBe(1);
    expect(s.byStat[0].dnpCount).toBe(2);
    expect(s.totalDnp).toBe(2);
    expect(s.totalReconciled).toBe(1);
  });

  it("buckets noLine rows separately so bias still tracks them", () => {
    // Picks without a captured book line still get reconciled — they
    // contribute to bias/MAE (we know the actual) but can't be graded
    // against a market line, so they don't count in hitRate.
    const rows = [
      row({ bookLine: null, hitOver: null, predictedMid: 20, actualValue: 18 }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byStat[0].picksWithLine).toBe(0);
    expect(s.byStat[0].noLineCount).toBe(1);
    expect(s.byStat[0].bias).toBeCloseTo(2, 1);
  });

  it("aggregates by factor, counting fires + signed agreement with actual delta", () => {
    // "Heating up" fires with +2 delta (predicting actual > baseline).
    // Row 1: actual went UP from baseline → factor was right-signed.
    // Row 2: actual went DOWN from baseline → factor was wrong-signed.
    // hitRate should be 1/2.
    const rows = [
      row({
        baseline: 18,
        actualValue: 21,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
      row({
        baseline: 18,
        actualValue: 15,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    ];
    const s = summarizeReconciledRows(rows);
    const f = s.byFactor.find((x) => x.label === "Heating up");
    expect(f?.fires).toBe(2);
    expect(f?.hitRate).toBe(0.5);
    expect(f?.avgPredictedDelta).toBeCloseTo(2, 1);
    expect(f?.avgActualDelta).toBeCloseTo(0, 1); // (+3 + -3) / 2
  });

  it("ignores factors below the noise threshold", () => {
    // 0.2 delta is rounding noise — we don't want it polluting the
    // factor accuracy table with zero-information rows.
    const rows = [
      row({ factors: [{ label: "Stronger at home", delta: 0.2 }] }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byFactor.find((x) => x.label === "Stronger at home")).toBeUndefined();
  });

  it("ignores malformed factor entries without crashing", () => {
    const rows: ReconciledPropRow[] = [
      row({
        factors: [
          { label: "Heating up", delta: 1.5 },
          null,
          { label: "missing delta" },
          { delta: 1.0 }, // missing label
          "string-not-object",
        ] as unknown,
      }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byFactor.find((x) => x.label === "Heating up")).toBeDefined();
    expect(s.byFactor.length).toBe(1);
  });

  it("sorts factors by fire count descending", () => {
    const rows = [
      row({ factors: [{ label: "rare", delta: 1.5 }] }),
      row({ factors: [{ label: "common", delta: 1.5 }] }),
      row({ factors: [{ label: "common", delta: 1.5 }] }),
      row({ factors: [{ label: "common", delta: 1.5 }] }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.byFactor[0].label).toBe("common");
    expect(s.byFactor[0].fires).toBe(3);
  });

  it("tracks oldest and newest reconciled timestamps", () => {
    const rows = [
      row({ reconciledAt: new Date("2026-03-01T00:00:00Z") }),
      row({ reconciledAt: new Date("2026-04-15T00:00:00Z") }),
      row({ reconciledAt: new Date("2026-04-01T00:00:00Z") }),
    ];
    const s = summarizeReconciledRows(rows);
    expect(s.oldestReconciledAt).toBe("2026-03-01T00:00:00.000Z");
    expect(s.newestReconciledAt).toBe("2026-04-15T00:00:00.000Z");
  });
});

describe("separate grading and forecast error denominators", () => {
  it("keeps pushes in continuous errors even in a push-only sample", () => {
    const push = row({ predictedMid: 23, actualValue: 20, bookLine: 20, hitOver: null });
    const pick = row({ predictedMid: 18, actualValue: 19, bookLine: 20, hitOver: false });
    expect(summarizeReconciledRows([push]).byStat[0]).toMatchObject({
      picksWithLine: 0, bias: 3, mae: 3,
    });
    expect(summarizeReconciledRows([push, pick]).byStat[0]).toMatchObject({
      picksWithLine: 1, hitRate: 1, bias: 1, mae: 2,
    });
  });

  it("does not turn neutral or tied calls into wagers", () => {
    const summary = summarizeReconciledRows([
      row({ leaning: "neutral", predictedMid: 20, actualValue: 22, bookLine: 19.5 }),
      row({ predictedMid: 20, actualValue: 22, bookLine: 20 }),
      row({ leaning: "over", predictedMid: 20, actualValue: 22, bookLine: 20 }),
    ]);
    expect(summary.byStat[0]).toMatchObject({ picksWithLine: 0, mae: 2, bias: -2 });
  });
});
