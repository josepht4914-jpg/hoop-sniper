import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";
import { Prisma, type PrismaClient } from "@prisma/client";
import { runRefreshTick } from "../../src/services/consensus/expertConsensusScheduler";
import {
  reconcileExpertPicks,
  getSourceAccuracy,
  getSourceWeights,
} from "../../src/services/consensus/expertSourceAccuracy";
import { agreementForLeaning, loadExpertAgreement, supportedPra } from "../../src/services/consensus/expertConsensus";
import { computeBestBets } from "../../src/services/bestBets/computeBestBets";
import { getOrComputeSnapshot, writeSnapshot } from "../../src/services/bestBets/bestBetsSnapshot";
import {
  getLinesForGame,
  fetchOddsApiPlayerProps,
  fetchDraftKingsPlayerProps,
  fetchUnderdogNba,
  findBestValue,
} from "../../src/services/lines/sportsbookLines";
import {
  getFactorCorrections,
  recordPlayerPropPredictions,
  reconcilePlayerPropPredictions,
} from "../../src/services/analytics/playerPropCalibration";
import {
  getCurrentCorrections,
  applyCorrections,
  recordPrediction,
} from "../../src/services/analytics/calibration";
import { adminRoutes } from "../../src/routes/admin";
import prisma from "../../src/db";
jest.mock("../../src/services/playoffSeries", () => ({
  filterClosedPlayoffSeries: async (_: unknown, games: unknown[]) => games,
}));
jest.mock("../../src/db", () => ({
  __esModule: true,
  default: {
    game: { findUnique: jest.fn(), findMany: jest.fn() },
    playerGameLog: { findMany: jest.fn() },
    playerPropPrediction: { findMany: jest.fn() },
    player: { findMany: jest.fn() },
    matchupPrediction: { findUnique: jest.fn() },
  },
}));
const hour = 3600000;
const now = new Date("2026-12-23T20:00Z");
const before = new Date(+now - hour);
const tip = new Date(+now + hour);
const past = new Date(+now - 6 * hour);
const game = {
  id: "g",
  homeTeamId: "home",
  awayTeamId: "away",
  date: tip,
  homeScore: null,
  awayScore: null,
  homeTeam: { abbreviation: "BOS", name: "Boston Celtics" },
  awayTeam: { abbreviation: "NYK", name: "New York Knicks" },
  matchupAnalyses: [] as unknown[],
};
const final = { ...game, date: past, homeScore: 110, awayScore: 109 };
const vote = {
  id: "p",
  gameId: "g",
  playerId: "P",
  stat: "points",
  source: "A",
  side: "over",
  line: 23,
  fetchedAt: before,
  game: { date: tip },
};
const box = {
  playerId: "P",
  points: 23,
  rebounds: 5,
  assists: 2,
  threesMade: 1,
  minutes: 12,
  fetchedAt: before,
};
const dbAs = (db: unknown) => db as PrismaClient;
const env = { ...process.env };
const nativeFetch = global.fetch;
beforeEach(() => {
  jest.useFakeTimers({ now });
  global.fetch = jest.fn().mockRejectedValue(Error("Unexpected provider"));
  process.env = {
    ...env,
    ODDS_API_KEY: "",
    SGO_API_KEY: "",
    FETCH_SGO: "",
    FETCH_PRIZEPICKS: "",
    FETCH_DRAFTKINGS: "",
  };
});
afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
  process.env = env;
  global.fetch = nativeFetch;
});

