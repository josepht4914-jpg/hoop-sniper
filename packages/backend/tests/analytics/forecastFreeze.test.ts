import type { PrismaClient } from "@prisma/client";
import Fastify from "fastify";
import prisma from "../../src/db";
import { clearGameCaches, gamesRoutes } from "../../src/routes/games";
import * as analyzer from "../../src/services/analytics/matchupAnalyzer";
import { getLinesForGame } from "../../src/services/lines/sportsbookLines";
import { computeBestBets } from "../../src/services/bestBets/computeBestBets";

jest.mock("../../src/db", () => ({
  __esModule: true,
  default: {
    game: { findUnique: jest.fn(), findMany: jest.fn() },
    matchupAnalysis: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
  withRetry: (read: () => unknown) => read(),
}));
jest.mock("../../src/services/lines/sportsbookLines", () => ({
  fetchUnderdogNba: async () => [],
  getLinesForGame: jest.fn(),
}));
jest.mock("../../src/services/consensus/expertSourceAccuracy", () => ({
  getSourceWeights: async () => ({}),
}));
jest.mock("../../src/services/playoffSeries", () => ({
  filterClosedPlayoffSeries: async (_: unknown, games: unknown[]) => games,
  computeSeriesContexts: async () => new Map(),
}));

const app = Fastify();
const past = new Date(Date.now() - 3600000);
const earlier = new Date(+past - 3600000);
const future = new Date(Date.now() + 3600000);
const game = {
  id: "live", date: past, homeScore: null, awayScore: null,
  homeTeam: { abbreviation: "BOS" }, awayTeam: { abbreviation: "NYK" },
};
const generate = jest.spyOn(analyzer, "analyzeMatchup").mockRejectedValue(new Error("unexpected regen"));
beforeAll(async () => { await app.register(gamesRoutes); });
beforeEach(() => {
  jest.clearAllMocks();
  (prisma.game.findUnique as jest.Mock).mockResolvedValue(game);
});
afterAll(async () => { jest.restoreAllMocks(); await app.close(); });

it("never prewarms a live game with null scores or downloads full projections for the slate", async () => {
  const find = prisma.game.findMany as jest.Mock;
  find.mockResolvedValue([
    { ...game, matchupAnalyses: [] },
    { ...game, id: "retro", matchupAnalyses: [{ generatedAt: past, summary: "too late" }] },
    { ...game, id: "cached", date: future, matchupAnalyses: [{ generatedAt: earlier }] },
    { ...game, id: "moved", matchupAnalyses: [{
      generatedAt: earlier, modelProjection: { issuedTip: new Date(+past + 900000).toISOString() },
      summary: "Wrong tip",
    }] },
  ]);
  const result = await app.inject({ url: "/upcoming" });
  expect(result.statusCode).toBe(200);
  expect(result.json().data.map((g: {hasAnalysis: boolean}) => g.hasAnalysis)).toEqual([false, false, true, false]);
  expect(result.json().data[3].summaryPreview).toBeFalsy();
  expect(generate).not.toHaveBeenCalled();
  const select = find.mock.calls[0][0].include.matchupAnalyses.select;
  expect(select).not.toHaveProperty("playerProjections");
  expect(select.modelProjection).toBe(true);
  expect(result.json().data[3]).not.toHaveProperty("modelProjection");
});

it("reuses the frozen final across refreshes until invalidation", async () => {
  (prisma.game.findUnique as jest.Mock).mockResolvedValue({ ...game, homeScore: 121, awayScore: 104 });
  (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue({ generatedAt: earlier });
  const url = "/live/matchup?refresh=1";
  for (let i = 0; i < 3; i++) expect((await app.inject({ url })).json().data.game.isFinal).toBe(true);
  expect(prisma.game.findUnique).toHaveBeenCalledTimes(1);
  expect(prisma.matchupAnalysis.findUnique).toHaveBeenCalledTimes(1);
  clearGameCaches();
  (prisma.game.findUnique as jest.Mock).mockResolvedValue(game);
  expect((await app.inject({ url })).json().data.game.isFinal).toBe(false);
  expect(prisma.game.findUnique).toHaveBeenCalledTimes(2);
});

it("serves only pregame analysis after tip even on explicit refresh", async () => {
  for (const generatedAt of [null, past, earlier]) {
    (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue(generatedAt ? {
      generatedAt, playerProjections: [{ projectionVersion: "v32" }],
    } : null);
    const result = await app.inject({ url: "/live/matchup?refresh=1" });
    expect(result.statusCode).toBe(generatedAt === earlier ? 200 : 404);
    if (generatedAt === earlier) {
      expect(result.json().cached).toBe(true);
      expect(result.json().data.playerProjections[0].projectionVersion).toBe("v32");
    }
    else expect(result.json().message).toContain("No pregame projection");
  }
  expect(generate).not.toHaveBeenCalled();
  expect(getLinesForGame).not.toHaveBeenCalled();
  expect(prisma.matchupAnalysis.create).not.toHaveBeenCalled();
  expect(prisma.matchupAnalysis.update).not.toHaveBeenCalled();
});

it("a timed-out refresh cannot overwrite the next successful pregame forecast", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
  try {
    const id = "delayed";
    (prisma.game.findUnique as jest.Mock).mockResolvedValue({ ...game, id, date: future });
    (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue(null);
    const saved = prisma.matchupAnalysis.create as jest.Mock;
    saved.mockResolvedValue({ generatedAt: new Date() });
    const report = {
      gameId: id, homeTendencies: {}, awayTendencies: {}, playerProjections: [{}],
      modelProjection: {}, summary: "New",
    } as unknown as analyzer.MatchupReport;
    let finish!: (result: analyzer.MatchupReport) => void;
    generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(report);
    const refresh = () => app.inject({ url: "/" + id + "/matchup?refresh=1" });
    const first = refresh();
    await jest.advanceTimersByTimeAsync(120_000);
    expect((await first).statusCode).toBe(503);
    expect((await refresh()).statusCode).toBe(200);
    finish({ ...report, summary: "Old" });
    await jest.advanceTimersByTimeAsync(1);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved.mock.calls[0][0].data.summary).toBe("New");
  } finally {
    jest.useRealTimers();
  }
});

it("refreshes cached directional calls without re-anchoring or retaining opposite expert votes", async () => {
  const points = {
    stat: "points", mid: 20, leaning: "over", bookLine: { value: 18, book: "A", capturedAt: earlier.toISOString() },
    marketSignal: { expertAgree: 5 },
  };
  const player = { name: "Test Player", leaning: "over", projections: [points] };
  (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue({
    playerProjections: [player], generatedAt: earlier, game: { ...game, date: future },
  });
  (getLinesForGame as jest.Mock).mockResolvedValue({ playerProps: { p: ["A", "B"].map(book => ({
    market: "player_points", playerName: player.name, line: 24, book, fetchedAt: new Date().toISOString(),
  })) } });
  await analyzer.refreshSavedBookLines(prisma, game.id);
  expect(player.leaning).toBe("under");
  expect(points).toMatchObject({ mid: 20, leaning: "under", marketSignal: { movementDelta: 6, sharpAgreement: false } });
  expect(points.marketSignal).not.toHaveProperty("expertAgree");
  expect(prisma.matchupAnalysis.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ gameId: game.id, generatedAt: earlier }),
  }));
});

