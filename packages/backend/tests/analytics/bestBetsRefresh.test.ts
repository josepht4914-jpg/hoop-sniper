import type { PrismaClient } from "@prisma/client";
import { getSourceWeights } from "../../src/services/consensus/expertSourceAccuracy";
import { computeBestBets } from "../../src/services/bestBets/computeBestBets";
import { currentBoard, getOrComputeSnapshot, invalidateProvisional } from "../../src/services/bestBets/bestBetsSnapshot";
import { bestRows, matchupRows } from "../../src/services/analytics/reviewPredictions";
import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";

jest.mock("../../src/services/consensus/expertSourceAccuracy", () => ({
  getSourceWeights: jest.fn().mockResolvedValue({}),
}));
jest.mock("../../src/services/consensus/expertConsensus", () => ({
  SOURCE_TIER: { editorial: "high" },
}));
jest.mock("../../src/services/playoffSeries", () => ({
  filterClosedPlayoffSeries: async (_: unknown, games: unknown[]) => games,
}));

const now = new Date("2026-12-22T21:00:00Z");
const later = new Date(+now + 3_600_000);
const earlier = new Date(+now - 3_600_000);
const tip = new Date(+now - 60_000);
const vote = {
  gameId: "g", playerId: "p", stat: "points", line: 20, source: "A",
  side: "over", rationale: "Over rationale", fetchedAt: earlier,
};
const empty = { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 };
const fallback = { source: "route-fallback", computedAt: earlier, payload: empty };