const earlyVote = { ...vote, fetchedAt: new Date(+past - hour) };
function gradeBatch(
  picks: (typeof vote)[],
  scores: (typeof final | typeof game)[],
  logs: (typeof box & { gameId: string })[],
) {
  const readPicks = jest.fn(async () => picks);
  const readGames = jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
    scores.filter((g) => where.id.in.includes(g.id)),
  );
  const readLogs = jest.fn(async ({ where }: { where: { gameId: { in: string[] } } }) =>
    logs.filter((l) => where.gameId.in.includes(l.gameId)),
  );
  const update = jest.fn().mockResolvedValue({ count: 1 });
  const db = dbAs({
    game: { findMany: readGames },
    playerGameLog: { findMany: readLogs },
    expertPick: { findMany: readPicks, updateMany: update },
  });
  return { db, readPicks, readGames, readLogs, update };
}
function grade(opts: { score?: typeof final; vote?: Partial<typeof vote>; logs?: (typeof box)[] } = {}) {
  return gradeBatch(
    [{ ...earlyVote, ...opts.vote }],
    [opts.score ?? final],
    (opts.logs ?? [box]).map((log) => ({ ...log, gameId: final.id })),
  );
}
it.each(["over", "under"])("keeps an exact %s push out of the expert win/loss denominator", async (side) => {
  const { db, update } = grade({ vote: { side } });
  expect(await reconcileExpertPicks(db)).toMatchObject({ reconciled: 0, ungradable: 1 });
  expect(update.mock.calls[0][0].data).toMatchObject({ actualValue: 23, hit: null });
});
it("distinguishes inactive, missing and played minutes for grading", async () => {
  const missing = grade({ logs: [] });
  await reconcileExpertPicks(missing.db);
  expect(missing.update).not.toHaveBeenCalled();
  for (const [minutes, hit] of [
    [0, null],
    [0.5, true],
    [30, true],
  ] as const) {
    const { db, update } = grade({ vote: { side: "under", line: 24 }, logs: [{ ...box, minutes }] });
    await reconcileExpertPicks(db);
    expect(update.mock.calls[0][0].data.hit).toBe(hit);
  }
});
it("excludes expert calls at tip and games with tied scores", async () => {
  const late = grade({ vote: { line: 22, fetchedAt: past } });
  expect((await reconcileExpertPicks(late.db)).reconciled).toBe(0);
  const tie = grade({ score: { ...final, awayScore: 110 } });
  await reconcileExpertPicks(tie.db);
  expect(tie.update).not.toHaveBeenCalled();
});
it("skips lookups for an empty queue and skips logs when no game is eligible", async () => {
  const empty = gradeBatch([], [], []);
  expect(await reconcileExpertPicks(empty.db)).toEqual({
    reconciled: 0, pendingNoFinal: 0, ungradable: 0, errors: [],
  });
  expect(empty.readGames).not.toHaveBeenCalled();
  expect(empty.readLogs).not.toHaveBeenCalled();
  const scores = [
    { ...game, id: "null", date: past },
    { ...final, id: "zero", awayScore: 0 },
    { ...final, id: "tie", homeScore: final.awayScore },
    { ...final, id: "now", date: now },
    { ...final, id: "future", date: tip },
  ];
  const picks = [...scores, { id: "missing" }].map(({ id }) => ({ ...earlyVote, id, gameId: id }));
  const pending = gradeBatch(picks, scores, []);
  expect((await reconcileExpertPicks(pending.db)).pendingNoFinal).toBe(picks.length);
  expect(pending.readGames).toHaveBeenCalledTimes(1);
  expect(pending.readLogs).not.toHaveBeenCalled();
  expect(pending.update).not.toHaveBeenCalled();
});
it("keeps the same player separate across finals and requests logs only for those finals", async () => {
  const { db, readGames, readLogs, update } = gradeBatch(
    [
      { ...earlyVote, id: "over" },
      { ...earlyVote, id: "other", gameId: "b" },
      { ...earlyVote, id: "under", side: "under" },
      { ...earlyVote, id: "future", gameId: "f" },
    ],
    [{ ...final, id: "b" }, { ...final, id: "f", date: tip }, final],
    [{ ...box, gameId: "b", points: 16 }, { ...box, gameId: "g", points: 28 }],
  );
  expect(await reconcileExpertPicks(db)).toEqual({
    reconciled: 3, pendingNoFinal: 1, ungradable: 0, errors: [],
  });
  expect(readGames).toHaveBeenCalledTimes(1);
  expect(readGames.mock.calls[0][0].where.id.in.slice().sort()).toEqual(["b", "f", "g"]);
  expect(readLogs).toHaveBeenCalledTimes(1);
  expect(readLogs.mock.calls[0][0].where.gameId.in.slice().sort()).toEqual(["b", "g"]);
  expect(readLogs.mock.calls[0][0]).toMatchObject({ select: { gameId: true, playerId: true } });
  const outcomes = Object.fromEntries(update.mock.calls.map(([{ where, data }]) => {
    expect(where.reconciledAt).toBeNull();
    return [where.id, [data.actualValue, data.hit]];
  }));
  expect(outcomes).toEqual({ over: [28, true], under: [28, false], other: [16, false] });
});
it("applies the missing-player grace period per game only when a box score exists", async () => {
  const scores = [
    { ...final, id: "absent" },
    { ...final, id: "recent", date: new Date(+now - 4 * hour + 1) },
    { ...final, id: "elapsed", date: new Date(+now - 4 * hour) },
  ];
  const { db, readLogs, update } = gradeBatch(
    scores.map(({ id }) => ({ ...earlyVote, id, gameId: id })),
    scores,
    ["recent", "elapsed"].map((gameId) => ({ ...box, gameId, playerId: "teammate" })),
  );
  expect(await reconcileExpertPicks(db)).toEqual({
    reconciled: 0, pendingNoFinal: 2, ungradable: 1, errors: [],
  });
  expect(readLogs.mock.calls[0][0].where).toEqual({ gameId: { in: ["absent", "recent", "elapsed"] } });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0]).toMatchObject({
    where: { id: "elapsed" }, data: { actualValue: null, hit: null },
  });
});
it("bounds reads for a backlog and continues grading after an individual write fails", async () => {
  const ids = Array.from({ length: 201 }, (_, i) => String(i));
  const { db, readPicks, readGames, readLogs, update } = gradeBatch(
    ids.map((id) => ({ ...earlyVote, id, gameId: id })),
    ids.map((id) => ({ ...final, id })),
    ids.map((gameId) => ({ ...box, gameId, points: 25 })),
  );
  update.mockRejectedValueOnce(Error("write failed"));
  expect(await reconcileExpertPicks(db)).toEqual({
    reconciled: 200, pendingNoFinal: 0, ungradable: 0, errors: ["0: write failed"],
  });
  expect(readPicks).toHaveBeenCalledTimes(1);
  expect(readGames.mock.calls.map(([q]) => q.where.id.in.length)).toEqual([200, 1]);
  expect(readLogs.mock.calls.map(([q]) => q.where.gameId.in.length)).toEqual([200, 1]);
  expect(update.mock.calls.map(([q]) => q.where.id)).toEqual(ids);
});
it("shrinks source weights once and isolates databases", async () => {
  function db(hit: boolean) {
    const rows = [{ source: "wire", hit, _count: 30 }];
    return dbAs({ expertPick: { groupBy: async () => rows }, $queryRaw: async () => rows });
  }
  expect((await getSourceAccuracy(db(true)))[0].shrunkHitRate).toBeCloseTo(0.75);
  expect((await getSourceWeights(db(true))).wire).toBeCloseTo(1.5);
  expect((await getSourceWeights(db(false))).wire).toBeCloseTo(0.5);
});
it("keeps votes, confidence and rationale specific to side, line and pre-tip time", async () => {
  const picks = [
    { ...vote, extractionConfidence: 0.4, rationale: "over explanation" },
    { ...vote, source: "B", side: "under", extractionConfidence: 0.9, rationale: "under explanation" },
    { ...vote, source: "C", line: 30, extractionConfidence: 1, rationale: "another line" },
    { ...vote, source: "D", fetchedAt: tip, extractionConfidence: 1, rationale: "after tip" },
  ];
  const db = dbAs({ expertPick: { findMany: async () => picks } });
  const agg = (await loadExpertAgreement(db, "g")).get("P")!.get("points");
  expect(agreementForLeaning(agg, "over", 23)).toMatchObject({
    agreeCount: 1,
    disagreeCount: 1,
    topRationale: "over explanation",
    agreeConfidence: 0.4,
  });
  expect(agreementForLeaning(agg, "under", 23)).toMatchObject({
    agreeCount: 1,
    disagreeCount: 1,
    topRationale: "under explanation",
    agreeConfidence: 0.9,
  });
  expect(agreementForLeaning(agg, "under", 29)).toBeNull();
});
function marketDb(predictions: unknown[] = [], analyses: unknown[] = []) {
  const games = jest.fn().mockResolvedValue([{ ...game, matchupAnalyses: analyses }]);
  const upsert = jest.fn();
  const db = dbAs({
    game: { findMany: games },
    expertPick: { findMany: async () => [], groupBy: async () => [] },
    $queryRaw: async () => [],
    matchupPrediction: { findMany: async () => predictions },
    dailyBestBetSnapshot: { upsert, findUnique: async () => null, createMany: async () => ({ count: 1 }) },
  });
  return { db, games, upsert };
}
it.each([
  ["2026-03-08T18:00Z", "2026-03-08T06:00Z", "2026-03-09T05:00Z"],
  ["2026-11-01T18:00Z", "2026-11-01T05:00Z", "2026-11-02T06:00Z"],
  ["2026-03-07T18:00Z", "2026-03-07T06:00Z", "2026-03-08T06:00Z"],
])("resolves both Central midnights independently on %s", async (asOf, start, end) => {
  const { db, games } = marketDb();
  await computeBestBets(db, new Date(asOf));
  expect(games.mock.calls[0][0].where.date).toEqual({ gte: new Date(start), lt: new Date(end) });
});
it("uses one time for scheduler calculation, key and saved timestamp", async () => {
  const { db, games } = marketDb();
  const create = jest.fn().mockResolvedValue({ count: 1 });
  db.dailyBestBetSnapshot.createMany = create;
  const asOf = new Date("2026-12-22T19:00Z");
  await writeSnapshot(db, "scheduler", { now: asOf });
  expect(games.mock.calls[0][0].where.date.gte).toEqual(new Date("2026-12-22T06:00Z"));
  expect(create.mock.calls[0][0].data[0].computedAt).toEqual(asOf);
});
const forecast = {
  gameId: "g",
  predictedAt: before,
  bookCapturedAt: before,
  bookTotal: 210,
  bookTotalBook: "Real book",
  predictedTotal: 215,
  bookSpreadHome: -5,
  bookSpreadBook: "Real book",
  calibratedHomeMargin: 1,
  predictedHomeWinProb: 0.56,
};
it("retains the game total and spread without inventing a moneyline from the spread", async () => {
  const bets = (await computeBestBets(marketDb([forecast]).db, now)).gameBets;
  expect(bets.map((b) => [b.market, b.side, b.edge])).toEqual([
    ["total", "over", 5],
    ["spread", "away", -4],
  ]);
});
it("excludes totals and spreads without an identifiable source", async () => {
  const db = marketDb([{ ...forecast, bookTotalBook: null, bookSpreadBook: "implied" }]).db;
  expect((await computeBestBets(db, now)).gameBets).toEqual([]);
});
it("excludes a future forecast, a future price and a future player analysis from a replay", async () => {
  const future = new Date(+now + 5000);
  const db = marketDb(
    [
      { ...forecast, predictedAt: future },
      { ...forecast, bookCapturedAt: future },
    ],
    [
      {
        generatedAt: future,
        playerProjections: [
          {
            playerId: "P",
            name: "Test Player",
            projections: [{ stat: "points", mid: 28, bookLine: { value: 22, book: "Book" } }],
          },
        ],
      },
    ],
  ).db;
  expect(await computeBestBets(db, now)).toMatchObject({ data: [], gameBets: [] });
});
it("rejects missing and alternate lines before computing the average for a side", () => {
  const quote = { book: "A", market: "player_points" as const, fetchedAt: before.toISOString() };
  const standard = { ...quote, line: 21.5 };
  expect(findBestValue(15, [quote, standard, { ...quote, isAlternate: true, line: 40 }])).toMatchObject({
    bestLine: standard,
    bestEdge: 6.5,
    side: "under",
    alternatives: [],
  });
  expect(findBestValue(15, [quote])).toBeNull();
});
const json = (value: unknown) => new Response(JSON.stringify(value));
const wire = (value: unknown) => jest.fn().mockImplementation(async () => json(value));
const opt = { apiKey: "fixture" };
const person = { id: "P", firstName: "Test", lastName: "Player", teamId: "home" };
it("binds quote to exact event, roster, home/away name and original timestamp", async () => {
  process.env.ODDS_API_KEY = "fixture";
  process.env.SGO_API_KEY = "fixture";
  process.env.FETCH_SGO = "1";
  const event = (id: string, date: Date, spread: number) => ({
    id,
    commence_time: date.toISOString(),
    home_team: game.awayTeam.name,
    away_team: game.homeTeam.name,
    bookmakers: [
      {
        title: "Conflicting",
        markets: [
          { key: "spreads", outcomes: [{ name: game.homeTeam.name, point: -5, price: -110 }] },
          { key: "totals", outcomes: [{ name: "Over", point: 221, price: -110 }] },
        ],
      },
      {
        title: " conflicting ",
        markets: [
          { key: "spreads", outcomes: [{ name: game.awayTeam.name, point: 7, price: -110 }] },
          { key: "totals", outcomes: [{ name: "Under", point: 227, price: -110 }] },
        ],
      },
      {
        title: "Book",
        markets: [
          {
            key: "spreads",
            outcomes: [
              { name: game.homeTeam.name, point: spread, price: -110 },
              { name: game.awayTeam.name, point: -spread, price: -110 },
            ],
          },
          {
            key: "h2h",
            outcomes: [
              { name: game.awayTeam.name, price: -145 },
              { name: game.homeTeam.name, price: 125 },
            ],
          },
        ],
      },
    ],
  });
  const sgo = (away: string, start: Date, val: string) => ({
    teams: { home: { names: { short: "BOS" } }, away: { names: { short: away } } },
    status: { startsAt: start.toISOString() },
    odds: {
      p: {
        periodID: "game",
        playerID: "99",
        marketName: "Test Player Points Over/Under",
        statID: "points",
        betTypeID: "ou",
        sideID: "over",
        byBookmaker: { fixture: { overUnder: val, odds: "-110" } },
      },
      u: {
        periodID: "game", statID: "points", statEntityID: "all", betTypeID: "ou", sideID: "under",
        byBookmaker: { fixture: { overUnder: "219.5" } },
      },
      t: {
        periodID: "game",
        statID: "points",
        statEntityID: "all",
        betTypeID: "ou",
        sideID: "over",
        byBookmaker: { fixture: { overUnder: "219.5" } },
      },
    },
  });
  global.fetch = jest.fn().mockImplementation(async (url: string) => {
    if (url.includes("sportsgameodds"))
      return json({
        data: [sgo("MIA", tip, "28"), sgo("NYK", new Date(+tip + 24 * hour), "32"), sgo("NYK", tip, "23")],
      });
    if (url.includes("/events/"))
      return json({
        bookmakers: [
          {
            title: "Conflicting",
            markets: [
              {
                key: "player_points",
                outcomes: [22, 26].flatMap((point) =>
                  ["Over", "Under"].map((name) => ({ name, description: "Test Player", point, price: -110 })),
                ),
              },
            ],
          },
        ],
      });
    if (url.includes("underdog")) return json({});
    return json([event("next", new Date(+tip + 24 * hour), -9), event("today", tip, -3)]);
  });
  (prisma.game.findUnique as jest.Mock).mockResolvedValue(game);
  (prisma.player.findMany as jest.Mock).mockResolvedValue([person]);
  const result = await getLinesForGame("g");
  expect(result!.spread).toMatchObject([{ book: "Book", team: "BOS", line: -3 }]);
  expect(result!.h2h[0]).toMatchObject({ team: "NYK", side: "away", line: -145 });
  expect(result!.total.map((l) => l.line)).toEqual([219.5]);
  expect(result!.playerProps.P.map((l) => l.line)).toEqual([23]);
  expect(
    (global.fetch as jest.Mock).mock.calls.find(
      (c) => c[0].includes("the-odds-api.com") && c[0].includes("/events/"),
    )[0],
  ).toContain("/today/");
  jest.advanceTimersByTime(60000);
  (prisma.player.findMany as jest.Mock).mockResolvedValue([person, { ...person, id: "P2" }]);
  const repeated = await getLinesForGame("g");
  expect(repeated!.spread[0].fetchedAt).toBe(now.toISOString());
  expect(repeated!.playerProps).toEqual({});
});
it("does not label a post-tip price as a historical pregame line", async () => {
  (prisma.game.findUnique as jest.Mock).mockResolvedValue(final);
  (prisma.matchupPrediction.findUnique as jest.Mock).mockResolvedValue({ ...forecast, bookCapturedAt: past });
  expect(await getLinesForGame("g")).toMatchObject({ spread: [], total: [] });
  expect(global.fetch).not.toHaveBeenCalled();
});
it("retains a valid two-sided American quote regardless of order, excludes malformed and one-sided alternatives", async () => {
  const over = { name: "Over", description: "Test Player", point: 20.5, price: -105 };
  const under = { ...over, name: "Under", price: -115 };
  const offers = [
    under,
    over,
    { ...over, description: "Bad", price: 0 },
    { ...under, description: "Bad" },
    { ...over, description: "Mismatch" },
    { ...under, description: "Mismatch", point: 22.5 },
  ];
  const res = await fetchOddsApiPlayerProps("x", {
    ...opt,
    fetchImpl: wire({ bookmakers: [{ title: "A", markets: [{ key: "player_points", outcomes: offers }] }] }),
  });
  expect(res.lines.filter((x) => !x.isAlternate).map((x) => [x.playerName, x.line, x.oddsAmerican])).toEqual([
    ["Test Player", 20.5, -105],
  ]);
});
it("rejects malformed numeric lines and invalid American odds in provider feeds", async () => {
  const pp = { id: "P", sport_id: "NBA", first_name: "Test", last_name: "Player" };
  const underdog = await fetchUnderdogNba({
    forceRefresh: true,
    fetchImpl: wire({
      players: [pp],
      appearances: [{ id: "app", player_id: "P" }],
      over_under_lines: ["25.5", "25.5x", -1].map((stat_value) => ({
        stat_value,
        id: String(stat_value),
        over_under: { appearance_stat: { appearance_id: "app", stat: "points" } },
      })),
    }),
  });
  expect(underdog.lines.map((x) => x.line)).toEqual([25.5]);
  const dk = await fetchDraftKingsPlayerProps({
    fetchImpl: wire({
      eventGroup: {
        offerCategories: [
          {
            offerSubcategoryDescriptors: [
              {
                name: "Points",
                offerSubcategory: {
                  offers: [
                    ["−110", "-110bad", "-20"].map((oddsAmerican) => ({
                      participant: "Test Player",
                      outcomes: [
                        { label: "Over", line: 24.5, oddsAmerican },
                        { label: "Under", line: 24.5, oddsAmerican: "-105" },
                      ],
                    })),
                  ],
                },
              },
            ],
          },
        ],
      },
    }),
  });
  expect(dk.lines.filter((x) => !x.isAlternate).map((x) => x.oddsAmerican)).toEqual([-110]);
});
it("refuses to lock model training rows for a missing or already scored game", async () => {
  for (const found of [null, { ...game, homeScore: 90 }]) {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const db = dbAs({
      game: { findUnique: async () => found },
      playerPropPrediction: { findMany: async () => [], createMany },
      injuryReport: { findMany: async () => [] },
    });
    await recordPlayerPropPredictions(db, "g", [
      {
        playerId: "P",
        stat: "points",
        predictedLow: 10,
        predictedMid: 20,
        predictedHigh: 30,
        baseline: 19,
        leaning: "over",
        bookLine: 18,
        bookLineSource: "wire",
        factors: [],
        position: null,
        minutesPerGame: 30,
      },
    ]);
    expect(createMany).not.toHaveBeenCalled();
  }
});
it("defers an absent player until the rest of the box accounts for the final", async () => {
  const update = jest.fn();
  const logs = Array.from({length: 10}, (_, i) => ({ ...box, playerId: "other" + i, points: i ? 22 : 21, minutes: 48 }));
  const db = dbAs({
    game: { findUnique: async () => final },
    playerPropPrediction: { findMany: async () => [vote], update },
    playerGameLog: { findMany: async () => logs },
    $queryRaw: async () => [],
  });
  const last = logs.pop()!;
  expect((await reconcilePlayerPropPredictions(db)).pending).toBe(1);
  expect(update).not.toHaveBeenCalled();
  logs.push(last);
  await reconcilePlayerPropPredictions(db);
  expect(update.mock.calls[0][0].data).toMatchObject({ dnp: true, hitOver: null });
});

