import { consistentGameQuotes } from "../../src/services/lines/standardGameMarkets";
import {
  applyContextFactorsToProjections,
  finalizePlayerMarkets,
  projectAllStats,
  twoWayProp,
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

it("requires a matching second side before saving a directional offer for both leans", () => {
  const first = { market: "player_points", line: 20, book: "A", side: "over",
    playerName: "Sample", playerId: "P", gameTag: "BOS-DAL", fetchedAt: "2026-05-01T02:00:00Z" } as const;
  const other = { ...first, side: "under" } as const;
  expect(twoWayProp(first, [first, other])).toBe(true);
  expect(twoWayProp(first, [first])).toBe(false);
  for (const bad of [{ line: 21 }, { book: "B" }, { playerId: "Q" }, { isAlternate: true },
    { fetchedAt: "2026-05-01T02:01:00Z" }]) {
    expect(twoWayProp(first, [{ ...other, ...bad }])).toBe(false);
  }
});

describe("finalizePlayerMarkets", () => {
  it("counts a book only once across spelling variants and keeps its movement", () => {
    const p = stat("points", 20, 24.5);
    p.bookLine!.book = "FanDuel";
    p.bookLines = [{ book: "FanDuel", line: 24.5 }, { book: " Fanduel ", line: 24.5 }];
    finalizePlayerMarkets([p], new Map([["points", { value: 23.5, book: "fanduel", capturedAt: new Date() }]]));
    expect(p.mid).toBe(20);
    expect(p.marketSignal).toMatchObject({ bookCount: 1, movementDelta: 1 });
  });

  it("uses the final adjusted mid for a model-only lean", () => {
    const p = stat("points", 18, 22);
    p.baseline = 20;
    p.leaning = "over";
    delete p.bookLine;
    delete p.bookLines;
    finalizePlayerMarkets([p]);
    expect(p.leaning).toBe("under");
  });

  it("recomputes a model-only PRA lean from the final component sum", () => {
    const pra = stat("pra", 33, 30);
    pra.baseline = 30;
    pra.leaning = "over";
    delete pra.bookLine;
    delete pra.bookLines;
    finalizePlayerMarkets([stat("points", 17, 17), stat("rebounds", 6, 6), stat("assists", 4, 4), pra]);
    expect(pra.mid).toBe(27);
    expect(pra.leaning).toBe("under");
  });

  it("enforces the market limit after rounding low-volume stats", () => {
    for (const line of [0.1, 1.5]) {
      const threes = stat("threes", 0.5, line);
      finalizePlayerMarkets([threes]);
      expect(threes.mid).toBe(0.5);
      expect(threes.rawMid).toBeUndefined();
    }
  });

  it.each([
    [15.5, 22.5],
    [4.5, 1.5],
  ])("does not push an already capped %s projection past its limit", (mid, line) => {
    const pts = stat("points", mid, line);
    pts.baseline = 10;
    pts.factors.push({ label: "Cumulative cap applied", delta: 0, detail: "" });
    finalizePlayerMarkets([pts]);
    expect(pts.mid).toBe(mid);
    expect(pts.rawMid).toBeUndefined();
    expect(pts.factors).toHaveLength(1);
  });

  it.each([
    [4, 29, 40, 29.3],
    [4, 11, 4, 10.7],
    [6, 28, 40, 28.2],
    [6, 12, 4, 11.8],
    [4, 30, 40, 30], // A fifth term would tighten the cap past the unanchored mid.
  ])("limits the anchor after %i material factors at %s, retaining ranges and PRA", (count, mid, line, expected) => {
    const pts = stat("points", mid, line);
    pts.baseline = 20;
    pts.factors = Array.from({ length: count }, () =>
      ({ label: "Factor", delta: (mid - pts.baseline) / count, detail: "" }));
    const pra = stat("pra", mid + 10, 24);
    finalizePlayerMarkets([pts, stat("rebounds", 6, 6), stat("assists", 4, 4), pra]);
    expect(pts.mid).toBe(expected);
    expect(pts.low).toBeCloseTo(expected - 2);
    expect(pts.high).toBeCloseTo(expected + 2);
    expect(pts.rawMid).toBe(expected === mid ? undefined : mid);
    expect(pts.factors.reduce((sum, f) => sum + f.delta, pts.baseline)).toBeCloseTo(expected);
    expect(pra.mid).toBeCloseTo(expected + 10);
    expect(pra.low).toBeCloseTo(expected + 4);
    expect(pra.high).toBeCloseTo(expected + 16);
    expect(pra.factors).toHaveLength(count + Number(mid !== expected));
  });

  it("classifies the actual capped edge against the selected book", () => {
    const pts = stat("points", 29, 29.5);
    pts.baseline = 20;
    pts.bookLines![1].line = 50.5;
    pts.factors = Array.from({ length: 4 }, () => ({ label: "Factor", delta: 2.25, detail: "" }));
    finalizePlayerMarkets([pts]);
    expect(pts).toMatchObject({ rawMid: 29, mid: 29.3, leaning: "neutral" });
    expect(pts.factors.at(-1)).toMatchObject({ label: "Market median anchor", delta: 0.3 });
  });

  it("carries return and blowout risk through the joint minutes adjustment and PRA", () => {
    const pts = stat("points", 20, 20);
    const pra = stat("pra", 30, 30);
    const projections = [pts, stat("rebounds", 6, 6), stat("assists", 4, 4), pra];
    applyContextFactorsToProjections(projections, null, {
      schedule: null, refereeCrew: null, injuryReturn: { gamesBack: 1, stintLengthGames: 5 },
      opponentDefRatingDelta: null, opponentTeamId: null, paceSurplus: false,
      careerVsOpponentDelta: null, foulTroubleHistory: null, projectedAbsMargin: 25,
      projectedSignedMargin: 25, isPlayoffGame: false,
    }, {
      baselinePpg: 20, reboundsPerGame: 6, assistsPerGame: 4, minutesPerGame: 30, seasonMinutesPerGame: 30,
    });
    finalizePlayerMarkets(projections);
    expect(pts.factors.some(f => f.label.startsWith("Minutes cap"))).toBe(true);
    expect(pts.risk).toMatchObject({ injuryReturn: true, blowoutReduction: 1.7 });
    expect(pra.risk?.injuryReturn).toBe(true);
    expect(pra.risk?.blowoutReduction).toBeCloseTo(2.7);
  });

  it("records variability as a range change without applying a directional penalty", () => {
    const calculate = (cvL10: number) => projectAllStats({
      baselinePpg: 20, recent: { points: { cvL10 } },
    } as Parameters<typeof projectAllStats>[0], {}, undefined, null)[0];
    const ordinary = calculate(0.2);
    const variable = calculate(0.5);
    expect(variable.risk?.variabilityWidening).toBeCloseTo(3);
    expect(variable.mid).toBe(ordinary.mid);
    expect(variable.high - ordinary.high).toBeCloseTo(3);
  });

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

it("saves only a matching pair of directional totals, without one-sided odds", () => {
  const over = { book: "A", line: 221.5, side: "over", market: "total",
    oddsAmerican: -110, fetchedAt: "2026-05-01T02:00:00Z" } as const;
  const under = { ...over, side: "under" } as const;
  expect(consistentGameQuotes([over], "total", "BOS", "NYK")).toEqual([]);
  expect(consistentGameQuotes([over, { ...under, line: 222 }], "total", "BOS", "NYK")).toEqual([]);
  const [both] = consistentGameQuotes([under, over], "total", "BOS", "NYK");
  expect(both.line).toBe(221.5);
  expect(both.side).toBeUndefined();
  expect(both.oddsAmerican).toBeUndefined();
});
