import { computeWowy, LineupSnapshotInput } from "../../src/services/analytics/wowy";

describe("computeWowy", () => {
  const playerA = "pA";
  const playerB = "pB";

  const snapshots: LineupSnapshotInput[] = [
    // Both A and B on home side
    { gameId: "g1", homePlayers: "pA,pB,pC,pD,pE", awayPlayers: "pF,pG,pH,pI,pJ", homePoints: 12, awayPoints: 8 },
    // A on, B off (home side)
    { gameId: "g1", homePlayers: "pA,pC,pD,pE,pX", awayPlayers: "pF,pG,pH,pI,pJ", homePoints: 5, awayPoints: 7 },
    // A off, B on (home side)
    { gameId: "g1", homePlayers: "pB,pC,pD,pE,pX", awayPlayers: "pF,pG,pH,pI,pJ", homePoints: 6, awayPoints: 6 },
    // Both off
    { gameId: "g1", homePlayers: "pC,pD,pE,pX,pY", awayPlayers: "pF,pG,pH,pI,pJ", homePoints: 3, awayPoints: 5 },
    // Both on (away side)
    { gameId: "g2", homePlayers: "pF,pG,pH,pI,pJ", awayPlayers: "pA,pB,pC,pD,pE", homePoints: 4, awayPoints: 10 },
  ];

  it("should split stints into correct buckets", () => {
    const result = computeWowy(playerA, playerB, snapshots);
    expect(result.bothOn.stints).toBe(2);     // stints 1 and 5
    expect(result.aOnBOff.stints).toBe(1);    // stint 2
    expect(result.aOffBOn.stints).toBe(1);    // stint 3
    expect(result.bothOff.stints).toBe(1);    // stint 4
  });

  it("should compute bothOn team points from player A perspective", () => {
    const result = computeWowy(playerA, playerB, snapshots);
    // Stint 1: A is home → team=12, opp=8
    // Stint 5: A is away → team=10, opp=4
    expect(result.bothOn.teamPoints).toBe(12 + 10);
    expect(result.bothOn.opponentPoints).toBe(8 + 4);
    expect(result.bothOn.netPoints).toBe(22 - 12);
  });

  it("should compute synergy metric", () => {
    const result = computeWowy(playerA, playerB, snapshots);
    const avgIndividual = (result.aOnBOff.netRatingPer100 + result.aOffBOn.netRatingPer100) / 2;
    const expectedSynergy = Math.round((result.bothOn.netRatingPer100 - avgIndividual) * 100) / 100;
    expect(result.synergy).toBe(expectedSynergy);
  });

  it("should handle empty snapshots", () => {
    const result = computeWowy(playerA, playerB, []);
    expect(result.bothOn.stints).toBe(0);
    expect(result.synergy).toBe(0);
    expect(result.sampleSize).toBe(0);
  });

  it("should handle case where neither player appears", () => {
    const result = computeWowy("unknown1", "unknown2", snapshots);
    expect(result.bothOn.stints).toBe(0);
    expect(result.aOnBOff.stints).toBe(0);
    expect(result.aOffBOn.stints).toBe(0);
    // Games without either participant do not count as bench stints.
    expect(result.bothOff.stints).toBe(0);
  });
});