it("handles late game logs, short appearances and unchanged pushes without grading tied games", async () => {
  async function gradeProp(
    score: typeof final,
    minutes: number,
    stale?: { dnp: boolean; actualValue: number; hitOver: boolean | null },
  ) {
    const update = jest.fn();
    const row = { ...vote, bookLine: 23, predictedAt: new Date(+past - hour) };
    const db = dbAs({
      game: { findUnique: async () => score },
      playerPropPrediction: { findMany: async () => (stale ? [] : [row]), update },
      playerGameLog: { findMany: async () => [{ ...box, minutes }] },
      $queryRaw: async () => (stale ? [{ ...row, ...stale, reconciledAt: new Date(+before - 1000) }] : []),
    });
    await reconcilePlayerPropPredictions(db);
    return update.mock.calls[0]?.[0]?.data;
  }
  expect(await gradeProp({ ...final, homeScore: 109 }, 12)).toBeUndefined();
  expect(await gradeProp(final, 0.5)).toMatchObject({ dnp: false, actualValue: 23, hitOver: null });
  expect(await gradeProp(final, 12, { dnp: false, actualValue: 23, hitOver: null })).toBeUndefined();
  expect(await gradeProp(final, 12, { dnp: false, actualValue: 23, hitOver: false })).toMatchObject({
    dnp: false,
    hitOver: null,
  });
});
it("does not extrapolate an average injury offset at the fitted sample mean", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    predictedTotal: 220,
    actualTotal: i % 2 ? 224 : 216,
    predictedHomeMargin: 3,
    actualHomeMargin: 3,
    predictedHomeWinProb: 0.6,
    actualHomeWon: true,
    ctxStarOutImpact: i % 2 ? 100 : 0,
  }));
  const c = await getCurrentCorrections(dbAs({ matchupPrediction: { findMany: async () => rows } }));
  expect(c.starOutTotalSlope).toBeLessThan(0);
  const result = applyCorrections({ total: 220, homeMargin: 3, homeWinProb: 0.6 }, c, {
    paceVsLeague: null,
    homeBackToBack: null,
    awayBackToBack: null,
    offRatingAvg: null,
    starOutImpact: 50,
    restDiff: null,
    defRatingAvg: null,
    h2hTotalDelta: null,
    formDiff: null,
  });
  expect(result.calibratedTotal).toBeCloseTo(220);
});

