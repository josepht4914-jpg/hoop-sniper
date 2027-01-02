import { Prisma } from "@prisma/client";
import prisma from "../src/db";
import { ingestPlayerDefenderMatchups } from "../src/services/ingest/nbaPlayerMatchups";
import { ingestNbaGameOfficials } from "../src/services/ingest/nbaGameOfficials";

const game = { id: "g", externalId: "nbagame_0022400063", date: new Date() };
const denied = new Prisma.PrismaClientInitializationError("quota exceeded", "6", "P1001");
afterEach(() => { jest.restoreAllMocks(); });

test("a defender batch cannot leave one saved pair marking a game complete", async () => {
  jest.spyOn(prisma.game, "findMany").mockResolvedValue([{ ...game, defenderMatchups: [] }] as never);
  jest.spyOn(prisma.player, "findMany").mockResolvedValue([1, 2, 3].map(id => ({
    id: String(id), externalId: "nba_player_" + id,
  })) as never);
  const save = jest.spyOn(prisma.playerDefenderMatchup, "createMany").mockRejectedValue(denied);
  const fetchImpl = async () => Response.json({ boxScoreMatchups: {
    homeTeam: { players: [{ personId: 1, matchups: [2, 3].map(personId => ({
      personId, statistics: { partialPossessions: 7, playerPoints: 3 },
    })) }] },
  } });
  await expect(ingestPlayerDefenderMatchups({ fetchImpl })).rejects.toBe(denied);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0]?.data).toMatchObject([
    { gameId: "g", defenderId: "1", shooterId: "2" },
    { gameId: "g", defenderId: "1", shooterId: "3" },
  ]);
});

test("force-refresh still skips completed games older than the requested window", async () => {
  jest.spyOn(prisma.game, "findMany").mockResolvedValue([{
    ...game, date: new Date(Date.now() - 4 * 86400_000), defenderMatchups: [{ id: "row" }],
  }] as never);
  const fetchImpl = jest.fn();
  const batch = await ingestPlayerDefenderMatchups({ fetchImpl, forceRefreshDays: 1 });
  expect(batch.gamesSkipped).toBe(1);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("an interrupted referee ingest retries the incomplete crew only", async () => {
  const crew = [1, 2, 3].map(officialId => ({ officialId: String(officialId) }));
  jest.spyOn(prisma.game, "findMany").mockResolvedValue([
    { ...game, gameOfficials: crew },
    { ...game, id: "partial", externalId: "nbagame_0022400064", gameOfficials: crew.slice(0, 1) },
  ] as never);
  const fetchImpl = jest.fn().mockResolvedValue(Response.json({ resultSets: [] }));
  await ingestNbaGameOfficials({ fetchImpl });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0][0]).toContain("0022400064");
});
