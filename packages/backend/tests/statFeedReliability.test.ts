import prisma from "../src/db";
import { ingestNbaAdvancedStats } from "../src/services/ingest/nbaAdvancedStats";
import { ingestNbaPlayerStats } from "../src/services/ingest/nbaPlayerStats";

const playerHeaders = ["PLAYER_ID", "GP", "MIN", "PTS", "REB", "AST", "FG_PCT", "FG3_PCT", "FT_PCT", "FG3M"];
const teamHeaders = ["TEAM_ID", "GP", "OFF_RATING", "DEF_RATING", "NET_RATING", "PACE", "TS_PCT"];
const table = (name: string, headers: string[], rowSet: unknown[]) =>
  Response.json({ resultSets: [{ name, headers, rowSet }] });

afterEach(() => { jest.restoreAllMocks(); });

test("an unavailable Base feed and malformed optional usage feed do not leave unhandled rejections", async () => {
  const { results } = await ingestNbaPlayerStats({
    fetchImpl: async (url) => String(url).includes("MeasureType=Advanced")
      ? Response.json(null)
      : new Response(null, { status: 503 }),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(results).toHaveLength(3);
  for (const result of results) {
    expect(result.playersUpdated).toBe(0);
    expect(result.errors[0]).toContain("503");
  }
});

test("malformed or empty tables do not trigger database reads", async () => {
  const teams = jest.spyOn(prisma.team, "findMany").mockResolvedValue([]);
  const players = jest.spyOn(prisma.player, "findMany").mockResolvedValue([]);
  const invalidTeams = await ingestNbaAdvancedStats({
    fetchImpl: async () => table("LeagueDashTeamStats", teamHeaders, [null]),
  });
  const invalidPlayers = await ingestNbaPlayerStats({
    fetchImpl: async () => Response.json({ resultSets: {} }),
  });
  expect(invalidTeams.results.every((r) => r.errors.length === 1)).toBe(true);
  expect(invalidPlayers.results.every((r) => r.errors.length === 1)).toBe(true);
  const empty = await ingestNbaAdvancedStats({
    fetchImpl: async () => table("LeagueDashTeamStats", teamHeaders, []),
  });
  expect(empty.results.every((r) => r.errors.length === 0)).toBe(true);
  expect(teams).not.toHaveBeenCalled();
  expect(players).not.toHaveBeenCalled();
});

test("duplicate dashboard columns never overwrite player or team snapshots", async () => {
  const players = jest.spyOn(prisma.player, "findMany").mockResolvedValue([]);
  const teams = jest.spyOn(prisma.team, "findMany").mockResolvedValue([]);
  const playerStats = await ingestNbaPlayerStats({
    fetchImpl: async () => table("LeagueDashPlayerStats",
      ["PLAYER_ID", "GP", "MIN", "PTS", "PTS", "REB", "AST"], [[1, 5, 25, 0, 23, 6, 4]]),
  });
  const teamStats = await ingestNbaAdvancedStats({
    fetchImpl: async () => table("LeagueDashTeamStats", [...teamHeaders, "PACE"],
      [[1, 10, 108, 110, -2, 98, 0.54, 101]]),
  });
  expect(playerStats.results.every(r => r.errors.length === 1)).toBe(true);
  expect(teamStats.results.every(r => r.errors.length === 1)).toBe(true);
  expect(players).not.toHaveBeenCalled();
  expect(teams).not.toHaveBeenCalled();
});

test("only complete team ratings are stored, including negative net ratings", async () => {
  jest.spyOn(prisma.team, "findMany").mockResolvedValue([{ id: "t", externalId: "nba_1" }] as never);
  const write = jest.spyOn(prisma.teamAdvancedStats, "upsert").mockResolvedValue({} as never);
  const { results } = await ingestNbaAdvancedStats({
    fetchImpl: async () => table("LeagueDashTeamStats", teamHeaders, [
      [1, 10, null, 110, -2, 98],
      [1, 10, 108, " ", -2, 98],
      [1, 10, 108, 110, null, 98],
      [1, 10, 108, 110, -2, "NaN"],
      [1, 0, 108, 110, -2, 98],
      [1, "10", "108", 110, -2, 98.5, ""],
    ]),
  });
  expect(results.every((r) => r.teamsUpdated === 1)).toBe(true);
  expect(write).toHaveBeenCalledTimes(6);
  expect(write.mock.calls[0][0].update).toMatchObject({
    gamesPlayed: 10, offRating: 108, defRating: 110, netRating: -2, pace: 98.5, tsPct: null,
  });
});

test("real zeros survive, blank player stats are skipped, and usage scales exactly once", async () => {
  jest.spyOn(prisma.player, "findMany").mockResolvedValue(
    [1, 2, 3, 4, 5].map((id) => ({ id: String(id), externalId: `nba_player_${id}` })) as never,
  );
  const write = jest.spyOn(prisma.playerStats, "upsert").mockResolvedValue({} as never);
  const { results } = await ingestNbaPlayerStats({
    fetchImpl: async (url) => String(url).includes("MeasureType=Advanced")
      ? table("LeagueDashPlayerStats", ["PLAYER_ID", "USG_PCT"], [
          [1, "0.34"], [2, null], [3, " "], [4, 0], [5, 34],
        ])
      : table("LeagueDashPlayerStats", playerHeaders, [
          [1, 5, 11, " ", 0, 0],
          [1, 5, null, 3, 0, 0],
          [1, 1.2, 18, 4, 2, 2],
          ...[1, 2, 3, 4, 5].map((id) => [id, "5", 11, 0, 0, 0, "", 52, -1, -2]),
        ]),
  });
  expect(results.every((r) => r.playersUpdated === 5)).toBe(true);
  expect(write).toHaveBeenCalledTimes(15);
  const updates = write.mock.calls.slice(0, 5).map(([args]) => args.update);
  expect(updates[0]).toMatchObject({
    gamesPlayed: 5, pointsPerGame: 0, fieldGoalPct: null,
    threePct: null, freeThrowPct: null, threesMadePerGame: null,
  });
  expect(updates.map((u) => u.usagePct)).toEqual([34, null, null, 0, null]);
});
