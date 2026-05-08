import { aggregateMatchup, ContestedShotInput } from "../../src/services/analytics/matchup";

describe("aggregateMatchup", () => {
  const shots: ContestedShotInput[] = [
    { made: true, shotType: "2PT", shotZone: "Restricted Area", shotDistance: 3, x: 10, y: 10 },
    { made: false, shotType: "2PT", shotZone: "Restricted Area", shotDistance: 4, x: 15, y: 15 },
    { made: true, shotType: "3PT", shotZone: "Right Wing 3", shotDistance: 24, x: 200, y: 250 },
    { made: false, shotType: "3PT", shotZone: "Left Corner 3", shotDistance: 22, x: -230, y: 50 },
    { made: true, shotType: "2PT", shotZone: "Mid-Range", shotDistance: 15, x: 100, y: 150 },
  ];

  it("should compute overall contested stats", () => {
    const result = aggregateMatchup("off1", "def1", shots);
    expect(result.totalContestedShots).toBe(5);
    expect(result.contestedMakes).toBe(3);
    expect(result.contestedFgPct).toBeCloseTo(0.6, 4);
  });

  it("should compute points scored correctly", () => {
    const result = aggregateMatchup("off1", "def1", shots);
    // 2 + 0 + 3 + 0 + 2 = 7
    expect(result.pointsScored).toBe(7);
    expect(result.pointsPerShot).toBeCloseTo(1.4, 4);
  });

  it("should produce zone breakdown", () => {
    const result = aggregateMatchup("off1", "def1", shots);
    expect(result.zoneBreakdown.length).toBeGreaterThan(0);
    const ra = result.zoneBreakdown.find((z) => z.zone === "Restricted Area");
    expect(ra).toBeDefined();
    expect(ra!.attempts).toBe(2);
    expect(ra!.makes).toBe(1);
  });

  it("should produce shot type distribution", () => {
    const result = aggregateMatchup("off1", "def1", shots);
    expect(result.shotTypeDistribution["2PT"]).toBe(3);
    expect(result.shotTypeDistribution["3PT"]).toBe(2);
  });

  it("should handle empty shots", () => {
    const result = aggregateMatchup("off1", "def1", []);
    expect(result.totalContestedShots).toBe(0);
    expect(result.contestedFgPct).toBe(0);
    expect(result.pointsScored).toBe(0);
  });
});