function setup(existing: unknown = null, date = later, capturedAt = earlier) {
  const game = {
    id: "g", date, homeTeam: { abbreviation: "BOS" }, awayTeam: { abbreviation: "NYK" },
    matchupAnalyses: [{ generatedAt: earlier, playerProjections: [{
      playerId: "p", name: "Player", teamAbbr: "BOS", projectionVersion: "v34", projections: [{
        stat: "points", mid: 30, bookLine: { value: 20, book: "Book", capturedAt: capturedAt.toISOString() },
        marketSignal: { sharpAgreement: true, expertAgree: 7, expertDisagree: 99 },
      }],
    }] }],
  };
  const snapshot = {
    findUnique: jest.fn().mockResolvedValue(existing),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    createMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const games = jest.fn().mockResolvedValue([game]);
  const votes = jest.fn().mockResolvedValue([]);
  const db = {
    game: { findMany: games }, expertPick: { findMany: votes },
    matchupPrediction: { findMany: async () => [] }, dailyBestBetSnapshot: snapshot,
  } as unknown as PrismaClient;
  return { db, snapshot, games, votes, game };
}

it("counts each source once for matching pre-tip player, stat and line and quotes the right side", async () => {
  const { db, votes } = setup(null, tip);
  votes.mockResolvedValue([
    { ...vote, source: "late", fetchedAt: tip },
    { ...vote, source: "editorial", side: "under", rationale: "Under rationale" },
    vote, { ...vote, side: "under", fetchedAt: new Date(+earlier - 5000) },
    { ...vote, source: "B", line: 21 }, { ...vote, source: "C", playerId: "other" },
    { ...vote, source: "D", stat: "assists" }, { ...vote, source: "E", side: "push" },
  ]);
  const result = await computeBestBets(db, now);
  expect(result.data).toHaveLength(1);
  expect(result.data[0]).toMatchObject({
    expertAgree: 1, expertDisagree: 1, expertTopRationale: "Over rationale",
  });
  expect(votes.mock.calls[0][0].orderBy).toEqual({ fetchedAt: "desc" });
});

it.each([[24.7, "lean"], [25.7, "moderate"], [27.7, "strong"]] as const)(
  "classifies a decimal boundary %s without counting a crowd vote twice", async (mid, tier) => {
    const { db, votes, game } = setup();
    const prop = game.matchupAnalyses[0].playerProjections[0].projections[0];
    prop.mid = mid;
    prop.bookLine.value = 20.5;
    votes.mockResolvedValue(["editorial", "crowd"].map(source => ({ ...vote, source, line: 20.5 })));
    const [pick] = (await computeBestBets(db, now)).data;
    expect(pick.strengthTier).toBe(tier);
    expect(pick.rationale).not.toContain("crowd echo");
    expect(pick.score).toBeCloseTo((mid - 20.5) / 4 + 0.5 + 0.8);
  },
);

it("rejects player prices captured at tip", async () => {
  expect((await computeBestBets(setup(null, tip, tip).db, now)).data).toEqual([]);
});

it("keeps a shifted forecast and its first-captured prices out of both pick lists", async () => {
  const { db, game } = setup();
  const summary = {
    issuedTip: later.toISOString(), impliedTotal: 240, impliedMargin: 8,
    markets: { observedAt: earlier.toISOString(), total: 218, totalBook: "A", homeSpread: -2, spreadBook: "A" },
  };
  const analysis = game.matchupAnalyses[0];
  Object.assign(analysis, { modelProjection: summary });
  db.matchupPrediction.findMany = jest.fn().mockResolvedValue([{
    gameId: "g", predictedAt: earlier, bookCapturedAt: earlier,
    predictedTotal: 235, bookTotal: 224, bookTotalBook: "B",
  }]);
  expect((await computeBestBets(db, now)).data).toHaveLength(1);
  expect((await computeBestBets(db, now)).gameBets).toHaveLength(2);
  game.date = new Date(+later + 300_000);
  expect(await computeBestBets(db, now)).toEqual(empty);
  Object.assign(analysis, { modelProjection: { issuedTip: summary.issuedTip } });
  expect(await computeBestBets(db, now)).toEqual(empty);
  Object.assign(game, { updatedAt: now });
  Object.assign(analysis, { modelProjection: null });
  expect(await computeBestBets(db, now)).toEqual(empty);
  // A score update must not hide a legacy pregame pick after tip.
  game.date = tip;
  expect((await computeBestBets(db, now)).data).toHaveLength(1);
});

it.each([
  { isPregame: false }, { capturedAt: undefined }, { capturedAt: "bad" },
  { capturedAt: later.toISOString() }, { book: "unknown" }, { book: "book" }, { book: "" }, { value: 0 },
])("keeps an unverifiable price out of picks and matchup comparisons %#", async changes => {
  const { db, game } = setup();
  const players = game.matchupAnalyses[0].playerProjections;
  Object.assign(players[0], { team: "home" });
  Object.assign(players[0].projections[0].bookLine, changes);
  expect((await computeBestBets(db, now)).data).toEqual([]);
  const rows = matchupRows("BOS", "NYK", null, players,
    earlier.toISOString(), now.toISOString(), later.toISOString());
  expect(rows).toMatchObject([{ market: "points", predicted: 30 }]);
  expect(rows[0].line).toBeUndefined();
});

it("accepts a verified price refresh while excluding invalid cached picks from new reviews", async () => {
  const { db } = setup(null, later, now);
  const result = await computeBestBets(db, now);
  const save = jest.fn();
  const [valid] = result.data;
  expect(valid).toMatchObject({ observedAt: now.toISOString(), generatedAt: earlier.toISOString() });
  result.data.push(
    { ...valid, observedAt: undefined }, { ...valid, observedAt: later.toISOString() },
    { ...valid, bookSource: "unknown" }, { ...valid, bookLine: 0 },
  );
  bestRows(result, now.toISOString(), save);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][2]).toMatchObject({ observed: now.toISOString(), generated: earlier.toISOString() });
});

