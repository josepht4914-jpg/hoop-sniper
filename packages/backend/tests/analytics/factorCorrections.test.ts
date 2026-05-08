import {
  applyFactorCorrection,
  deriveFactorCorrections,
  ReconciledPropRow,
} from "../../src/services/analytics/playerPropCalibration";

function row(overrides: Partial<ReconciledPropRow> & {
  factors: Array<{ label: string; delta: number }>;
  baseline: number;
  actualValue: number;
}): ReconciledPropRow {
  return {
    stat: "points",
    predictedMid: 20,
    bookLine: null,
    dnp: false,
    hitOver: null,
    reconciledAt: new Date("2026-04-15T00:00:00Z"),
    ...overrides,
  };
}

describe("deriveFactorCorrections", () => {
  it("returns no corrections on cold start", () => {
    const c = deriveFactorCorrections([]);
    expect(c).toEqual({});
  });

  it("leaves a factor untouched when below the minimum sample size", () => {
    const rows = [
      row({
        baseline: 18,
        actualValue: 25,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    ];
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"]).toEqual({ scale: 1, samples: 1, rawScale: null });
  });

  it("computes a calibrated scale once the factor has fired enough times", () => {
    // Predicted +2 each time, actual delta averages +1 → factor over-eager
    // by 50% → rawScale = 0.5 → with shrinkage at N=20 (weight 20/50=0.4)
    // → scale = 1 + 0.4*(0.5-1) = 0.8.
    const rows = Array.from({ length: 20 }, () =>
      row({
        baseline: 18,
        actualValue: 19, // +1 actual delta
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].samples).toBe(20);
    expect(c["*::Heating up"].rawScale).toBeCloseTo(0.5, 1);
    expect(c["*::Heating up"].scale).toBeCloseTo(0.8, 2);
  });

  it("shrinks more aggressively with smaller samples (just above MIN_FIRES)", () => {
    // 16 fires — just past the gate, so shrinkage stays heavy.
    const rows = Array.from({ length: 16 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    // Weight 16/(16+30) ≈ 0.348; scale = 1 + 0.348*(0.5-1) ≈ 0.826
    expect(c["*::Heating up"].scale).toBeCloseTo(0.826, 2);
  });

  it("leaves a factor untouched when below MIN_FIRES even if data is consistent", () => {
    // 10 fires (was previously enough to produce a scale; now below the gate).
    const rows = Array.from({ length: 10 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"]).toEqual({ scale: 1, samples: 10, rawScale: null });
  });

  it("converges toward the raw ratio as the sample grows", () => {
    const rows = Array.from({ length: 200 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    // Weight 200/230 ≈ 0.870; scale = 1 + 0.870*(0.5-1) ≈ 0.565
    expect(c["*::Heating up"].scale).toBeCloseTo(0.565, 2);
  });

  it("drives the scale to zero (the floor) when actual deltas are wrong-signed", () => {
    // Factor predicts +2 but actuals come in -2 each time → rawScale = -1.
    // Weight ~0.870; raw scale = 1 + 0.870*(-1-1) = -0.74; clamped to the
    // floor of 0 (we never invert a factor's sign — that's a code-level
    // bug, not a calibration outcome).
    const rows = Array.from({ length: 200 }, () =>
      row({
        baseline: 18,
        actualValue: 16, // -2 actual delta
        factors: [{ label: "Tough matchup", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Tough matchup"].rawScale).toBeCloseTo(-1, 1);
    expect(c["*::Tough matchup"].scale).toBe(0);
  });

  it("clamps the scale below 1.5 even when a factor consistently undershoots", () => {
    // Factor predicts +1 but actuals come in +5 → rawScale = 5.
    const rows = Array.from({ length: 200 }, () =>
      row({
        baseline: 18,
        actualValue: 23,
        factors: [{ label: "Minutes lift", delta: 1 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Minutes lift"].rawScale).toBeCloseTo(5, 1);
    // Without the clamp this would settle near 1+0.87*4=4.48 — clamp to 1.5.
    expect(c["*::Minutes lift"].scale).toBe(1.5);
  });

  it("ignores factors with delta below the noise threshold", () => {
    const rows = Array.from({ length: 30 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        // 0.2 is below the 0.3 noise floor — should not contribute.
        factors: [{ label: "Stronger at home", delta: 0.2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Stronger at home"]).toBeUndefined();
  });

  it("excludes DNP rows from the sample", () => {
    // DNPs are excluded from the count; below MIN_FIRES the factor is
    // left at scale=1 with a non-DNP samples count.
    const rows = [
      ...Array.from({ length: 20 }, () =>
        row({
          dnp: true,
          baseline: 18,
          actualValue: 0,
          factors: [{ label: "Heating up", delta: 2 }],
        }),
      ),
      ...Array.from({ length: 6 }, () =>
        row({
          baseline: 18,
          actualValue: 19,
          factors: [{ label: "Heating up", delta: 2 }],
        }),
      ),
    ];
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].samples).toBe(6); // only the 6 non-DNP rows
  });

  it("ignores rows with null actualValue", () => {
    const rows = [
      ...Array.from({ length: 20 }, () =>
        row({
          baseline: 18,
          actualValue: 0,
          factors: [{ label: "Heating up", delta: 2 }],
        }) as ReconciledPropRow,
      ).map((r) => ({ ...r, actualValue: null })),
      ...Array.from({ length: 8 }, () =>
        row({
          baseline: 18,
          actualValue: 19,
          factors: [{ label: "Heating up", delta: 2 }],
        }),
      ),
    ];
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].samples).toBe(8);
  });
});

describe("applyFactorCorrection", () => {
  it("passes the delta through unchanged when no correction exists", () => {
    const result = applyFactorCorrection("Unknown", 1.5, {});
    expect(result.delta).toBe(1.5);
    expect(result.scale).toBe(1);
    expect(result.samples).toBe(0);
  });

  it("scales the delta by the correction factor", () => {
    const corrections = {
      "Heating up": { scale: 0.5, samples: 100, rawScale: 0.5 },
    };
    const result = applyFactorCorrection("Heating up", 2, corrections);
    expect(result.delta).toBe(1);
    expect(result.scale).toBe(0.5);
    expect(result.samples).toBe(100);
  });

  it("still applies a negative scale if one is somehow passed in (legacy/stale data)", () => {
    // The calibrator no longer produces negative scales (floor at 0), but
    // applyFactorCorrection is the dumb pipe at the application step — if
    // it receives a negative scale (e.g., from a stale cached corrections
    // map persisted before the floor was tightened), it still applies it
    // arithmetically. Keeps the function honest about what it does.
    const corrections = {
      "Tough matchup": { scale: -0.25, samples: 200, rawScale: -1 },
    };
    const result = applyFactorCorrection("Tough matchup", 2, corrections);
    expect(result.delta).toBe(-0.5);
  });

  it("handles undefined corrections map", () => {
    const result = applyFactorCorrection("Heating up", 2, undefined);
    expect(result.delta).toBe(2);
    expect(result.scale).toBe(1);
  });
});
