import type { PrismaClient } from "@prisma/client";
import prisma from "../src/db";
import { buildServer } from "../src/server";
import { isEloFinal } from "../src/services/analytics/eloEngine";
import { loadZoneTendencies, summarizeContributorShots } from "../src/services/analytics/matchupAnalyzer";
import { getFactorCorrections, _resetFactorCorrectionsCache, reconcilePlayerPropPredictions } from "../src/services/analytics/playerPropCalibration";
import { recomputeTeamScheduleContext } from "../src/services/analytics/scheduleContext";
import { ingestNbaInjuries } from "../src/services/ingest/nbaInjuries";
import * as lines from "../src/services/lines/sportsbookLines";

const app = buildServer();
const homeTeam = { id: "a", name: "Knicks", abbreviation: "NYK" };
const awayTeam = { id: "b", name: "Nets", abbreviation: "BKN" };
const date = new Date("2026-12-23T01:00:00Z");

afterEach(() => {
  _resetFactorCorrectionsCache();
  jest.restoreAllMocks();
});
afterAll(async () => { await app.close(); });

test("team history does not fetch scoreboards until click, then only loads the correct Eastern date", async () => {
  const fetch = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({
    events: [
      { date, id: "4321", competitions: [{ competitors: [
        { team: { abbreviation: "NY" }, homeAway: "home" },
        { team: { abbreviation: "BKN" }, homeAway: "away" },
      ] }] },
    ],
  }));
  jest.spyOn(prisma.team, "findUnique").mockResolvedValue(homeTeam as never);
  jest.spyOn(prisma.eloRating, "findUnique").mockResolvedValue(null);
  jest.spyOn(prisma.eloHistory, "findMany").mockResolvedValue([{
    gameId: "g1", gameDate: date, delta: 3, marginOfVictory: 5, isHome: true,
    opponentRating: 1500, preRating: 1500, postRating: 1503, won: true,
  }] as never);
  jest.spyOn(prisma.game, "findMany").mockResolvedValue([{ id: "g1", homeTeam, awayTeam, homeScore: 105, awayScore: 100 }] as never);
  jest.spyOn(prisma.game, "findUnique").mockResolvedValue({ date, homeTeam, awayTeam } as never);
  const history = await app.inject({ url: "/api/elo/a/history" });
  expect(history.statusCode).toBe(200);
  expect(fetch).not.toHaveBeenCalled();
  const [item] = history.json().data.history;
  expect(item.espnUrl).toMatch(/date\/20261222$/);
  const lookup = await app.inject({ url: "/api" + item.espnLookup });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toMatch(/dates=20261222$/);
  expect(lookup.headers.location).toBe("https://www.espn.com/nba/game/_/gameId/4321");
});

test("concurrent empty schedule visits share one date probe instead of walking seven days", async () => {
  jest.spyOn(lines, "fetchUnderdogNba").mockResolvedValue([] as never);
  const slate = jest.spyOn(prisma.game, "findMany").mockImplementation((async () => {
    await new Promise(resolve => setImmediate(resolve));
    return [];
  }) as never);
  const next = jest.spyOn(prisma.game, "findFirst").mockResolvedValue(null);
  const responses = await Promise.all([1, 2, 3].map(() =>
    app.inject({ url: "/api/games/upcoming?limit=31" }),
  ));
  for (const res of responses) expect(res.json().data).toEqual([]);
  expect(slate).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledTimes(1);
});

test("a failed slate may immediately retry", async () => {
  jest.spyOn(lines, "fetchUnderdogNba").mockResolvedValue([] as never);
  const slate = jest.spyOn(prisma.game, "findMany").mockRejectedValueOnce(Error("outage")).mockResolvedValue([]);
  jest.spyOn(prisma.game, "findFirst").mockResolvedValue(null);
  const request = () => app.inject({ url: "/api/games/upcoming?limit=32" });
  expect((await request()).statusCode).toBe(500);
  expect((await request()).json().data).toEqual([]);
  expect(slate).toHaveBeenCalledTimes(2);
});

test("zone aggregation counts actual points per attempt even when make rates differ by shot type", async () => {
  const groupBy = jest.fn().mockResolvedValue([
    { shotZone: "Corner", made: true, shotType: "3pt", _count: { _all: 30 } },
    { shotZone: "Corner", made: false, shotType: "2pt", _count: { _all: 10 } },
    { shotZone: null, made: true, shotType: "2pt", _count: { _all: 10 } },
  ]);
  const buckets = await loadZoneTendencies({ shot: { groupBy } } as unknown as PrismaClient, { teamId: "a" });
  expect(buckets).toEqual([
    { zone: "Corner", attempts: 40, made: 30, fgPct: 0.75, ePts: 2.25, share: 0.8 },
    { zone: "Unknown", attempts: 10, made: 10, fgPct: 1, ePts: 2, share: 0.2 },
  ]);
});