it.each([
  [{}, "strong"],
  [{ risk: { variabilityWidening: 1.49 } }, "strong"],
  [{ risk: { variabilityWidening: 1.5 } }, "moderate"],
  [{ risk: { variabilityWidening: 1.4999999999999996 } }, "moderate"],
  [{ risk: { injuryReturn: true } }, "moderate"],
  [{ risk: { blowoutReduction: 1.5 } }, "moderate"],
  [{ factors: [{ label: "Blowout risk (favored)", delta: -2 }] }, "moderate"],
  [{ factors: [{ label: "Points · Blowout risk (favored)", delta: -2 }] }, "moderate"],
  [{ factors: [{ label: "Minutes cap (25 of 30)", detail: "Return ramp (game 2)", delta: -1 }] }, "moderate"],
  [{ factors: [{ label: "Minutes cap (27 of 30)", detail: "Blowout truncation -3.0m", delta: -2 }] }, "moderate"],
  [{ factors: [{ label: "Inconsistency penalty", delta: -1.5 }] }, "moderate"],
] as const)("gates Strong for structured risk and older named factors %#", async (changes, tier) => {
  const { db, game, votes } = setup();
  votes.mockResolvedValue([{ ...vote, source: "editorial" }]);
  Object.assign(game.matchupAnalyses[0].playerProjections[0].projections[0], changes);
  const [pick] = (await computeBestBets(db, now)).data;
  expect(pick.strengthTier).toBe(tier);
  expect(pick.rationale).toContain("line moved with the pick");
});

it("retains the same verified quote time for totals and spreads in the review archive", async () => {
  const { db } = setup();
  db.matchupPrediction.findMany = jest.fn().mockResolvedValue([{
    gameId: "g", predictedAt: earlier, bookCapturedAt: earlier,
    predictedTotal: 235, bookTotal: 224, bookTotalBook: "Totals",
    predictedHomeMargin: 7, bookSpreadHome: -2, bookSpreadBook: "Spreads",
  }]);
  const result = await computeBestBets(db, now);
  const save = jest.fn();
  bestRows(result, now.toISOString(), save);
  for (const market of ["margin", "total"]) {
    expect(save).toHaveBeenCalledWith("NYK @ BOS", later.toISOString(),
      expect.objectContaining({ market, observed: earlier.toISOString(), generated: earlier.toISOString(),
        model: "Best Bets legacy" }));
  }
});

it.each([undefined, "bad", now.toISOString()])("requires verified game prices at issuance %#", observedAt => {
  const rows = matchupRows("BOS", "NYK", {
    projectionVersion: PLAYER_PROJECTION_VERSION, homeWinProb: 0.7, impliedMargin: 8, impliedTotal: 230,
    markets: { observedAt, homeSpread: -3, total: 214, spreadBook: "A", totalBook: "B" },
  }, [], earlier.toISOString(), now.toISOString(), later.toISOString());
  expect(rows).toHaveLength(3);
  expect(rows.every(r => r.line == null)).toBe(true);
});

it("preserves each pick's model version and source time across a cached board read", async () => {
  const { db, games, game } = setup();
  const observedAt = new Date(+earlier - 60_000).toISOString();
  const analysis = game.matchupAnalyses[0];
  games.mockResolvedValue([{ ...game, matchupAnalyses: [{
    ...analysis,
    modelProjection: {
      projectionVersion: PLAYER_PROJECTION_VERSION, impliedTotal: 240, impliedMargin: 8,
      markets: { observedAt, total: 218, totalBook: "Book", homeSpread: -2, spreadBook: "Book" },
    },
  }] }]);
  db.matchupPrediction.findMany = jest.fn().mockResolvedValue([{ gameId: "g", predictedAt: earlier }]);
  const result = await computeBestBets(db, now);
  const stored = JSON.parse(JSON.stringify(result));
  const cached = setup({ source: "scheduler", computedAt: now, payload: stored });
  const read = await getOrComputeSnapshot(cached.db, { now: new Date(+now + 600_000) });
  expect(read.cached).toBe(true);
  expect(cached.games).not.toHaveBeenCalled();
  const save = jest.fn();
  const captured = new Date(+now + 600_000).toISOString();
  bestRows(read.result, captured, save);
  expect(save).toHaveBeenCalledTimes(3);
  expect(save).toHaveBeenCalledWith("NYK @ BOS", later.toISOString(), expect.objectContaining({
    model: "Best Bets v34", market: "points", generated: earlier.toISOString(),
    observed: earlier.toISOString(), captured,
  }));
  for (const market of ["margin", "total"]) {
    expect(save).toHaveBeenCalledWith("NYK @ BOS", later.toISOString(), expect.objectContaining({
      model: "Best Bets " + PLAYER_PROJECTION_VERSION, market, generated: earlier.toISOString(),
      observed: observedAt, captured,
    }));
  }
});

