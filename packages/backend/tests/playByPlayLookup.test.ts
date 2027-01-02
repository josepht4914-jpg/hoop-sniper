import prisma from "../src/db";
import { Prisma } from "@prisma/client";
import { backfillMissingPlayByPlay, ingestGamePlayByPlay } from "../src/services/ingest/nbaPlayByPlay";

jest.mock("../src/db", () => ({ __esModule: true, default: {
  game: { findUnique: jest.fn(), findMany: jest.fn(), fields: { awayScore: "away" } }, team: { findUnique: jest.fn() },
  player: { findMany: jest.fn() }, shot: { findMany: jest.fn(), createMany: jest.fn() },
} }));

const players = prisma.player.findMany as jest.Mock;
const save = prisma.shot.createMany as jest.Mock;
const run = (actions: unknown[]) => ingestGamePlayByPlay("game", {
  fetchImpl: async () => Response.json({ game: { actions } }),
});
const shot = { shotResult: "Missed", actionType: "2PT", xLegacy: 0, yLegacy: 0, personId: 17, teamId: 10 };

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.game.findUnique as jest.Mock).mockResolvedValue({
    id: "game", externalId: "nbagame_0022400063", homeTeamId: "h", awayTeamId: "a",
  });
  (prisma.team.findUnique as jest.Mock).mockImplementation(async ({ where }) => ({
    id: where.id, externalId: where.id === "h" ? "nba_10" : "nba_20",
  }));
  (prisma.shot.findMany as jest.Mock).mockResolvedValue([{ externalId: "nba_shot_0022400063_8" }]);
  players.mockResolvedValue([
    { id: "first", externalId: "nba_player_17", teamId: "a" },
    { id: "second", externalId: "nba_player_25", teamId: null },
  ]);
  save.mockResolvedValue({ count: 2 });
});

test("fetches each eligible shooter once, preserving shot order, team fallback and skip counts", async () => {
  const result = await run([
    { ...shot, actionNumber: 1, shotResult: "Made" },
    { ...shot, actionNumber: 2, actionType: "3pt", teamId: undefined },
    { ...shot, actionNumber: 3, personId: 42, actionType: "Foul" },
    { ...shot, actionNumber: 4, personId: 50, xLegacy: undefined },
    { ...shot, actionNumber: 5, personId: 25, teamId: undefined },
    { ...shot, actionNumber: 6, personId: 99 },
    { ...shot, actionNumber: 7, personId: undefined },
    { ...shot, actionNumber: 8, personId: 25 },
  ]);
  expect(players).toHaveBeenCalledTimes(1);
  expect(players).toHaveBeenCalledWith({
    where: { externalId: { in: ["nba_player_17", "nba_player_25", "nba_player_99"] } },
    select: { id: true, externalId: true, teamId: true },
  });
  expect(result).toMatchObject({
    actionsSeen: 8, shotsFetched: 7, shotsWritten: 2, shotsSkipped: 4,
    skipReasons: { noCoords: 1, unknownPlayer: 2, unknownTeam: 1 },
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0]).toMatchObject({
    skipDuplicates: true, data: [
      { externalId: "nba_shot_0022400063_1", playerId: "first", teamId: "h", made: true, shotType: "2PT Field Goal" },
      { externalId: "nba_shot_0022400063_2", playerId: "first", teamId: "a", made: false, shotType: "3PT Field Goal" },
    ],
  });
});

test("skips the player query when no shot has both coordinates and an NBA person ID", async () => {
  const result = await run([{ ...shot, actionType: "Foul" }, { ...shot, yLegacy: null }, { ...shot, personId: undefined }]);
  expect(result).toMatchObject({ shotsFetched: 2, shotsSkipped: 2, shotsWritten: 0 });
  expect(players).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

test("rejects unknown clubs, trades outside the matchup and incomplete attempts", async () => {
  players.mockResolvedValue([{ id: "first", externalId: "nba_player_17", teamId: "traded" }]);
  const result = await run([
    { ...shot, actionNumber: 1, teamId: undefined },
    { ...shot, actionNumber: 2, teamId: 30 },
    { ...shot, actionNumber: 3, shotResult: undefined },
    { ...shot, actionNumber: 29, shotResult: 1 },
    { ...shot, actionNumber: 4, shotValue: 3 },
    { ...shot, actionNumber: 5, teamId: 10 },
  ]);
  expect(result.skipReasons).toMatchObject({ unknownTeam: 2, invalidShot: 3 });
  expect(save.mock.calls[0][0].data).toMatchObject([{ teamId: "h", made: false }]);
});

test("a swapped game response never reaches the roster or shot tables", async () => {
  await expect(ingestGamePlayByPlay("game", {
    fetchImpl: async () => Response.json({ game: { gameId: "0022400064", actions: [shot] } }),
  })).rejects.toThrow(/different game/);
  expect(players).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

test("filters gaps in SQL and stops at the first database denial", async () => {
  const list = prisma.game.findMany as jest.Mock;
  list.mockResolvedValue([{ id: "1" }, { id: "2" }]);
  const denied = new Prisma.PrismaClientInitializationError("quota exceeded", "6", "P1001");
  (prisma.game.findUnique as jest.Mock).mockRejectedValueOnce(denied);
  await expect(backfillMissingPlayByPlay(prisma, { maxGames: 2, intervalMs: 0 })).rejects.toBe(denied);
  expect(list.mock.calls[0][0]).toMatchObject({ where: { shots: { none: {} } }, take: 2, select: { id: true } });
  expect(prisma.game.findUnique).toHaveBeenCalledTimes(1);
});
