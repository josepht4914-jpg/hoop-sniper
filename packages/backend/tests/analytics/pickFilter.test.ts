import { passesHighConvictionGate } from "../../src/services/social/pickSelector";

describe("passesHighConvictionGate", () => {
  it("rejects picks with fewer than the minimum logged games", () => {
    const result = passesHighConvictionGate({
      tier: "strong",
      side: "over",
      factors: [{ delta: 5 }],
      loggedGameCount: 3, // below the 5-game floor
    });
    expect(result).toBe(false);
  });

  it("lets strong-tier picks through with a single factor (large raw edge)", () => {
    const result = passesHighConvictionGate({
      tier: "strong",
      side: "over",
      factors: [{ delta: 1.0 }],
      loggedGameCount: 8,
    });
    expect(result).toBe(true);
  });

  it("rejects moderate picks with only one agreeing factor", () => {
    // Single "Heating up" factor at +2.0 is the kind of edge that
    // looks attractive but historically reverts hard. We require at
    // least 2 confirming factors before posting.
    const result = passesHighConvictionGate({
      tier: "moderate",
      side: "over",
      factors: [{ delta: 2.0 }, { delta: 0.1 }, { delta: -0.2 }],
      loggedGameCount: 8,
    });
    expect(result).toBe(false);
  });

  it("accepts moderate picks with two agreeing factors above the floor", () => {
    // "Minutes lift +1.8" + "Favorable matchup +1.2" — two real
    // signals pushing the same direction. Survives the gate.
    const result = passesHighConvictionGate({
      tier: "moderate",
      side: "over",
      factors: [
        { delta: 1.8 },
        { delta: 1.2 },
        { delta: -0.3 },
      ],
      loggedGameCount: 8,
    });
    expect(result).toBe(true);
  });

  it("doesn't count factors below the noise floor toward agreement", () => {
    // Three +0.4 factors look like agreement but each is below the
    // 0.5 floor — they're rounding error, not signal.
    const result = passesHighConvictionGate({
      tier: "moderate",
      side: "over",
      factors: [{ delta: 0.4 }, { delta: 0.4 }, { delta: 0.4 }],
      loggedGameCount: 8,
    });
    expect(result).toBe(false);
  });

  it("doesn't count wrong-signed factors toward agreement", () => {
    // The pick leans OVER but the factors are pulling UNDER. Must reject.
    const result = passesHighConvictionGate({
      tier: "moderate",
      side: "over",
      factors: [{ delta: -1.5 }, { delta: -0.8 }],
      loggedGameCount: 8,
    });
    expect(result).toBe(false);
  });

  it("evaluates direction symmetrically for under-leaning picks", () => {
    const result = passesHighConvictionGate({
      tier: "moderate",
      side: "under",
      factors: [{ delta: -1.5 }, { delta: -0.8 }],
      loggedGameCount: 8,
    });
    expect(result).toBe(true);
  });

  it("rejects lean-tier picks even when the side matches if only one factor agrees", () => {
    const result = passesHighConvictionGate({
      tier: "lean",
      side: "over",
      factors: [{ delta: 1.0 }, { delta: 0.2 }],
      loggedGameCount: 8,
    });
    expect(result).toBe(false);
  });
});