async function resultRow(override: Record<string, unknown> = {}, score = final, props: unknown[] = []) {
  const create = jest.fn();
  jest.setSystemTime(+past - hour);
  await recordPrediction(
    dbAs({
      game: { findUnique: async () => ({ ...game, date: past }) },
      matchupPrediction: { findUnique: async () => null, create },
    }),
    "g",
    {
      total: 215,
      homeMargin: 1,
      homeWinProb: 0.56,
      calibratedTotal: 215,
      calibratedHomeMargin: 1,
      calibratedHomeWinProb: 0.56,
      correctionVersion: "fixture",
      totalAdjustmentApplied: 0,
    },
    { homeSpread: -5, spreadBook: "Real book", total: 210, totalBook: "Real book" },
  );
  jest.setSystemTime(now);
  const saved = create.mock.calls[0][0].data;
  expect(saved.bookSpreadHome).toBe(-5);
  (prisma.game.findMany as jest.Mock).mockResolvedValue([
    { ...score, predictions: [{ ...saved, ...override }] },
  ]);
  (prisma.playerGameLog.findMany as jest.Mock).mockResolvedValue([{ ...box, gameId: "g" }]);
  (prisma.playerPropPrediction.findMany as jest.Mock).mockResolvedValue(props);
  const get = jest.fn();
  await adminRoutes({
    get,
    addHook: jest.fn(),
    put: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  } as unknown as Parameters<typeof adminRoutes>[0]);
  const handler = get.mock.calls.find(([path]) => path === "/results")![1];
  return (await handler({ query: {} })).data[0];
}
it("grades the persisted signed spread, including an away cover, home cover and exact pushes", async () => {
  expect((await resultRow()).spread.ats).toMatchObject({
    pickTeam: "NYK",
    pickLine: 5,
    edgePoints: 4,
    result: "won",
  });
  expect((await resultRow({ bookSpreadHome: 5 })).spread.ats).toMatchObject({
    pickTeam: "BOS",
    pickLine: 5,
    edgePoints: 6,
    result: "won",
  });
  expect((await resultRow({ bookSpreadHome: -1, calibratedHomeMargin: 8 })).spread.ats).toMatchObject({
    pickTeam: "BOS",
    edgePoints: 7,
    result: "push",
  });
});
it("uses the captured total, rejects unsourced or late prices and discards late model inputs", async () => {
  expect((await resultRow()).total).toMatchObject({ referenceLine: 210, lean: "over", result: "won" });
  expect((await resultRow({ bookTotal: 219, calibratedTotal: 224 })).total).toMatchObject({
    referenceLine: 219,
    lean: "over",
    result: "push",
  });
  for (const bookCapturedAt of [null, past]) {
    expect(await resultRow({ bookCapturedAt })).toMatchObject({ total: null, spread: { ats: null } });
  }
  expect(await resultRow({ predictedAt: past })).toMatchObject({
    hadPrediction: false,
    total: null,
    spread: null,
    moneyline: null,
  });
  expect(await resultRow({}, { ...final, homeScore: 109 })).toBeUndefined();
});
it("grades only the published pre-tip win probability, not an opposing raw estimate", async () => {
  const generatedAt = new Date(+past - 30 * 60 * 1000);
  const snapshot = {
    generatedAt,
    modelProjection: { homeWinProb: 0.35, impliedMargin: -3, impliedTotal: 215 },
  };
  const row = await resultRow({ calibratedHomeMargin: -3 }, { ...final, matchupAnalyses: [snapshot] });
  expect(row.moneyline).toMatchObject({ pick: "NYK", winProb: 65, result: "lost" });
  expect(
    (await resultRow({}, { ...final, matchupAnalyses: [{ ...snapshot, generatedAt: past }] })).moneyline,
  ).toBeNull();
});
it("a later same-day board does not leak into an earlier read or get overwritten", async () => {
  const { db, upsert } = marketDb();
  const snapshot = db.dailyBestBetSnapshot as unknown as Record<string, jest.Mock>;
  snapshot.findUnique = jest
    .fn()
    .mockResolvedValue({
      source: "scheduler",
      computedAt: tip,
      payload: { data: [{ gameId: "later" }], totalQualifying: 1, gameBets: [], totalQualifyingGames: 0 },
    });
  snapshot.createMany = jest.fn();
  snapshot.updateMany = jest.fn();
  expect((await getOrComputeSnapshot(db, { now })).result.data).toEqual([]);
  for (const write of [snapshot.createMany, snapshot.updateMany, upsert])
    expect(write).not.toHaveBeenCalled();
});
it("isolates factor estimates across clients even during concurrent training", async () => {
  const a = jest
    .fn()
    .mockResolvedValue([
      {
        ...vote,
        baseline: 22,
        predictedMid: 22,
        actualValue: 24,
        factors: [{ label: "Pace", delta: 1, projectionVersion: PLAYER_PROJECTION_VERSION }],
        predictedAt: new Date(+past - hour),
        game: { date: past },
        reconciledAt: before,
      },
    ]);
  const b = jest.fn().mockResolvedValue([]);
  const db1 = dbAs({ playerPropPrediction: { findMany: a } });
  const db2 = dbAs({ playerPropPrediction: { findMany: b } });
  const [one, two] = await Promise.all([getFactorCorrections(db1), getFactorCorrections(db2)]);
  expect(one["*::Pace"].samples).toBe(1);
  expect(two).toEqual({});
  expect(await getFactorCorrections(db2)).toEqual({});
  expect(b).toHaveBeenCalledTimes(1);
});
it("keeps the first total-only snapshot when a later spread appears", async () => {
  const updateMany = jest.fn();
  await recordPrediction(
    dbAs({
      game: { findUnique: async () => game },
      matchupPrediction: {
        findUnique: async () => ({ id: "m", bookSpreadHome: null, bookTotal: 215 }),
        updateMany,
      },
    }),
    "g",
    {
      total: 220,
      homeMargin: 3,
      homeWinProb: 0.6,
      calibratedTotal: 220,
      calibratedHomeMargin: 3,
      calibratedHomeWinProb: 0.6,
      correctionVersion: "fixture",
      totalAdjustmentApplied: 0,
    },
    { homeSpread: -4, spreadBook: "Book" },
  );
  expect(updateMany.mock.calls[0][0].data).not.toHaveProperty("bookCapturedAt");
});

