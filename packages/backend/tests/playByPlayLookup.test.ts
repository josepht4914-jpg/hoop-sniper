import prisma from "../src/db";
import { ingestGamePlayByPlay } from "../src/services/ingest/nbaPlayByPlay";

jest.mock("../src/db", () => ({ __esModule: true, default: {
  game: { findUnique: jest.fn() }, team: { findUnique: jest.fn() },
  player: { findMany: jest.fn() }, shot: { findMany: jest.fn(), createMany: jest.fn() },
} }));

const players = prisma.player.findMany as jest.Mock;
const save = prisma.shot.createMany as jest.Mock;
const run = (actions: unknown[]) => ingestGamePlayByPlay("game", {
  fetchImpl: async () => Response.json({ game: { actions } }),
});
const shot = { actionType: "2PT", xLegacy: 0, yLegacy: 0, personId: 17, teamId: 10 };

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