it("keeps unclocked legacy picks visible without issuing them again at cache read time", async () => {
  const old = { gameId: "g", gameLabel: "NYK @ BOS", gameDate: later.toISOString() };
  const data = [{ ...old, stat: "points" }];
  const gameBets = [{ ...old, market: "spread", observedAt: earlier.toISOString() }];
  const { db } = setup({ source: "scheduler", computedAt: earlier, payload: { data, gameBets } });
  const { result } = await getOrComputeSnapshot(db, { now });
  expect(result).toMatchObject({ data, gameBets });
  const save = jest.fn();
  bestRows(result, now.toISOString(), save);
  expect(save).not.toHaveBeenCalled();
  result.data[0].generatedAt = later.toISOString();
  result.gameBets[0].generatedAt = later.toISOString();
  bestRows(result, now.toISOString(), save);
  bestRows(result, later.toISOString(), save);
  expect(save).not.toHaveBeenCalled();
});

it("refreshes an empty fallback after fifteen minutes and shares concurrent work", async () => {
  const computedAt = new Date(+now - 15 * 60_000);
  const { db, games, snapshot } = setup({ ...fallback, computedAt });
  const results = await Promise.all([getOrComputeSnapshot(db, { now }), getOrComputeSnapshot(db, { now })]);
  expect(results[0].result.data).toHaveLength(1);
  expect(results[0]).toEqual(results[1]);
  expect(games).toHaveBeenCalledTimes(1);
  expect(snapshot.updateMany.mock.calls[0][0].where).toMatchObject({ computedAt, source: "route-fallback" });
});

it.each(["scheduler", "admin-recompute", "route-fallback"])("keeps %s while authoritative or fresh", async source => {
  const { db, games } = setup({ ...fallback, source, computedAt: source === "route-fallback" ? now : earlier });
  expect((await getOrComputeSnapshot(db, { now })).cached).toBe(true);
  expect(games).not.toHaveBeenCalled();
});

it("keeps original started picks and rejects new picks after tip on refresh", async () => {
  const locked = { gameId: "old", gameDate: earlier.toISOString() };
  const { db } = setup({ ...fallback, payload: { ...empty, data: [locked] } }, tip);
  expect((await getOrComputeSnapshot(db, { now })).result.data).toEqual([locked]);
});

it("returns the authoritative snapshot if an admin writes during refresh", async () => {
  const { db, snapshot } = setup(fallback);
  snapshot.findUnique.mockResolvedValueOnce(fallback).mockResolvedValue({ ...fallback, source: "admin-recompute" });
  snapshot.updateMany.mockResolvedValue({ count: 0 });
  expect(await getOrComputeSnapshot(db, { now })).toMatchObject({ cached: true, source: "admin-recompute", result: empty });
});

it("never promotes a pick to strong when the expert feed goes silent", async () => {
  const { db } = setup();
  const result = await computeBestBets(db, now);
  expect(result.data[0].strengthTier).toBe("moderate");
});

it("a full archived slate cannot displace a new pregame pick", async () => {
  const locked = Array.from({length:25}, (_, i) => ({gameId: "old"+i, gameDate: earlier.toISOString()}));
  const { db } = setup({ ...fallback, payload: { ...empty, data: locked } });
  const picks = (await getOrComputeSnapshot(db, { now })).result.data;
  expect(picks[0].gameId).toBe("g");
  expect(picks.slice(1)).toEqual(locked);
});

it("validates only upcoming saved picks against one schedule and report lookup without rewriting history", async () => {
  const { db, games, game } = setup();
  const result = await computeBestBets(db, now);
  expect(result.data).toHaveLength(1);
  const active = result.data[0];
  const archive = { ...active, gameId: "archive", gameDate: tip.toISOString() };
  const snap = { source: "scheduler" as const, cached: true, slateDate: "2026-12-22",
    result: { ...result, data: [active, archive], totalQualifying: 2 } };
  games.mockClear();
  expect((await currentBoard(db, snap, +now)).data).toEqual([active, archive]);
  expect(games).toHaveBeenCalledTimes(1);
  expect(games).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: { in: ["g"] }, homeScore: null, awayScore: null },
  }));
  for (const rows of [[], [{ ...game, date: new Date(+later - 60_000) }],
      [{ ...game, matchupAnalyses: [{ generatedAt: now }] }]]) {
    games.mockResolvedValueOnce(rows);
    expect((await currentBoard(db, snap, +now)).data).toEqual([archive]);
    expect(snap.result.data).toEqual([active, archive]);
  }
});


