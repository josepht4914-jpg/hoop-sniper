import type { PrismaClient } from "@prisma/client";
import Fastify from "fastify";
import prisma from "../../src/db";
import { gamesRoutes } from "../../src/routes/games";
import * as analyzer from "../../src/services/analytics/matchupAnalyzer";
import { getLinesForGame } from "../../src/services/lines/sportsbookLines";
import { computeBestBets } from "../../src/services/bestBets/computeBestBets";

jest.mock("../../src/db", () => ({
  __esModule: true,
  default: {
    game: { findUnique: jest.fn(), findMany: jest.fn() },
    matchupAnalysis: { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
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
  ]);
  const result = await app.inject({ url: "/upcoming" });
  expect(result.statusCode).toBe(200);
  expect(result.json().data.map((g: {hasAnalysis: boolean}) => g.hasAnalysis)).toEqual([false, false, true]);
  expect(generate).not.toHaveBeenCalled();
  const select = find.mock.calls[0][0].include.matchupAnalyses.select;
  expect(select).not.toHaveProperty("playerProjections");
  expect(select).not.toHaveProperty("modelProjection");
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
  expect(prisma.matchupAnalysis.upsert).not.toHaveBeenCalled();
});

it("a timed-out refresh cannot overwrite the next successful pregame forecast", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
  try {
    const id = "delayed";
    (prisma.game.findUnique as jest.Mock).mockResolvedValue({ ...game, id, date: future });
    const saved = prisma.matchupAnalysis.upsert as jest.Mock;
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
    expect(saved.mock.calls[0][0].create.summary).toBe("New");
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

it("excludes post-tip predictions and book prices from the best-bets list", async () => {
  const findMany = jest.fn().mockResolvedValue([{ ...game, matchupAnalyses: [] }]);
  const forecast = { gameId: game.id, bookTotal: 210, predictedTotal: 240, predictedAt: earlier, bookCapturedAt: earlier };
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
