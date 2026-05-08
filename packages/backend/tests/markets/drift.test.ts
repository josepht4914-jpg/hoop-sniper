import {
  computeDriftSignal,
  DEFAULT_DRIFT_CONFIG,
  DriftInput,
} from "../../src/services/markets/drift";

function baseInput(overrides: Partial<DriftInput> = {}): DriftInput {
  return {
    contractId: "c1",
    platform: "kalshi",
    title: "Thunder beat Wizards",
    openingYesPrice: 0.8,
    currentYesPrice: 0.8,
    ...overrides,
  };
}

describe("computeDriftSignal", () => {
  it("returns pass with zero drift and no ELO anchor", () => {
    const out = computeDriftSignal(baseInput());
    expect(out.signal).toBe("pass");
  });

  it("flags BUY when price dropped far below ELO fair value", () => {
    const out = computeDriftSignal(
      baseInput({ openingYesPrice: 0.8, currentYesPrice: 0.25, eloFairValue: 0.78 }),
    );
    expect(out.signal).toBe("buy");
    expect(out.driftAbs).toBeCloseTo(-0.55, 4);
    expect(out.confidence).toBeGreaterThan(0.5);
  });

  it("flags SELL when price rose far above ELO fair value", () => {
    const out = computeDriftSignal(
      baseInput({ openingYesPrice: 0.3, currentYesPrice: 0.75, eloFairValue: 0.35 }),
    );
    expect(out.signal).toBe("sell");
  });

  it("falls back to favorite-crash heuristic when no ELO anchor", () => {
    const out = computeDriftSignal(
      baseInput({ openingYesPrice: 0.82, currentYesPrice: 0.22 }),
    );
    expect(out.signal).toBe("buy");
  });

  it("returns pass when drift smaller than threshold", () => {
    const out = computeDriftSignal(
      baseInput({ openingYesPrice: 0.6, currentYesPrice: 0.55, eloFairValue: 0.62 }),
    );
    expect(out.signal).toBe("pass");
  });

  it("discounts confidence when team has weak_schedule_inflation", () => {
    const without = computeDriftSignal(
      baseInput({ openingYesPrice: 0.8, currentYesPrice: 0.25, eloFairValue: 0.78 }),
    );
    const withTag = computeDriftSignal(
      baseInput({
        openingYesPrice: 0.8,
        currentYesPrice: 0.25,
        eloFairValue: 0.78,
        teamFormTag: ["weak_schedule_inflation"],
      }),
    );
    expect(withTag.confidence).toBeLessThan(without.confidence);
  });

  it("does not emit negative driftAbs as buy without ELO support", () => {
    // moderate drop, no ELO anchor — should pass (not enough signal)
    const out = computeDriftSignal(
      baseInput({ openingYesPrice: 0.55, currentYesPrice: 0.4 }),
    );
    expect(out.signal).toBe("pass");
  });

  it("driftPct is unbounded and negative when price fell", () => {
    const out = computeDriftSignal(
      baseInput({ openingYesPrice: 0.8, currentYesPrice: 0.4 }),
    );
    expect(out.driftPct).toBeLessThan(0);
  });
});