it("does not rebuild empty boards every two minutes or load votes on an off day", async () => {
  const { db, games, votes } = setup({ ...fallback, computedAt: new Date(+now - 2 * 60_000) });
  expect((await getOrComputeSnapshot(db, { now })).cached).toBe(true);
  expect(games).not.toHaveBeenCalled();
  games.mockResolvedValue([]);
  expect(await computeBestBets(db, now)).toEqual(empty);
  expect(votes).not.toHaveBeenCalled();
});

it("rejects scored future games and pre-edit expert votes without changing the archived record", async () => {
  const { db, game, games, votes } = setup();
  games.mockResolvedValueOnce([{ ...game, homeScore: 0 }]);
  expect(await computeBestBets(db, now)).toEqual(empty);
  Object.assign(game, { updatedAt: earlier });
  votes.mockResolvedValue([{ ...vote, fetchedAt: new Date(+earlier - 1) }]);
  const result = await computeBestBets(db, now);
  expect(result.data[0].expertAgree).toBe(0);
});

it("skips historical weights when no usable expert vote exists", async () => {
  const { db, votes } = setup();
  const weights = jest.mocked(getSourceWeights);
  weights.mockClear();
  await computeBestBets(db, now);
  votes.mockResolvedValue([{...vote, fetchedAt: later}]);
  await computeBestBets(db, now);
  expect(weights).not.toHaveBeenCalled();
  votes.mockResolvedValue([vote]);
  await computeBestBets(db, now);
  expect(weights).toHaveBeenCalledTimes(1);
});

it.each(["fresh", "old price", "old model", "unstamped", "other tip"])(
  "postponed same-ID picks require a replacement report and prices after the archived tip (%s)", async scenario => {
    const prior = new Date(+now - 30 * 60_000).toISOString();
    const locked = { gameId: "g", gameDate: prior, stat: "points" };
    const payload = { ...empty, data: [locked] };
    const quote = new Date(+now - (scenario === "old price" ? 30 : 5) * 60_000);
    const { db, game, votes } = setup({ ...fallback, payload }, later, quote);
    const generatedAt = scenario === "old model" ? earlier : now;
    const issuedTip = scenario === "other tip" ? prior : later.toISOString();
    Object.assign(game.matchupAnalyses[0], {
      generatedAt, modelProjection: {
        ...(scenario === "unstamped" ? {} : { issuedTip }),
        impliedTotal: 240, impliedMargin: 8,
        markets: { observedAt: quote.toISOString(), total: 218, totalBook: "A" },
      },
    });
    db.matchupPrediction.findMany = jest.fn().mockResolvedValue([{ gameId: "g", predictedAt: now }]);
    votes.mockResolvedValue([vote]);
    const { result } = await getOrComputeSnapshot(db, { now });
    expect(result.data[result.data.length - 1]).toEqual(locked);
    if (scenario === "fresh") {
      expect(result.data).toHaveLength(2);
      expect(result.data[0]).toMatchObject({ gameDate: later.toISOString(), expertAgree: 0 });
      expect(result.gameBets).toMatchObject([{ gameDate: later.toISOString(), market: "total" }]);
    } else {
      expect(result.data).toEqual([locked]);
      expect(result.gameBets).toEqual([]);
    }
  },
);


it("an invalidated fallback cannot insert an empty board after the refresh", async () => {
  const { db, snapshot, games } = setup();
  games.mockImplementationOnce(async () => {
    invalidateProvisional(db);
    return [];
  });
  await expect(getOrComputeSnapshot(db, { now })).rejects.toMatchObject({ statusCode: 503 });
  expect(snapshot.createMany).not.toHaveBeenCalled();
  expect((await getOrComputeSnapshot(db, { now })).result.data).toHaveLength(1);
});
