import prisma from "../src/db";
import { ingestPlayerGameLogs } from "../src/services/ingest/nbaPlayerGameLogs";

const headers = [
  "PLAYER_ID", "GAME_ID", "MIN", "PTS", "REB", "AST", "FG3M", "FGM", "FGA", "FTM", "FTA", "PLUS_MINUS",
];
const box = [2, "0020001", 36.5, 22, 9, 6, 4, 8, 16, 2, 3, -3];
function table(rowSet: unknown[], names = headers) {
  return Response.json({ resultSets: [{ name: "LeagueGameLog", headers: names, rowSet }] });
}
function ingest(...responses: Response[]) {
  return ingestPlayerGameLogs({
    season: "2025-26",
    dateFrom: new Date("2026-04-10"),
    dateTo: new Date("2026-04-22"),
    fetchImpl: async () => responses.shift() ?? table([]),
  });
}
function database() {
  const players = jest.spyOn(prisma.player, "findMany").mockResolvedValue([
    { id: "p", externalId: "nba_player_2", teamId: "a" },
  ] as never);
  jest.spyOn(prisma.game, "findMany").mockResolvedValue([
    { id: "g1", externalId: "nba_0020001" }, { id: "g2", externalId: "nbagame_0050002" },
  ] as never);
  const logs = jest.spyOn(prisma.playerGameLog, "findMany").mockResolvedValue([]);
  // An overlapping run might have inserted the row first. Returning zero
  // keeps this test independent of the background team-effects job.
  const insert = jest.spyOn(prisma.playerGameLog, "createMany").mockResolvedValue({ count: 0 });
  const update = jest.spyOn(prisma.playerGameLog, "update").mockResolvedValue({} as never);
  return { players, insert, update, logs };
}
afterEach(() => { jest.restoreAllMocks(); });

test("uses each phase’s own headers, including a swapped scoring and rebound column", async () => {
  const { insert } = database();
  const alternate = headers.map(k => k === "PTS" ? "REB" : k === "REB" ? "PTS" : k);
  const result = await ingest(
    table([box]),
    table([[2, "0050002", "36", 9, 22, 6, 4, 8, 16, 2, 3, -5]], alternate),
  );
  expect(result.errors).toEqual([]);
  expect(result.rowsFetched).toBe(2);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(insert.mock.calls[0][0]?.data).toMatchObject([
    { gameId: "g1", minutes: 36.5, points: 22, rebounds: 9, plusMinus: -3 },
    { gameId: "g2", minutes: 36, points: 22, rebounds: 9, plusMinus: -5 },
  ]);
});

test("preserves real zeros and ignores invalid replacements, even later in the same response", async () => {
  const { insert } = database();
  const valid = [2, "0020001", "5.5", 0, "0", 0, 0, 0, 1, 0, 0, ""];
  const bad = [
    [3, null], [4, " "], [5, false], [2, null], [2, -2], [3, 7.2], [8, -1], [9, "NaN"], [6, undefined],
  ].map(([i, value]) => box.map((x, j) => j === i ? value : x));
  const result = await ingest(table([valid, ...bad]));
  expect(result.buckets?.["Regular Season"]).toMatchObject({
    rows: bad.length + 1, failed: true, reason: "invalid rows",
  });
  expect(insert.mock.calls[0][0]?.data).toMatchObject([
    { gameId: "g1", points: 0, rebounds: 0, minutes: 5.5, plusMinus: null, steals: null },
  ]);
});

test("malformed tables, duplicate fields and missing required columns do not touch stored logs", async () => {
  const { players, insert, update } = database();
  const result = await ingest(table([null]), table([box], [...headers, "PTS"]), table([box], headers.slice(0, 7)));
  expect(result.buckets).toMatchObject({
    "Regular Season": { failed: true, reason: "table" },
    PlayIn: { failed: true, reason: "columns" },
    Playoffs: { failed: true, reason: "columns" },
  });
  expect(players).not.toHaveBeenCalled();
  expect(insert).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test("reports invalid JSON shapes and rate limits without dropping a healthy phase", async () => {
  const { insert } = database();
  const result = await ingest(Response.json(null), new Response(null, { status: 429 }), table([box]));
  expect(result.buckets).toMatchObject({
    "Regular Season": { failed: true, reason: "table" },
    PlayIn: { failed: true, reason: "429" },
    Playoffs: { failed: false, rows: 1 },
  });
  expect(insert.mock.calls[0][0]?.data).toMatchObject([{ gameId: "g1", points: 22 }]);
});

test("a missing optional value does not clear a prior measurement", async () => {
  const { logs, update, insert } = database();
  logs.mockResolvedValue([{
    playerId: "p", gameId: "g1", points: 22, rebounds: 9, assists: 6, minutes: 36.5, threesMade: 4,
    fgMade: 8, fgAttempted: 16, ftMade: 2, ftAttempted: 3, plusMinus: -3, steals: 2,
  }] as never);
  const result = await ingest(table([[...box.slice(0, -1), null]]));
  expect(result.errors).toEqual([]);
  expect(insert).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
