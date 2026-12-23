import type { PrismaClient } from "@prisma/client";
import {
  applyContextFactorsToProjections,
  buildTeamContext,
  computeContributorVsDefense,
  computeLeagueRanks,
  computeSeriesContext,
  projectAllStats,
} from "../../src/services/analytics/matchupAnalyzer";
import { deriveShotZone } from "../../src/services/ingest/nbaPlayByPlay";
import type { RecentBaselineContext } from "../../src/services/analytics/recentExposure";

const tip = new Date("2025-04-12T02:00:00Z");
function teamFixture(extra: Array<{scope: string; pointsPerGame: number}> = []) {
  const season = { scope: "season", pointsPerGame: 20 };
  const rows = [season, ...extra].map(row => ({
    playerId: "p", gamesPlayed: 30, minutesPerGame: 30, reboundsPerGame: 6,
    assistsPerGame: 5, threesMadePerGame: 2, ...row,
  }));
  const db = {
    team: { findUnique: jest.fn().mockResolvedValue({ name: "Home" }) },
    eloHistory: { findFirst: jest.fn().mockResolvedValue(null) },
    eloRating: { findUnique: jest.fn().mockResolvedValue(null) },
    game: { findMany: jest.fn().mockResolvedValue([]) },
    player: { findMany: jest.fn().mockResolvedValue([{ id: "p", firstName: "Test", lastName: "Player" }]) },
    teamAdvancedStats: { findMany: jest.fn().mockResolvedValue([]) },
    playerStats: { findMany: jest.fn().mockResolvedValue(rows) },
    playerGameLog: { findMany: jest.fn().mockResolvedValue([]) },
    shot: {
      findMany: jest.fn().mockResolvedValue([
        { playerId: "p", made: true, shotType: "2PT Field Goal", shotZone: "Restricted Area", gameId: "g" },
      ]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
  };
  return { db, client: db as unknown as PrismaClient };
}

describe("pregame replay and sparse inputs", () => {
  it("keeps a missing recent window absent instead of inventing a 20% scoring drop", async () => {
    const { client, db } = teamFixture();
    const ctx = await buildTeamContext(client, "H", tip);
    expect(ctx.topContributors[0]).toMatchObject({
      baselinePpg: 20, ppgLast10: 0, ppgLast7: 0, ppgLast5: 0, ppgLast3: 0,
    });
    const [points] = projectAllStats(ctx.topContributors[0], {}, undefined, null);
    expect(points.last7).toBeUndefined();
    expect(points.mid).toBe(20);
    for (const query of [db.playerStats.findMany, db.teamAdvancedStats.findMany]) {
      expect(query.mock.calls[0][0].where).toMatchObject({ season: "2024-25", fetchedAt: { lt: tip } });
    }
    for (const [{ where }] of db.game.findMany.mock.calls) {
      expect(where).toMatchObject({
        date: { lt: tip }, homeScore: { gt: 0 }, awayScore: { gt: 0 }, NOT: expect.anything(),
      });
    }
    expect(db.playerGameLog.findMany.mock.calls[0][0].where.game).toMatchObject({
      date: { lt: tip }, homeScore: { gt: 0 }, awayScore: { gt: 0 }, NOT: expect.anything(),
    });
  });

  it.each(["last5", "last15"])("preserves the %s fallback when logs are empty", async scope => {
    const { client } = teamFixture([{ scope, pointsPerGame: 23 }]);
    const ctx = await buildTeamContext(client, "H", tip);
    expect(ctx.topContributors[0].baselinePpg).toBe(23);
  });

  it("uses the target season at rollover while limiting future games to snapshots available now", async () => {
    const { client, db } = teamFixture();
    const now = new Date("2025-09-30T22:00:00Z");
    const spy = jest.spyOn(Date, "now").mockReturnValue(+now);
    try {
      await computeLeagueRanks(client, new Date("2025-09-30T19:00:00Z"));
      await computeLeagueRanks(client, new Date("2025-10-01T02:00:00Z"));
      const calls = db.teamAdvancedStats.findMany.mock.calls;
      expect(calls[0][0].where).toMatchObject({ season: "2024-25", fetchedAt: { lt: new Date("2025-09-30T19:00:00Z") } });
      expect(calls[1][0].where).toMatchObject({ season: "2025-26", fetchedAt: { lt: now } });
    } finally {
      spy.mockRestore();
    }
  });

  it("omits a traded player's unassignable games in top and bottom defense splits", async () => {
    const { db, client } = teamFixture();
    const row = { playerId: "p", player: { teamId: "H" }, assists: 5, rebounds: 4, threesMade: 3 };
    db.playerGameLog.findMany.mockResolvedValue([
      { ...row, points: 50, game: { homeTeamId: "A", awayTeamId: "D" } },
      { ...row, points: 15, game: { homeTeamId: "A", awayTeamId: "H" } },
      { ...row, points: 20, game: { homeTeamId: "H", awayTeamId: "D" } },
    ]);
    const result = await computeContributorVsDefense(client, ["p"], new Set(["A"]), new Set(["D"]), tip);
    expect(result.p.vsTop).toMatchObject({ games: 1, points: 15 });
    expect(result.p.vsBottom).toMatchObject({ games: 1, points: 20 });
    expect(db.playerGameLog.findMany.mock.calls[0][0].where.game).toMatchObject({
      homeScore: { gt: 0 }, awayScore: { gt: 0 }, NOT: expect.anything(),
      date: { gte: new Date("2024-10-01T00:00:00Z"), lt: tip },
    });
  });

  it("never converts regular-season meetings or a completed series into a closeout", () => {
    const state = { isPlayoff: true, homeWinsBefore: 3, awayWinsBefore: 2 };
    expect(computeSeriesContext(null)).toMatchObject({ inSeries: false, homeCloseout: false });
    expect(computeSeriesContext({ ...state, isPlayoff: false })).toMatchObject({ inSeries: false, homeWins: 0, homeCloseout: false });
    expect(computeSeriesContext({ ...state, homeWinsBefore: 4 })).toMatchObject({ inSeries: false, homeCloseout: false });
    expect(computeSeriesContext(state)).toMatchObject({ inSeries: true, homeCloseout: true, awayElimination: true, homeElimination: false });
    expect(computeSeriesContext({ ...state, awayWinsBefore: 3 })).toMatchObject({ homeCloseout: true, awayCloseout: true });
  });
});

function exposure(n: number) {
  const baseline: RecentBaselineContext = {
    playerId: "p", teammatePresence: new Map(), opponentPresence: new Map(), defenderPresence: new Map(),
    games: Array.from({ length: 7 }, (_, i) => ({
      gameId: String(i), opponentTeamId: i < n ? "A" : "B", shooterTeamId: "H", date: tip, isHome: true,
    })),
  };
  return { baseline, opponentTeamId: "A" };
}
type Contributor = Parameters<typeof projectAllStats>[0];
const scorer = {
  playerId: "p", baselinePpg: 20, primaryZone: "Restricted Area", primaryZoneShare: 0.9,
  recent: { points: { cvL10: 0 } }, splits: { vsOpponent: { sample: 4, points: 28 } },
} as Contributor;
const defense = { "Restricted Area": { ePts: 1.4, share: 0.4 } };

describe("inline adjustments", () => {
  it("applies partial exposure before capping, preserving direction and later independent context", () => {
    // Raw +2.8 from zone, +1.0 from pace, +1.6 from opponent. Only 2/7 is new.
    const [p] = projectAllStats(scorer, defense, undefined, 5, { exposure: exposure(5), isHome: true });
    expect(p).toMatchObject({ mid: 21.5, low: 17.7, high: 25.4, leaning: "over" });
    expect(p.factors.reduce((n, f) => n + f.delta, 0)).toBeCloseTo(5.4 * 2 / 7, 8);
    applyContextFactorsToProjections([p], null, {
      schedule: null, refereeCrew: null, injuryReturn: null, opponentDefRatingDelta: 10,
      opponentTeamId: null, paceSurplus: false, careerVsOpponentDelta: null, foulTroubleHistory: null,
      projectedAbsMargin: null, projectedSignedMargin: null, isPlayoffGame: false,
    }, { baselinePpg: 20, reboundsPerGame: 0, assistsPerGame: 0 });
    // 10 * .04 * (20 / 25) = +0.32, above the 0.2 factor threshold.
    expect(p.mid).toBe(21.8);
  });

  it("reconciles a capped stack and fully removes repeated conditions symmetrically", () => {
    const [capped] = projectAllStats(scorer, defense, undefined, 5);
    expect(capped.mid).toBe(23.6);
    expect(capped.factors.reduce((n, f) => n + f.delta, 0)).toBeCloseTo(3.6);
    const cold = { ...scorer, splits: { vsOpponent: { points: 12, sample: 4 } } } as Contributor;
    const tough = { "Restricted Area": { ePts: 0.7, share: 0.4 } };
    const [neutral] = projectAllStats(cold, tough, undefined, -5, { exposure: exposure(7), isHome: false });
    expect(neutral).toMatchObject({ mid: 20, low: 16.4, high: 23.6, leaning: "neutral" });
    expect(neutral.factors.every(f => f.delta === 0)).toBe(true);
  });

  it("keeps a non-opponent adjustment and scales calibrated factors only once", () => {
    const [p] = projectAllStats(scorer, defense, undefined, 5, {
      exposure: exposure(7), isHome: false, rest: { daysOfRest: 0, isBackToBack: true, isWellRested: false },
      factorCorrections: { "points::Fast-paced matchup": { scale: 2, samples: 25, rawScale: 2 } },
    });
    expect(p.mid).toBe(18.9);
    expect(p.factors.find(f => f.label === "Back-to-back")!.delta).toBeCloseTo(-1.1);
  });

  it("uses the actual ingested above-break label for both opponent defense and shooter diet", () => {
    const zone = deriveShotZone(0, 260, 3);
    const corner = deriveShotZone(-230, 60, 3);
    const player = {
      ...scorer, primaryZone: zone, primaryZoneShare: 0.6, threesMadePerGame: 3,
      recent: { ...scorer.recent, threes: { cvL10: 0 } },
    } as Contributor;
    const props = projectAllStats(player, {
      [zone]: { ePts: 1.25, share: 0.30 }, [corner]: { ePts: 0.8, share: 0.10 },
    }, undefined, null);
    const factor = props.find(s => s.stat === "threes")!.factors.find(f => f.label === "Leaky 3PT defense");
    expect(factor?.delta).toBeCloseTo(0.216);
    expect(factor?.detail).toContain("above-break");
  });
});
