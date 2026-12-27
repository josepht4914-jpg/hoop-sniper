import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";
import type { PrismaClient } from "@prisma/client";
import {
  applyCorrections, getCurrentCorrections, getCalibrationSummary,
  NEUTRAL_CORRECTIONS, recordPrediction, reconcilePredictions,
} from "../../src/services/analytics/calibration";
import { computeH2HMonteCarloAnchor } from "../../src/services/analytics/gameH2HMonteCarlo";
import {
  getHomeCourtResiduals, invalidateHomeCourtCache,
} from "../../src/services/analytics/homeCourtResiduals";
import { finalScore } from "../../src/services/ingest/nbaStats";

const forecast = applyCorrections({ total: 201, homeMargin: 3, homeWinProb: 0.6 }, NEUTRAL_CORRECTIONS);
const past = new Date("2020-02-03T00:00:00Z");
const future = new Date(Date.now() + 86400000);

describe("game-level forecast integrity", () => {
  it("requires a final, valid, non-tied score, even when the live total looks plausible", () => {
    expect(finalScore(2, 110, 109)).toBeNull();
    expect(finalScore(1, "110", "109")).toBeNull();
    expect(finalScore(3, 110, 110)).toBeNull();
    expect(finalScore(3, 110, null)).toBeNull();
    expect(finalScore(3, 110, 10.5)).toBeNull();
    expect(finalScore("3", "110", "109")).toEqual({ homeScore: 110, awayScore: 109 });
  });

  it("cannot write or overwrite a snapshot after tip, after scoring, or after reconciliation", async () => {
    for (const [date, homeScore, reconciledAt] of [
      [past, null, null], [past, 120, null], [future, 10, null], [future, null, past],
    ]) {
      for (const exists of [true, false]) {
        if (!exists && reconciledAt) continue;
        const prisma = {
          game: { findUnique: async () => ({ date, homeScore, awayScore: null }) },
          matchupPrediction: {
            findUnique: async () => exists ? { id: "p", reconciledAt } : null,
            create: () => { throw Error("unexpected create"); },
            updateMany: () => { throw Error("unexpected update"); },
          },
        } as unknown as PrismaClient;
        await recordPrediction(prisma, "g", forecast);
      }
    }
  });

  it("timestamps each pregame refresh but preserves the first captured line", async () => {
    const writes: unknown[] = [];
    const prisma = {
      game: { findUnique: async () => ({ date: future, homeScore: null, awayScore: null }) },
      matchupPrediction: {
        findUnique: async () => ({ id: "p", reconciledAt: null, bookSpreadHome: -3 }),
        updateMany: (q: unknown) => writes.push(q),
      },
    } as unknown as PrismaClient;
    await recordPrediction(prisma, "g", forecast, { homeSpread: -5, spreadBook: "B" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      where: { id: "p", reconciledAt: null },
      data: { predictedAt: expect.any(Date), predictedTotal: 201 },
    });
    expect(writes[0]).not.toHaveProperty("data.bookSpreadHome");
  });

  it("rejects snapshots at tip-off and tied games during reconciliation", async () => {
    const writes: unknown[] = [];
    const prisma = {
      matchupPrediction: {
        findMany: async () => ["late", "tie", "valid"].map((gameId) => ({
          id: gameId, predictedAt: gameId === "late" ? past : new Date(+past - 1000),
          game: { date: past, homeScore: 110, awayScore: gameId === "tie" ? 110 : 109 },
        })),
        updateMany: (q: unknown) => { writes.push(q); return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    expect(await reconcilePredictions(prisma)).toEqual({ pending: 1, skipped: 1, reconciled: 1 });
    expect(writes[0]).toMatchObject({ where: { id: "valid" }, data: { actualTotal: 219 } });
  });

  it("reads 500 pending games together and leaves a concurrent score edit for the next pass", async () => {
    const predictedAt = new Date(+past - 1000);
    const final = { date: past, homeScore: 111, awayScore: 107 };
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: String(i), predictedAt,
      game: i < 2 ? final : { date: future, homeScore: null, awayScore: null },
    }));
    const findMany = jest.fn().mockResolvedValue(rows);
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const prisma = { matchupPrediction: { findMany, updateMany } } as unknown as PrismaClient;
    expect(await reconcilePredictions(prisma)).toEqual({ pending: 498, skipped: 1, reconciled: 1 });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: { reconciledAt: null },
      select: { game: { select: { date: true, homeScore: true, awayScore: true } } },
    });
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: "0", predictedAt, reconciledAt: null, game: final },
      data: { actualTotal: 218, actualHomeMargin: 4, actualHomeWon: true },
    });
  });

  it("uses pre-tip reconciliations and fits residuals against the applied slope", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => {
      const x = i % 2 ? 1 : 3;
      return {
        predictedHomeMargin: x, actualHomeMargin: 2 * x,
        actualHomeWon: true, predictedHomeWinProb: 0.6,
        predictedTotal: 210, actualTotal: 210, ctxPaceVsLeague: x - 2,
      };
    });
    const prisma = {
      matchupPrediction: {
        findMany: async (query: unknown) => {
          expect(query).toMatchObject({
            where: { reconciledAt: { lt: past }, correctionVersion: { startsWith: `v7-pregame:${PLAYER_PROJECTION_VERSION}:` } },
          });
          return rows;
        },
      },
    } as unknown as PrismaClient;
    const c = await getCurrentCorrections(prisma, past);
    expect(c.marginScale).toBeCloseTo(1.5);
    expect(c.homeMarginAdjust).toBeCloseTo(100 / 120);
    expect(c.paceMarginSlope).toBeCloseTo(-0.5 * 100 / 130);
  });

  it("reports the rolling sample separately from the lifetime count", async () => {
    const prisma = {
      matchupPrediction: {
        findMany: async () => [{
          predictedHomeMargin: 1, actualHomeMargin: -2, actualHomeWon: false,
          predictedHomeWinProb: 0.75, predictedTotal: 214, actualTotal: 210,
        }],
        count: async () => 100,
      },
    } as unknown as PrismaClient;
    expect(await getCalibrationSummary(prisma)).toMatchObject({
      rollingSampleSize: 1, reconciledCount: 100, rollingWinPct: 0,
      rollingBrier: 0.5625, rollingMarginMae: 3, rollingTotalMae: 4,
    });
  });

  it("isolates historical home-court residuals from the live cache and today's ratings", async () => {
    invalidateHomeCourtCache();
    let calls = 0;
    const prisma = {
      eloHistory: {
        findMany: async (q: unknown) => {
          if (++calls === 1) return [];
          expect(q).toMatchObject({ where: { isHome: true, gameDate: { lt: past } } });
          return [{
            game: { homeTeamId: "H", awayTeamId: "A" },
            preRating: 1528, opponentRating: 1500, marginOfVictory: 5,
          }];
        },
      },
    } as unknown as PrismaClient;
    await getHomeCourtResiduals(prisma);
    const result = await getHomeCourtResiduals(prisma, past);
    expect(result.leagueAvgHomeBoost).toBe(4);
    expect(result.leagueAvgRoadDelta).toBe(-4);
    expect((await getHomeCourtResiduals(prisma)).totalGames).toBe(0);
    invalidateHomeCourtCache();
  });

  it("uses an exact H2H mean and excludes future roster logs", async () => {
    const prisma = {
      game: {
        findUnique: async () => ({ date: past, homeTeamId: "H", awayTeamId: "A" }),
        findMany: async () => [101, 111, 121].map((homeScore, i) => ({
          date: new Date(+past - (i + 1) * 86400000), id: String(i),
          homeTeamId: "H", homeScore, awayScore: 100,
        })),
      },
      playerGameLog: {
        findMany: async (q: { where: { playerId?: unknown } }) => {
          if (q.where.playerId) expect(q).toMatchObject({ where: { game: { date: { lt: past } } } });
          return [];
        },
      },
      player: { findMany: async () => [] },
      injuryReport: { findMany: async () => [] },
    } as unknown as PrismaClient;
    expect(await computeH2HMonteCarloAnchor(prisma, "g", 5, 205)).toMatchObject({
      empiricalHomeMargin: 11, empiricalTotal: 211, marginAdjust: 2, totalAdjust: 2,
    });
  });
});
