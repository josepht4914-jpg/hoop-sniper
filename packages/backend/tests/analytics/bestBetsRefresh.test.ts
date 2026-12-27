import type { PrismaClient } from "@prisma/client";
import { computeBestBets } from "../../src/services/bestBets/computeBestBets";
import { getOrComputeSnapshot } from "../../src/services/bestBets/bestBetsSnapshot";
import { bestRows } from "../../src/services/analytics/reviewPredictions";
import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";

jest.mock("../../src/services/consensus/expertSourceAccuracy", () => ({
  getSourceWeights: async () => ({}),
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

it("rejects player prices captured at tip", async () => {
  expect((await computeBestBets(setup(null, tip, tip).db, now)).data).toEqual([]);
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

it("refreshes an empty fallback after two minutes and shares concurrent work", async () => {
  const computedAt = new Date(+now - 120_000);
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
