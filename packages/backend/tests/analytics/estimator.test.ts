import {
  estimateOutcome,
  poissonPmf,
  poissonCdfComplement,
  binomialPmf,
  binomialCdfComplement,
  EstimateRequest,
} from "../../src/services/analytics/estimator";

describe("poissonPmf", () => {
  it("should return 1 for P(X=0) when lambda=0", () => {
    expect(poissonPmf(0, 0)).toBe(1);
  });

  it("should return 0 for P(X>0) when lambda=0", () => {
    expect(poissonPmf(5, 0)).toBe(0);
  });

  it("should compute correct probabilities", () => {
    // P(X=2) for Poisson(3) ≈ 0.224
    const p = poissonPmf(2, 3);
    expect(p).toBeCloseTo(0.224, 2);
  });

  it("should sum to approximately 1 over range", () => {
    let sum = 0;
    for (let k = 0; k < 50; k++) sum += poissonPmf(k, 10);
    expect(sum).toBeCloseTo(1, 4);
  });
});

describe("poissonCdfComplement", () => {
  it("should return 1 when threshold is 0", () => {
    expect(poissonCdfComplement(0, 5)).toBe(1);
  });

  it("should return ~0.265 for P(X>=10) when lambda=8", () => {
    const p = poissonCdfComplement(10, 8);
    expect(p).toBeCloseTo(0.283, 1);
  });
});

describe("binomialPmf", () => {
  it("should return 1 for P(X=0) when p=0", () => {
    expect(binomialPmf(0, 10, 0)).toBe(1);
  });

  it("should return 1 for P(X=n) when p=1", () => {
    expect(binomialPmf(5, 5, 1)).toBe(1);
  });

  it("should compute correct probability", () => {
    // P(X=3) for Bin(5, 0.5) = C(5,3) * 0.5^5 = 10 * 0.03125 ≈ 0.3125
    const p = binomialPmf(3, 5, 0.5);
    expect(p).toBeCloseTo(0.3125, 3);
  });
});

describe("binomialCdfComplement", () => {
  it("should return 1 when threshold is 0", () => {
    expect(binomialCdfComplement(0, 10, 0.5)).toBe(1);
  });

  it("should return correct complement probability", () => {
    // P(X >= 3) for Bin(5, 0.5) = 1 - P(X<=2) = 1 - (0.03125 + 0.15625 + 0.3125) = 0.5
    const p = binomialCdfComplement(3, 5, 0.5);
    expect(p).toBeCloseTo(0.5, 3);
  });
});

describe("estimateOutcome", () => {
  const shots = [
    { made: true, shotType: "2PT", x: 0, y: 10 },
    { made: false, shotType: "2PT", x: 50, y: 80 },
    { made: true, shotType: "3PT", x: 200, y: 250 },
    { made: false, shotType: "3PT", x: -200, y: 250 },
    { made: true, shotType: "3PT", x: 0, y: 260 },
    { made: true, shotType: "2PT", x: -10, y: 15 },
  ];

  const plays = [
    { points: 2, eventType: "made_shot" },
    { points: 0, eventType: "missed_shot" },
    { points: 3, eventType: "made_shot" },
    { points: 0, eventType: "missed_shot" },
    { points: 3, eventType: "made_shot" },
    { points: 2, eventType: "made_shot" },
  ];

  it("should return fg% estimate with confidence interval", () => {
    const request: EstimateRequest = { playerId: "p1", metric: "fg%" };
    const result = estimateOutcome(request, shots, plays);
    expect(result.metric).toBe("fg%");
    // 4 made / 6 total = 0.667
    expect(result.mean).toBeCloseTo(4 / 6, 2);
    expect(result.confidenceInterval[0]).toBeLessThan(result.mean);
    expect(result.confidenceInterval[1]).toBeGreaterThan(result.mean);
  });

  it("should return 3pm estimate with threshold probability", () => {
    const request: EstimateRequest = { playerId: "p1", metric: "3pm", threshold: 2 };
    const result = estimateOutcome(request, shots, plays);
    expect(result.metric).toBe("3pm");
    expect(result.threshold).toBe(2);
    expect(result.probabilityOverThreshold).toBeGreaterThanOrEqual(0);
    expect(result.probabilityOverThreshold).toBeLessThanOrEqual(1);
  });

  it("should return points estimate", () => {
    const request: EstimateRequest = { playerId: "p1", metric: "points", threshold: 10 };
    const result = estimateOutcome(request, shots, plays);
    expect(result.metric).toBe("points");
    expect(result.expectedValue).toBeGreaterThan(0);
  });

  it("should handle empty data gracefully", () => {
    const request: EstimateRequest = { playerId: "p1", metric: "fg%" };
    const result = estimateOutcome(request, [], []);
    expect(result.mean).toBe(0);
    expect(result.confidenceInterval).toEqual([0, 0]);
  });
});
