import { computeOnOff, LineupSnapshotInput } from "../../src/services/analytics/onoff";

describe("computeOnOff", () => {
  const playerA = "playerA";

  const snapshots: LineupSnapshotInput[] = [
    // playerA is on home side, home scores 10, away scores 5
    { gameId: "g1", homePlayers: "playerA,playerB,playerC,playerD,playerE", awayPlayers: "playerF,playerG,playerH,playerI,playerJ", homePoints: 10, awayPoints: 5 },
    // playerA is on home side, home scores 3, away scores 8
    { gameId: "g1", homePlayers: "playerA,playerB,playerC,playerD,playerE", awayPlayers: "playerF,playerG,playerH,playerI,playerJ", homePoints: 3, awayPoints: 8 },
    // playerA is OFF court (benched), home scores 6, away scores 4
    { gameId: "g1", homePlayers: "playerB,playerC,playerD,playerE,playerX", awayPlayers: "playerF,playerG,playerH,playerI,playerJ", homePoints: 6, awayPoints: 4 },
    // playerA is on away side, home scores 4, away scores 9
    { gameId: "g2", homePlayers: "playerF,playerG,playerH,playerI,playerJ", awayPlayers: "playerA,playerB,playerC,playerD,playerE", homePoints: 4, awayPoints: 9 },
  ];

  it("should compute on/off with correct stint counts", () => {
    const result = computeOnOff(playerA, snapshots);
    // playerA on court in stints 1, 2, 4 (3 stints on)
    expect(result.on.stints).toBe(3);
    // playerA off court in stint 3 (1 stint off)
    expect(result.off.stints).toBe(1);
  });

  it("should compute on-court team/opponent points correctly", () => {
    const result = computeOnOff(playerA, snapshots);
    // Stint 1: home side → team=10, opp=5
    // Stint 2: home side → team=3, opp=8
    // Stint 4: away side → team=9, opp=4
    expect(result.on.teamPoints).toBe(10 + 3 + 9);
    expect(result.on.opponentPoints).toBe(5 + 8 + 4);
  });

  it("should compute net points and per-100 rating", () => {
    const result = computeOnOff(playerA, snapshots);
    const expectedNetOn = (10 + 3 + 9) - (5 + 8 + 4); // 22 - 17 = 5
    expect(result.on.netPoints).toBe(expectedNetOn);
    // rating = (5 / 3) * 100 = 166.67
    expect(result.on.netRatingPer100).toBeCloseTo(166.67, 1);
  });

  it("should compute delta (on - off)", () => {
    const result = computeOnOff(playerA, snapshots);
    expect(result.delta).toBe(
      Math.round((result.on.netRatingPer100 - result.off.netRatingPer100) * 100) / 100,
    );
  });

  it("should handle player never on court", () => {
    const result = computeOnOff("unknownPlayer", snapshots);
    expect(result.on.stints).toBe(0);
    expect(result.on.teamPoints).toBe(0);
    // No appearance means no game-specific team assignment.
    expect(result.off.stints).toBe(0);
  });

  it("should handle empty snapshots", () => {
    const result = computeOnOff(playerA, []);
    expect(result.on.stints).toBe(0);
    expect(result.off.stints).toBe(0);
    expect(result.delta).toBe(0);
    expect(result.sampleSize).toBe(0);
  });
});
