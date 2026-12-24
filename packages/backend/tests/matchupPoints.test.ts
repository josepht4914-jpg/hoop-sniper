import { toMatchupResult } from "../src/services/ingest/nbaSeasonMatchup";

const aggregate = {
  gamesPlayed: 2, matchupMinutes: 12.58, partialPoss: 64.5, playerPoints: 14, teamPoints: 72,
  fgm: 4, fga: 6, fgPct: 4 / 6, fg3m: 3, fg3a: 5, fg3Pct: 0.6, assists: 3, turnovers: 5, blocks: 0,
};

it("keeps free throws in tracked scoring but out of field-goal zones and points per shot", () => {
  const result = toMatchupResult("scorer", "guard", aggregate);
  expect(result.trackedPoints).toBe(14);
  expect(result.pointsScored).toBe(11);
  expect(result.zoneBreakdown.reduce((sum, z) => sum + z.pointsScored, 0)).toBe(11);
  expect(result.pointsPerShot).toBeCloseTo(11 / 6);
});

it("preserves free-throw-only matches without inventing a field-goal attempt", () => {
  const result = toMatchupResult("scorer", "guard", {
    ...aggregate, playerPoints: 2, fga: 0, fgm: 0, fg3a: 0, fg3m: 0, fgPct: 0, fg3Pct: 0,
  });
  expect(result.trackedPoints).toBe(2);
  expect(result.totalContestedShots).toBe(0);
  expect(result.zoneBreakdown).toEqual([]);
  expect(Number.isFinite(result.pointsPerShot)).toBe(true);
});
