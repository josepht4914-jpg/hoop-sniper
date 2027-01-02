import type { PrismaClient } from "@prisma/client";
import {
  applyCorrections, fixedGamePrediction, getCalibrationSummary, getCurrentCorrections,
} from "../../src/services/analytics/calibration";
import {
  finalMarginProbability, LIVE_FACTOR_CORRECTIONS, projectAllStats,
} from "../../src/services/analytics/matchupAnalyzer";
import {
  deriveFactorCorrections, getFactorCorrections, recordPlayerPropPredictions, resolveCorrection,
} from "../../src/services/analytics/playerPropCalibration";
import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";

const raw = { total: 222, homeMargin: 0, homeWinProb: 0.5 };
const fixture = (probability: number) => Array.from({ length: 100 }, (_, i) => {
  const d = i % 2 === 0 ? 1 : -1;
  return {
    predictedTotal: raw.total, actualTotal: raw.total - 2 * d,
    predictedHomeMargin: 0, predictedHomeWinProb: probability,
    actualHomeMargin: i < 60 ? 10 : -10, actualHomeWon: i < 60,
    ctxPaceVsLeague: 2 * d, ctxOffRatingAvg: 4 * d,
    ctxDefRatingAvg: 4 * d, ctxH2HTotalDelta: 8 * d,
  };
});
function database(rows: unknown[]) {
  const read = jest.fn().mockResolvedValue(rows);
  const db = {
    matchupPrediction: { findMany: read, count: jest.fn().mockResolvedValue(rows.length) },
  } as unknown as PrismaClient;
  return { db, read };
}

it("keeps overlapping residual fits and both estimates of home bias out of the live forecast", async () => {
  const { db } = database(fixture(0.5));
  const fit = await getCurrentCorrections(db);
  const candidate = applyCorrections(raw, fit, {
    paceVsLeague: 2, offRatingAvg: 4, defRatingAvg: 4, h2hTotalDelta: 8,
    homeBackToBack: null, awayBackToBack: null, starOutImpact: null, restDiff: null, formDiff: null,
  });
  // This intentionally pathological fit has a larger error than the raw total.
  expect(Math.abs(candidate.calibratedTotal - 220)).toBeGreaterThan(2);
  expect(fit.homeMarginAdjust).toBeGreaterThan(0);
  expect(fit.homeWinProbAdjust).toBeGreaterThan(0);
  const fixed = fixedGamePrediction(raw);
  expect(fixed).toMatchObject({
    calibratedTotal: 222, calibratedHomeMargin: 0,
    correctionVersion: `v7-pregame:${PLAYER_PROJECTION_VERSION}:fixed`,
  });
  expect(finalMarginProbability(fixed.calibratedHomeMargin)).toBe(0.5);
});

it("scores every probability but does not turn a coin flip into a home win", async () => {
  const pass = fixture(0.5)[0];
  const away = fixture(0.4)[65];
  const mixed = await getCalibrationSummary(database([pass, away]).db);
  expect(mixed).toMatchObject({
    rollingSampleSize: 2, rollingPickCount: 1, rollingWinPct: 1,
    recentGames: [{ pickedWinner: null }, { pickedWinner: true }],
  });
  expect(mixed.rollingBrier).toBeCloseTo((0.25 + 0.16) / 2);
  expect(await getCalibrationSummary(database([pass]).db)).toMatchObject({
    rollingSampleSize: 1, rollingPickCount: 0, rollingWinPct: null, rollingBrier: 0.25,
  });
});

it("reports 0.24 Brier for a reliable 60% bin without pulling it toward a coin flip", async () => {
  const { db, read } = database(fixture(0.6));
  const fit = await getCurrentCorrections(db);
  expect(fit.mae.winProbBrier).toBeCloseTo(0.24);
  expect(fit.winProbBlend).toBe(0);
  const summary = await getCalibrationSummary(db);
  expect(summary).toMatchObject({
    adaptiveMode: "diagnostic-only", projectionVersion: PLAYER_PROJECTION_VERSION,
    totalOffsetActive: 0, marginScaleActive: 1, winProbBlendActive: 0,
  });
  expect(summary.contextSlopes.paceTotal).not.toBe(0);
  for (const [arg] of read.mock.calls) {
    expect(arg.where.correctionVersion.startsWith).toBe(`v7-pregame:${PLAYER_PROJECTION_VERSION}:`);
  }
});

it("prevents a lucky directional run from amplifying a live factor while preserving fixed exclusions", () => {
  const now = new Date("2026-04-15T00:00:00Z");
  const factor = "Fast-paced matchup";
  const fit = deriveFactorCorrections(Array.from({ length: 15 }, (_, i) => ({
    gameId: String(i), stat: "points", predictedMid: 21, baseline: 20,
    factors: [{ label: factor, delta: 1 }], actualValue: 28, reconciledAt: now,
    bookLine: null, dnp: false, hitOver: null,
  })), +now);
  expect(fit["points::" + factor].scale).toBeGreaterThan(1);
  const player = { baselinePpg: 20, recent: { points: { cvL10: 0 } } } as Parameters<typeof projectAllStats>[0];
  const [live] = projectAllStats(player, {}, undefined, 10, { factorCorrections: LIVE_FACTOR_CORRECTIONS });
  const [diagnostic] = projectAllStats(player, {}, undefined, 10, { factorCorrections: fit });
  expect(live.mid).toBe(22);
  expect(diagnostic.mid).toBeGreaterThan(live.mid);
  expect(resolveCorrection("points", "Elimination game", LIVE_FACTOR_CORRECTIONS)?.scale).toBe(0);
});

it("stamps factor arrays and excludes legacy, old and mixed-version rows from the diagnostic sample", async () => {
  const hour = 3_600_000;
  const now = Date.now();
  const createMany = jest.fn().mockResolvedValue({ count: 1 });
  const findMany = jest.fn().mockResolvedValue([]);
  const db = {
    game: { findUnique: async () => ({ date: new Date(now + hour), homeScore: null, awayScore: null }) },
    injuryReport: { findMany: async () => [] },
    playerPropPrediction: { findMany, createMany },
  } as unknown as PrismaClient;
  const factor = { label: "Pace", delta: 1, rawDelta: 1 };
  await recordPlayerPropPredictions(db, "g", [{
    stat: "points", playerId: "p", position: null, minutesPerGame: 30, predictedLow: 18,
    predictedMid: 21, predictedHigh: 24, baseline: 20, leaning: "over", bookLine: 19.5,
    bookLineSource: "B", factors: [factor],
  }]);
  const [saved] = createMany.mock.calls[0][0].data;
  expect(saved.factors).toEqual([{ ...factor, projectionVersion: PLAYER_PROJECTION_VERSION }]);
  const old = { ...factor, projectionVersion: "v35" };
  findMany.mockResolvedValue([saved.factors, [factor], [old], [...saved.factors, old]].map((factors, i) => ({
    ...saved, gameId: String(i), factors, predictedAt: new Date(now - 3 * hour),
    game: { date: new Date(now - 2 * hour) }, reconciledAt: new Date(now - hour),
    actualValue: 23, dnp: false, hitOver: true,
  })));
  const fit = await getFactorCorrections(db);
  expect(fit["points::Pace"].samples).toBe(1);
});