const originalProp = {
  gameId: "g", playerId: "P", stat: "points", predictedAt: new Date(+past - 2 * hour),
  predictedLow: 18, predictedMid: 20, predictedHigh: 22, leaning: "under",
  bookLine: 21, bookLineSource: "First", player: { firstName: "Test", lastName: "Player" },
};
const revisedAnalysis = {
  generatedAt: new Date(+past - hour),
  playerProjections: [{
    playerId: "P", name: "Test Player", teamAbbr: "BOS",
    projections: [{
      stat: "points", low: 22, mid: 24, high: 26, leaning: "over",
      bookLine: { value: 22, book: "Later", capturedAt: new Date(+past - hour).toISOString() },
    }],
  }],
};

it("does not grade a moved game's old lines, winners, or player picks", async () => {
  const report = { ...revisedAnalysis, modelProjection: { issuedTip: tip.toISOString(), homeWinProb: 0.73 } };
  const score = { ...final, matchupAnalyses: [report] };
  expect(await resultRow({}, score, [originalProp])).toMatchObject({
    total: null, spread: null, unpairedSpread: null, moneyline: null, hadPrediction: false, players: [],
  });
});

it("requires real book names for every graded market", async () => {
  expect(await resultRow({ bookSpreadBook: "unknown", bookTotalBook: "book" }, final,
    [{ ...originalProp, bookLineSource: null }])).toMatchObject({
    spread: { ats: null }, total: null, players: [],
  });
});

