import {
  finalizePlayerMarkets,
  projectAllStats,
  type StatProjection,
} from "../../src/services/analytics/matchupAnalyzer";

function stat(stat: StatProjection["stat"], mid: number, line: number): StatProjection {
  return {
    stat, mid, baseline: mid, low: Math.max(0, mid - 2), high: mid + 2,
    leaning: "under", factors: [],
    bookLine: { book: "A", value: line, capturedAt: "2026-05-01T02:00:00Z" },
    bookLines: [{ book: "A", line }, { book: "B", line }],
  };
}

describe("finalizePlayerMarkets", () => {
  it("adjusts components once and computes PRA from the final projections", () => {
    const pts = stat("points", 20, 24);
    const reb = stat("rebounds", 6, 6);
    const ast = stat("assists", 4, 6);
    const pra = stat("pra", 30, 24);
    finalizePlayerMarkets([pts, reb, ast, pra]);
    expect(pts.mid).toBe(20.6);
    expect(ast.mid).toBe(4.3);
    expect(pra.rawMid).toBe(30);
    expect(pra.mid).toBe(30.9);
    expect(pra.low).toBeCloseTo(pts.low + reb.low + ast.low);
    expect(pra.high).toBeCloseTo(pts.high + reb.high + ast.high);
    expect(pra.factors.map((f) => f.label)).toEqual([
      "Points · Market median anchor", "Assists · Market median anchor",
    ]);
    expect(pra.leaning).toBe("over");
  });

  it("keeps a low-volume player's lower bound nonnegative", () => {
    const threes = stat("threes", 1.5, 0.5);
    finalizePlayerMarkets([threes]);
    expect(threes.mid).toBeLessThan(1.5);
    expect(threes.low).toBe(0);
  });

  it("uses the final side for expert and movement agreement, excluding passes", () => {
    const pts = stat("points", 20, 19.6);
    const reb = stat("rebounds", 6, 4);
    const first = { value: 3, book: "A", capturedAt: new Date() };
    const expert = { agreeCount: 3, disagreeCount: 1, agreeConfidence: 2, topRationale: null };
    finalizePlayerMarkets([pts, reb],
      new Map([["points", first], ["rebounds", first]]),
      new Map([["points", expert], ["rebounds", expert]]),
    );
    expect(pts.leaning).toBe("neutral");
    expect(pts.marketSignal?.sharpAgreement).toBeNull();
    expect(pts.marketSignal?.expertAgree).toBeUndefined();
    expect(reb.leaning).toBe("over");
    expect(reb.marketSignal?.sharpAgreement).toBe(true);
    expect(reb.marketSignal?.expertAgree).toBe(3);
  });
});

it("empty calibration leaves the uncorrected points projection unchanged", () => {
  const player = {
    baselinePpg: 20, ppgLast7: 20, ppgLast3: 10,
    recent: { points: { last3Mean: 10, last7Mean: 20, cvL10: 0 } },
  } as Parameters<typeof projectAllStats>[0];
  const original = projectAllStats(player, {}, undefined, null);
  expect(original[0].factors.length).toBeGreaterThan(0);
  expect(projectAllStats(player, {}, undefined, null, { factorCorrections: {} })).toEqual(original);
});

it("preserves the points adjustment cap when a correction amplifies a factor", () => {
  const player = {
    baselinePpg: 20,
    recent: { points: { cvL10: 0 } },
  } as Parameters<typeof projectAllStats>[0];
  const [points] = projectAllStats(player, {}, undefined, 10, {
    factorCorrections: {
      "points::Fast-paced matchup": { scale: 2, samples: 30, rawScale: 2 },
    },
  });
  // A +2 pace effect amplified to +4 must still respect 18% of 20.
  expect(points.mid).toBe(23.6);
  expect(points.low).toBe(19.4);
  expect(points.high).toBe(27.8);
});