test("exhibition, partial and tied scores cannot trigger a permanent Elo backlog", () => {
  const final = { externalId: "nbagame_002abcdef", homeScore: 112, awayScore: 104 };
  expect(isEloFinal(final)).toBe(true);
  for (const externalId of ["nbagame_001abcd", "nbagame_003abcd"]) {
    expect(isEloFinal({ ...final, externalId })).toBe(false);
  }
  for (const awayScore of [0, 49, 112, null]) expect(isEloFinal({ ...final, awayScore })).toBe(false);
});

test("one schedule read feeds two team contexts per game using bound values", async () => {
  const games = [
    { id: "g1", date, homeTeamId: "a", awayTeamId: "b" },
    { id: "g2", date: new Date(+date + 86400000), homeTeamId: "b", awayTeamId: "a" },
  ];
  const findMany = jest.fn().mockResolvedValue(games);
  const execute = jest.fn().mockResolvedValue(4);
  const client = {
    team: { findMany: async () => [homeTeam, awayTeam] }, game: { findMany }, $executeRaw: execute,
  } as unknown as PrismaClient;
  expect(await recomputeTeamScheduleContext(client, { sinceDate: date })).toEqual({ teamsProcessed: 2, rowsWritten: 4 });
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
  const values = execute.mock.calls[0][1].values;
  expect(values.slice(0, 3)).toEqual(["g1", "a", 99]);
  expect(values.slice(8, 11)).toEqual(["g2", "a", 0]);
  expect(values.slice(16, 19)).toEqual(["g1", "b", 99]);
  expect(values.slice(24, 27)).toEqual(["g2", "b", 0]);

  await recomputeTeamScheduleContext(client, { sinceDate: games[1].date, through: games[1].date });
  const limited = execute.mock.calls[1][1].values;
  expect(limited).toHaveLength(16);
  expect(limited.slice(0, 3)).toEqual(["g2", "a", 0]);
  expect(limited.slice(8, 11)).toEqual(["g2", "b", 0]);
  expect(findMany.mock.calls[1][0].where.date.lte).toEqual(games[1].date);
  expect(+findMany.mock.calls[1][0].where.date.gte).toBeLessThan(+date);
});

test("injury dedup and clearance use the same latest report query", async () => {
  jest.spyOn(prisma.player, "findMany").mockResolvedValue([
    { id: "a", firstName: "A", lastName: "Test", team: homeTeam },
    { id: "b", firstName: "B", lastName: "Test", team: homeTeam },
    { id: "c", firstName: "C", lastName: "Test", team: homeTeam },
    { id: "d", firstName: "D", lastName: "Test", team: awayTeam },
  ] as never);
  const reports = jest.spyOn(prisma, "$queryRaw").mockResolvedValue([
    { id: "1", playerId: "a", status: "out", note: null, reportedAt: new Date(Date.now() - 60_000) },
    { id: "2", playerId: "b", status: "out", note: null },
    { id: "3", playerId: "c", status: "active", note: null },
    { id: "4", playerId: "d", status: "out", note: null },
  ]);
  const create = jest.spyOn(prisma.injuryReport, "create").mockResolvedValue({ id: "new" } as never);
  const touch = jest.spyOn(prisma.injuryReport, "updateMany").mockResolvedValue({ count: 1 });
  const result = await ingestNbaInjuries({ fetchImpl: async () => Response.json({
    injuries: [{ displayName: homeTeam.name, injuries: [{ athlete: { displayName: "A Test" }, status: "out" }] }],
  }) });
  expect(reports).toHaveBeenCalledTimes(1);
  expect(result.injuriesTouched).toBe(0);
  expect(touch).not.toHaveBeenCalled();
  expect(result.injuriesCleared).toBe(1);
  expect(create.mock.calls[0][0].data).toMatchObject({ playerId: "b", status: "active" });
});