it("does not grade an explicitly in-play prop with a pre-tip timestamp", async () => {
  const report = JSON.parse(JSON.stringify(revisedAnalysis));
  report.generatedAt = revisedAnalysis.generatedAt;
  report.playerProjections[0].projections[0].bookLine.isPregame = false;
  const row = await resultRow({}, { ...final, matchupAnalyses: [report] }, []);
  expect(row.players).toEqual([]);
});

it("grades a locked player quote with the model forecast captured alongside it", async () => {
  const score = { ...final, matchupAnalyses: [revisedAnalysis] };
  const { players } = await resultRow({}, score, [originalProp]);
  expect(players).toHaveLength(1);
  expect(players[0]).toMatchObject({
    modelLow: 18, modelMid: 20, modelHigh: 22, modelLeaning: "under",
    actualPoints: 23, hit: "above", teamAbbr: "BOS",
    gradedAgainstBaseline: { line: 21, lean: "under", result: "lost", lineBook: "First" },
  });
  const rescheduled = await resultRow({}, score, [{ ...originalProp, leaning: "void" }]);
  expect(rescheduled.players[0]).toMatchObject({ modelMid: 24, gradedAgainstBaseline: { lineBook: "Later" } });
  const unlocked = await resultRow({}, score, [{ ...originalProp, predictedAt: past }]);
  expect(unlocked.players[0]).toMatchObject({
    modelMid: 24, gradedAgainstBaseline: { line: 22, lean: "over", result: "won", lineBook: "Later" },
  });
});

