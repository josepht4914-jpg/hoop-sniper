import {
  getShotAggregation,
  classifyZone,
  pointsForShot,
  ShotInput,
} from "../../src/services/analytics/shotAggregation";

describe("classifyZone", () => {
  it("should classify restricted area shots", () => {
    expect(classifyZone(0, 10)).toBe("Restricted Area");
    expect(classifyZone(20, 20)).toBe("Restricted Area");
  });

  it("should classify paint (non-RA) shots", () => {
    expect(classifyZone(50, 100)).toBe("Paint (Non-RA)");
    expect(classifyZone(-60, 150)).toBe("Paint (Non-RA)");
  });

  it("should classify corner threes", () => {
    expect(classifyZone(230, 50)).toBe("Right Corner 3");
    expect(classifyZone(-230, 50)).toBe("Left Corner 3");
  });

  it("should classify above-break threes", () => {
    expect(classifyZone(0, 300)).toBe("Center 3");
    expect(classifyZone(150, 250)).toBe("Right Wing 3");
    expect(classifyZone(-150, 250)).toBe("Left Wing 3");
  });

  it("should classify mid-range shots", () => {
    expect(classifyZone(120, 150)).toBe("Right Mid-Range");
    expect(classifyZone(-120, 150)).toBe("Left Mid-Range");
    expect(classifyZone(0, 220)).toBe("Center Mid-Range");
  });
});

describe("pointsForShot", () => {
  it("should return 3 for three-point shot types", () => {
    expect(pointsForShot("3PT", true)).toBe(3);
    expect(pointsForShot("Three Pointer", true)).toBe(3);
  });

  it("should return 2 for two-point shots", () => {
    expect(pointsForShot("2PT", true)).toBe(2);
  });

  it("should return 0 for missed shots", () => {
    expect(pointsForShot("3PT", false)).toBe(0);
    expect(pointsForShot("2PT", false)).toBe(0);
  });
});

describe("getShotAggregation", () => {
  const shots: ShotInput[] = [
    { x: 0, y: 10, made: true, shotType: "2PT", shotZone: "Restricted Area" },
    { x: 5, y: 15, made: false, shotType: "2PT", shotZone: "Restricted Area" },
    { x: 10, y: 12, made: true, shotType: "2PT", shotZone: "Restricted Area" },
    { x: 200, y: 250, made: true, shotType: "3PT", shotZone: "Right Wing 3" },
    { x: 210, y: 260, made: false, shotType: "3PT", shotZone: "Right Wing 3" },
  ];

  it("should aggregate by zone", () => {
    const result = getShotAggregation(shots, { mode: "zone", minAttempts: 1 });
    expect(result.mode).toBe("zone");
    if (result.mode === "zone") {
      const ra = result.zones.find((z) => z.zone === "Restricted Area");
      expect(ra).toBeDefined();
      expect(ra!.attempts).toBe(3);
      expect(ra!.makes).toBe(2);
      expect(ra!.fgPct).toBeCloseTo(2 / 3, 4);

      const wing3 = result.zones.find((z) => z.zone === "Right Wing 3");
      expect(wing3).toBeDefined();
      expect(wing3!.attempts).toBe(2);
      expect(wing3!.expectedPoints).toBe(3 / 2); // 3 points from 1 make / 2 attempts
    }
  });

  it("should respect minAttempts filter", () => {
    const result = getShotAggregation(shots, { mode: "zone", minAttempts: 3 });
    if (result.mode === "zone") {
      // Only RA has 3+ attempts
      expect(result.zones.length).toBe(1);
      expect(result.zones[0].zone).toBe("Restricted Area");
    }
  });

  it("should aggregate into hex bins", () => {
    const result = getShotAggregation(shots, { mode: "hex", minAttempts: 1, binSize: 30 });
    expect(result.mode).toBe("hex");
    if (result.mode === "hex") {
      expect(result.bins.length).toBeGreaterThan(0);
      // All bins should have valid structure
      for (const bin of result.bins) {
        expect(bin.attempts).toBeGreaterThanOrEqual(1);
        expect(bin.fgPct).toBeGreaterThanOrEqual(0);
        expect(bin.fgPct).toBeLessThanOrEqual(1);
      }
    }
  });

  it("should handle empty shots array", () => {
    const result = getShotAggregation([], { mode: "zone", minAttempts: 1 });
    if (result.mode === "zone") {
      expect(result.zones).toHaveLength(0);
    }
  });
});