const injury = { athlete: { displayName: "A Test" }, status: "Out" };
const teamGroup = { displayName: homeTeam.name, injuries: [injury] };
test.each([
  null,
  {},
  { injuries: [] },
  { injuries: [{ ...teamGroup, injuries: [] }] },
  { status: "failure", injuries: [teamGroup] },
  { injuries: [teamGroup, { displayName: "Nets", injuries: [{}] }] },
  { injuries: [{ ...teamGroup, injuries: [{ ...injury, status: "unknown" }] }] },
  { injuries: [{ ...teamGroup, injuries: [{ ...injury, date: "invalid" }] }] },
  { injuries: [{ ...teamGroup, displayName: "Unknown team" }] },
  { injuries: [teamGroup, teamGroup] },
])("unsafe injury source cannot write or clear reports (case %#)", async body => {
  jest.spyOn(prisma.player, "findMany").mockResolvedValue([
    { id: "a", firstName: "A", lastName: "Test", team: homeTeam },
  ] as never);
  const history = jest.spyOn(prisma, "$queryRaw").mockResolvedValue([]);
  const create = jest.spyOn(prisma.injuryReport, "create").mockResolvedValue({} as never);
  const touch = jest.spyOn(prisma.injuryReport, "updateMany").mockResolvedValue({ count: 0 });
  await expect(ingestNbaInjuries({ fetchImpl: async () => Response.json(body) })).rejects.toThrow();
  expect(history).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(touch).not.toHaveBeenCalled();
});

test("a partial team or empty group cannot clear a missing player", async () => {
  jest.spyOn(prisma.player, "findMany").mockResolvedValue([
    { id: "a", firstName: "A", lastName: "Test", team: homeTeam },
    { id: "b", firstName: "B", lastName: "Test", team: homeTeam },
    { id: "c", firstName: "C", lastName: "Test", team: awayTeam },
  ] as never);
  jest.spyOn(prisma, "$queryRaw").mockResolvedValue([
    { id: "2", playerId: "b", status: "out", note: null },
    { id: "3", playerId: "c", status: "out", note: null },
  ]);
  const create = jest.spyOn(prisma.injuryReport, "create").mockResolvedValue({ id: "new" } as never);
  const response = await ingestNbaInjuries({ fetchImpl: async () => Response.json({
    injuries: [
      { ...teamGroup, injuries: [injury, { ...injury, athlete: { displayName: "Trade Pending" } }] },
      { displayName: awayTeam.name, injuries: [] },
    ],
  }) });
  expect(response).toMatchObject({ injuriesCleared: 0, injuriesWritten: 1, unmatchedNames: ["Trade Pending"] });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].data).toMatchObject({ playerId: "a", status: "out" });
});

test("concurrent calibration reads coalesce and historical reads remain independent", async () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const db = { playerPropPrediction: { findMany } } as unknown as PrismaClient;
  await Promise.all([getFactorCorrections(db), getFactorCorrections(db)]);
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(findMany.mock.calls[0][0].where.stat).toEqual({ not: "pra" });
  await getFactorCorrections(db, new Date(0));
  expect(findMany).toHaveBeenCalledTimes(2);
});

test("already graded props without changes do not request individual game logs", async () => {
  const logs = jest.fn();
  const db = {
    playerPropPrediction: { findMany: async () => [] }, $queryRaw: async () => [],
    playerGameLog: { findMany: logs },
  } as unknown as PrismaClient;
  expect(await reconcilePlayerPropPredictions(db)).toMatchObject({ reconciled: 0, pending: 0 });
  expect(logs).not.toHaveBeenCalled();
});

test("zone and player fallback count a missed three as zero and exclude free throws from field goals", async () => {
  const shots = [
    { shotType: "3PT Field Goal", made: false },
    { shotType: "23-foot jump shot", made: true },
    { shotType: "Free Throw 1 of 3", made: true },
    { shotType: "Three Point Field Goal", made: true },
  ].map(s => ({ ...s, playerId: "p", gameId: "g", shotZone: "Mixed" }));
  const groupBy = jest.fn().mockResolvedValue(shots.map(s => ({ ...s, _count: { _all: 1 } })));
  const buckets = await loadZoneTendencies({ shot: { groupBy } } as unknown as PrismaClient, {});
  expect(buckets).toEqual([{ zone: "Mixed", attempts: 3, made: 2, fgPct: 0.667, ePts: 1.667, share: 1 }]);
  expect(summarizeContributorShots(shots).get("p")).toMatchObject({ shots: 3, makes: 2, points: 5 });
});
test("a missed three cannot promote a made two into a three in the player fallback", () => {
  const shots = [
    { shotType: "3PT Field Goal", made: false },
    { shotType: "2PT Field Goal", made: true },
  ].map(s => ({ ...s, playerId: "p", gameId: "g", shotZone: null }));
  expect(summarizeContributorShots(shots).get("p")).toMatchObject({ shots: 2, makes: 1, points: 2 });
});