it.each([[20.3, "neutral"], [19.7, "neutral"], [20, "over"]] as const)(
  "honors locked abstentions and ties despite a later over call (%s, %s)", async (mid, leaning) => {
  const score = { ...final, matchupAnalyses: [revisedAnalysis] };
  const neutral = { ...originalProp, predictedMid: mid, bookLine: 20, leaning };
  const { players } = await resultRow({}, score, [neutral]);
  expect(prisma.playerPropPrediction.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ select: expect.objectContaining({ leaning: true }) }),
  );
  expect(players).toMatchObject([{
    modelMid: mid, modelLeaning: "neutral", actualPoints: 23, gradedAgainstBaseline: null,
  }]);
});

it.each(["neutral", "invalid", undefined])("preserves saved directions, inferring only absent legacy calls (%s)", async leaning => {
  const player = revisedAnalysis.playerProjections[0];
  const projection = { ...player.projections[0], mid: 22.3, leaning };
  const saved = { ...revisedAnalysis, playerProjections: [{ ...player, projections: [projection] }] };
  const { players } = await resultRow({}, { ...final, matchupAnalyses: [saved] });
  expect(players[0]).toMatchObject(leaning === undefined
    ? { modelLeaning: "over", gradedAgainstBaseline: { lean: "over", result: "won" } }
    : { modelLeaning: "neutral", gradedAgainstBaseline: null });
});

it("retains valid original props when a later run replaces a pregame analysis", async () => {
  const score = { ...final, matchupAnalyses: [{ ...revisedAnalysis, generatedAt: past }] };
  const { players } = await resultRow({}, score, [
    originalProp, { ...originalProp, stat: "assists", predictedMid: 2, predictedLow: 0,
      predictedHigh: 4, bookLine: 2.5 },
  ]);
  expect(players).toHaveLength(2);
  expect(players.find((p: { stat: string }) => p.stat === "points")).toMatchObject({
    name: "Test Player", teamAbbr: null, modelMid: 20, gradedAgainstBaseline: { result: "lost" },
  });
  expect(players.find((p: { stat: string }) => p.stat === "assists")).toMatchObject({
    modelMid: 2, actualPoints: 2, gradedAgainstBaseline: { result: "won" },
  });
});

it("rejects a concurrent newer board after losing an earlier fallback write", async () => {
  const { db } = marketDb();
  const snapshot = db.dailyBestBetSnapshot as unknown as Record<string, jest.Mock>;
  snapshot.findUnique = jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
    source: "scheduler", computedAt: tip,
    payload: { data: [{ gameId: "later" }], totalQualifying: 1, gameBets: [], totalQualifyingGames: 0 },
  });
  snapshot.createMany = jest.fn().mockResolvedValue({ count: 0 });
  const current = await getOrComputeSnapshot(db, { now });
  expect(current.result.data).toEqual([]);
  expect(current.cached).toBe(false);
  expect(snapshot.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({
    select: expect.objectContaining({ computedAt: true }),
  }));
});

it("drops legacy spread-implied prices on snapshot reads without losing other markets", async () => {
  const { db } = marketDb();
  const snapshot = db.dailyBestBetSnapshot as unknown as Record<string, jest.Mock>;
  const spread = { market: "spread", gameId: "g", bookSource: "First", bookLine: -5 };
  const implied = { ...spread, market: "moneyline", rationale: "Model gives 60% vs spread-implied 50%" };
  const ml = { ...spread, market: "moneyline", bookLine: 0.43, rationale: "Captured quote" };
  const payload = { data: [], totalQualifying: 0, totalQualifyingGames: 4,
    gameBets: [spread, implied, ml, { ...ml, bookSource: "implied" }] };
  snapshot.findUnique = jest.fn().mockResolvedValue({ source: "scheduler", computedAt: before, payload });
  const { result } = await getOrComputeSnapshot(db, { now });
  expect(result.gameBets).toEqual([spread, ml]);
  expect(result.totalQualifyingGames).toBe(2);
  expect(payload.gameBets).toHaveLength(4);
});

it("normalizes missing legacy game arrays and invalid cached counts", async () => {
  const { db } = marketDb();
  const snapshot = db.dailyBestBetSnapshot as unknown as Record<string, jest.Mock>;
  const payload = { data: [], totalQualifying: "bad", totalQualifyingGames: -2 };
  snapshot.findUnique = jest.fn().mockResolvedValue({ source: "scheduler", computedAt: before, payload });
  expect(await getOrComputeSnapshot(db, { now })).toMatchObject({
    cached: true, result: { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 },
  });
});
it.each([null, {}, { data: "broken" }, { data: [], gameBets: {} }, { data: [{}], gameBets: [null] }])(
  "recomputes a malformed saved payload without replacing the authoritative board %#", async payload => {
    const { db } = marketDb([forecast]);
    const snapshot = db.dailyBestBetSnapshot as unknown as Record<string, jest.Mock>;
    snapshot.findUnique = jest.fn().mockResolvedValue({ source: "scheduler", computedAt: before, payload });
    snapshot.updateMany = jest.fn();
    snapshot.createMany = jest.fn();
    const read = await getOrComputeSnapshot(db, { now });
    expect(read.cached).toBe(false);
    expect(read.result.gameBets.map(b => b.market)).toEqual(["total", "spread"]);
    expect(snapshot.updateMany).not.toHaveBeenCalled();
    expect(snapshot.createMany).not.toHaveBeenCalled();
  },
);

it("centers back-to-back effects around the training mix without moving the average forecast", async () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({
    predictedTotal: 220, actualTotal: i % 2 ? 224 : 216,
    predictedHomeMargin: 4, actualHomeMargin: i % 2 ? 6 : 2,
    predictedHomeWinProb: 0.6, actualHomeWon: true,
    ctxHomeBackToBack: i % 2 === 0, ctxAwayBackToBack: false,
  }));
  const c = await getCurrentCorrections(dbAs({ matchupPrediction: { findMany: async () => rows } }));
  const evaluate = (homeBackToBack: boolean | null) => applyCorrections(
    { total: 220, homeMargin: 4, homeWinProb: 0.6 }, c, {
      paceVsLeague: null, homeBackToBack, awayBackToBack: false,
      offRatingAvg: null, starOutImpact: null, restDiff: null, defRatingAvg: null,
      h2hTotalDelta: null, formDiff: null,
    });
  const b2b = evaluate(true);
  const rested = evaluate(false);
  expect(c.b2bTotalEffect).toBeGreaterThan(0);
  expect(rested.calibratedTotal - b2b.calibratedTotal).toBeCloseTo(c.b2bTotalEffect, 1);
  expect((rested.calibratedTotal + b2b.calibratedTotal) / 2).toBeCloseTo(220);
  expect((rested.calibratedHomeMargin + b2b.calibratedHomeMargin) / 2).toBeCloseTo(4);
  expect(evaluate(null).calibratedTotal).toBeCloseTo(220);
});