it("does not backdate, relabel or re-anchor unverified saved quotes on regeneration", async () => {
  const quote = { value: 20, book: "A", capturedAt: earlier.toISOString() };
  const projections = [
    { stat: "points", bookLine: quote, bookLines: [
      { book: "A", line: 20 }, { book: "B", line: 22, capturedAt: earlier.toISOString() },
      { book: "C", line: 25 }, { book: "D", line: 26, capturedAt: past.toISOString() },
    ] },
    { stat: "assists", bookLine: { ...quote, capturedAt: undefined } },
    { stat: "rebounds", bookLine: { ...quote, isPregame: false } },
    { stat: "threes", bookLine: { ...quote, capturedAt: past.toISOString() } },
    { stat: "pra", bookLine: { ...quote, book: "unknown" } },
  ];
  (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue({
    playerProjections: [{ name: "Test Player", projections }],
  });
  const index = await analyzer.loadPreviousBookLines(prisma, game.id, past);
  const [saved] = [...index.values()];
  expect([...saved.keys()]).toEqual(["points"]);
  expect(saved.get("points")?.best).toEqual(quote);
  expect(saved.get("points")?.all.map(b => b.book).sort()).toEqual(["A", "B"]);
});

it("does not use an unverified opener or a future book in refreshed market signals", async () => {
  const points = {
    stat: "points", mid: 20, leaning: "over", bookLine: { value: 18, book: "A", isPregame: false },
    firstBookLine: { value: 15, book: "A" },
  };
  const player = { name: "Test Player", projections: [points] };
  (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue({
    playerProjections: [player], generatedAt: earlier, game: { ...game, date: future },
  });
  const line = { market: "player_points", playerName: player.name, line: 20, fetchedAt: past.toISOString() };
  (getLinesForGame as jest.Mock).mockResolvedValue({ playerProps: { p: [
    { ...line, book: "A" }, { ...line, book: "B", fetchedAt: future.toISOString() },
    { ...line, book: "C", isPregame: false }, { ...line, book: "D", fetchedAt: undefined },
  ] } });
  await analyzer.refreshSavedBookLines(prisma, game.id);
  expect(points).toMatchObject({
    bookLine: { book: "A", capturedAt: past.toISOString() }, firstBookLine: null,
    marketSignal: { bookCount: 1, movementDelta: null, sharpAgreement: null },
  });
});

it("excludes post-tip predictions and book prices from the best-bets list", async () => {
  const findMany = jest.fn().mockResolvedValue([{ ...game, matchupAnalyses: [] }]);
  const forecast = { gameId: game.id, bookTotal: 210, bookTotalBook: "Test book",
    predictedTotal: 240, predictedAt: earlier, bookCapturedAt: earlier };
  const client = {
    game: { findMany },
    expertPick: { groupBy: async () => [], findMany: async () => [] },
    matchupPrediction: { findMany: async () => [
      forecast, { ...forecast, predictedAt: past }, { ...forecast, bookCapturedAt: past },
    ] },
  } as unknown as PrismaClient;
  const result = await computeBestBets(client);
  expect(result.gameBets).toHaveLength(1);
  expect(findMany.mock.calls[0][0].include.matchupAnalyses.select).toEqual({
    generatedAt: true, playerProjections: true, modelProjection: true,
  });
});

it("a newer scheduled revision wins against a slow request and keeps its own snapshots", async () => {
  const id = "worker-won";
  const stageWrite = jest.fn();
  const db = prisma as unknown as { $transaction: jest.Mock };
  db.$transaction = jest.fn(work => work(prisma));
  (prisma.game.findUnique as jest.Mock).mockResolvedValue({ ...game, id, date: future });
  (prisma.matchupAnalysis.findUnique as jest.Mock).mockResolvedValue({ generatedAt: earlier });
  (prisma.matchupAnalysis.update as jest.Mock).mockRejectedValueOnce({ code: "P2025" });
  generate.mockImplementationOnce(async (_client, _id, options) => {
    options?.stage?.(stageWrite);
    return { homeTendencies: {}, awayTendencies: {}, playerProjections: [{}] } as unknown as analyzer.MatchupReport;
  });
  const response = await app.inject({ url: "/" + id + "/matchup?refresh=1" });
  expect(response.statusCode).toBe(409);
  expect(prisma.matchupAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { gameId: id, generatedAt: earlier },
  }));
  expect(stageWrite).not.toHaveBeenCalled();
});