it("does not create a home bet at zero edge or assign an away favorite at zero margin", async () => {
  expect((await resultRow({ calibratedHomeMargin: 5 })).spread.ats).toMatchObject({
    pickTeam: null, pickLine: null, edgePoints: 0, result: "no_pick",
  });
  expect((await resultRow({ calibratedHomeMargin: 0 })).spread).toMatchObject({
    favorite: "Even", ats: { pickTeam: "NYK", pickLine: 5, edgePoints: 5, result: "won" },
  });
});

it("keeps old prices visible but ungraded after a model refresh and uses a matching published snapshot", async () => {
  const later = new Date(+past - 30 * 60_000);
  const refreshed = { predictedAt: later, calibratedHomeMargin: 12 };
  expect(await resultRow(refreshed)).toMatchObject({
    unpairedSpread: { line: -5, book: "Real book" }, spread: { ats: null }, total: null,
  });
  const projection = {
    impliedMargin: 3, impliedTotal: 220, homeWinProb: 0.55,
    markets: { observedAt: later.toISOString(), homeSpread: -4, spreadBook: "Second book" },
  };
  const score = { ...final, matchupAnalyses: [{ generatedAt: later, modelProjection: projection }] };
  expect(await resultRow(refreshed, score)).toMatchObject({
    unpairedSpread: null, spread: { ats: { pickTeam: "NYK", pickLine: 4, book: "Second book", result: "won" } },
  });
  projection.markets.observedAt = past.toISOString();
  expect((await resultRow(refreshed, score)).spread.ats).toBeNull();
  const stale = { ...forecast, predictedAt: now };
  expect((await computeBestBets(marketDb([stale]).db, now)).gameBets).toEqual([]);
});

it("never combines an opening game line with a later locked prediction", async () => {
  (prisma.game.findUnique as jest.Mock).mockResolvedValue(final);
  const predictedAt = new Date(+past - hour);
  (prisma.matchupPrediction.findUnique as jest.Mock)
    .mockResolvedValueOnce({ ...forecast, predictedAt, bookCapturedAt: new Date(+predictedAt - hour) })
    .mockResolvedValueOnce({ ...forecast, predictedAt, bookCapturedAt: predictedAt });
  expect(await getLinesForGame("g")).toMatchObject({ spread: [], total: [] });
  expect((await getLinesForGame("g"))?.spread).toHaveLength(2);
  expect(global.fetch).not.toHaveBeenCalled();
});

it("halts a grading backlog at the first quota denial", async () => {
  const denied = new Prisma.PrismaClientInitializationError("quota exceeded", "6", "P1001");
  const { db, update } = gradeBatch([earlyVote, { ...earlyVote, id: "second" }],
    [final], [{ ...box, gameId: final.id }]);
  update.mockRejectedValueOnce(denied);
  await expect(reconcileExpertPicks(db)).rejects.toBe(denied);
  expect(update).toHaveBeenCalledTimes(1);
});

it("propagates database quota denial before scanning another game and releases the tick lock", async () => {
  const denied = new Prisma.PrismaClientInitializationError("quota exceeded", "6", "P1001");
  const findUnique = jest.fn().mockRejectedValue(denied);
  const findMany = jest.fn().mockResolvedValue([{ id: "g", date: tip }, { id: "b", date: tip }]);
  const db = dbAs({ game: { findMany, findUnique }, expertPick: { findMany: async () => [] } });
  await expect(runRefreshTick(db)).rejects.toBe(denied);
  expect(findUnique).toHaveBeenCalledTimes(1);
  await expect(runRefreshTick(db)).rejects.toBe(denied);
  expect(findUnique).toHaveBeenCalledTimes(2);
});

it("does not grade a row whose price, result, or schedule changed after the batch read", async () => {
  const { db, update } = grade({ vote: { line: 24 } });
  update.mockResolvedValueOnce({ count: 0 });
  expect(await reconcileExpertPicks(db)).toMatchObject({ reconciled: 0, ungradable: 0, errors: [] });
  expect(update.mock.calls[0][0].where).toMatchObject({
    gameId: "g", playerId: "P", fetchedAt: earlyVote.fetchedAt, line: 24, side: "over", stat: "points",
    reconciledAt: null, game: { date: past, homeScore: 110, awayScore: 109,
      playerGameLogs: { some: { playerId: "P", gameId: "g", fetchedAt: box.fetchedAt } } },
  });
});

it("clears source weights after committed grades even if the next batch cannot be read", async () => {
  const ids = Array.from({ length: 201 }, (_, i) => String(i));
  const { db, readGames } = gradeBatch(
    ids.map(id => ({ ...earlyVote, id, gameId: id })),
    [], [{ ...box, gameId: "0", points: 26 }],
  );
  readGames.mockResolvedValueOnce([{ ...final, id: "0" }]).mockRejectedValueOnce(Error("second batch"));
  const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ source: "A", hit: true, _count: 30 }]);
  db.$queryRaw = query;
  expect(await getSourceWeights(db)).toEqual({});
  await expect(reconcileExpertPicks(db)).rejects.toThrow("second batch");
  expect((await getSourceWeights(db)).A).toBeCloseTo(1.5);
  expect(query).toHaveBeenCalledTimes(2);
});


it("requires direct three-stat evidence for a PRA pick", () => {
  const title = "Over 23.5 Pts+Reb";
  expect(supportedPra("Pts+Reb", title)).toBe(false);
  expect(supportedPra("PRA", title)).toBe(false);
  expect(supportedPra("Pts + Reb + Ast", "Over 24 Pts + Reb + Ast")).toBe(true);
});
