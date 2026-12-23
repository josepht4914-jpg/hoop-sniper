import type { PrismaClient } from "@prisma/client";
import {
  loadCareerVsOpponentDelta,
  loadInjuryReturnContext,
  richTemplateSummary,
} from "../../src/services/analytics/matchupAnalyzer";

const tip = new Date("2026-12-01T03:00:00Z");
const day = 86_400_000;
beforeEach(() => { jest.spyOn(Date, "now").mockReturnValue(+tip + day); });
afterEach(() => { jest.restoreAllMocks(); });
const team = { pace: { shotsPerGame: 88 }, scoring: { avgPointsFor: 110 } };
const scorer = {
  name: "Active Player", team: "home" as const, recentPpg: 20, low: 18.2, mid: 22.1, high: 27.4,
  primaryZone: null, primaryZoneShare: 0,
};
const template: Parameters<typeof richTemplateSummary>[0] = {
  homeName: "Home", awayName: "Away",
  homeTendencies: { offense: [{ zone: "Paint", attempts: 20, made: 10, share: 1, fgPct: 0.5, ePts: 1 }] },
  awayTendencies: { offense: [] },
  homeContext: team, awayContext: team,
  homeVsAwayMismatches: [], awayVsHomeMismatches: [], headToHead: null,
  homeInj: [{ name: "Missing Starter", status: "out", expectedReturn: null, impactValue: 35 }],
  awayInj: [],
  projection: { impliedMargin: 8.5, impliedTotal: 226, homeWinProb: 0.721 },
  playerProjections: [scorer, { ...scorer, name: "Road Player", team: "away", mid: 18.7 }],
};

describe("final matchup template", () => {
  it("uses the eligible cards for both teams, including final ranges and midpoints", () => {
    const summary = richTemplateSummary(template);
    expect(summary).toContain("Missing Starter — out");
    const playerSections = summary.split("## Players to Watch")[1];
    expect(playerSections).not.toContain("Missing Starter");
    expect(playerSections).toContain("**Active Player** (Home)");
    expect(playerSections).toContain("18.2-27.4 points with a midpoint of 22.1");
    expect(playerSections).toContain("2.1 points above his 20.0 PPG baseline");
    expect(playerSections).toContain("**Road Player** (Away)");
    expect(playerSections).toContain("1.3 points below his 20.0 PPG baseline");
  });

  it.each([
    [8.5, "Home is favored by ~8.5", "single-digit"],
    [-9.9, "Away is favored by ~9.9", "single-digit"],
    [-10, "Away is favored by ~10.0", "double-digit"],
    [0, "even game", "even game"],
  ] as const)("describes a final signed margin of %s", (impliedMargin, side, band) => {
    const summary = richTemplateSummary({ ...template, projection: { ...template.projection, impliedMargin } });
    expect(summary).toContain(side);
    expect(summary).toContain(band);
    if (!impliedMargin) expect(summary).not.toContain("is favored");
  });

  it("uses the final home probability even without shot data", () => {
    const summary = richTemplateSummary({ ...template, homeTendencies: { offense: [] } });
    expect(summary).toContain("Home a 72% chance to win");
    expect(summary).not.toContain("ELO");
  });
});

describe("injury return windows", () => {
  function fixture(endDates: Date[], appearances: number) {
    const findFirst = jest.fn(async ({ where }) => {
      const endDate = endDates.find(d => !where.endDate.lte || d <= where.endDate.lte);
      return endDate ? { endDate, gamesMissed: 7 } : null;
    });
    const count = jest.fn().mockResolvedValue(appearances);
    const db = { playerInjuryStint: { findFirst }, playerGameLog: { count } } as unknown as PrismaClient;
    return { db, count };
  }
  it("a later return cannot put the player on a minutes restriction in a replay", async () => {
    const { db, count } = fixture([new Date(+tip + 19 * day)], 0);
    await expect(loadInjuryReturnContext(db, "p", tip)).resolves.toBeNull();
    expect(count).not.toHaveBeenCalled();
  });
  it("a future scheduled game cannot see an injury return that has not happened yet", async () => {
    const { db, count } = fixture([new Date(+tip + 2 * day)], 0);
    await expect(loadInjuryReturnContext(db, "p", new Date(+tip + 3 * day))).resolves.toBeNull();
    expect(count).not.toHaveBeenCalled();
  });
  it("the return game itself is game one even when a later stint exists", async () => {
    const { db, count } = fixture([new Date(+tip + day), tip], 0);
    await expect(loadInjuryReturnContext(db, "p", tip)).resolves.toEqual({ gamesBack: 1, stintLengthGames: 7 });
    expect(count.mock.calls[0][0].where).toMatchObject({
      playerId: "p", minutes: { gt: 0 },
      game: { date: { gte: tip, lt: tip }, homeScore: { gt: 0 }, awayScore: { gt: 0 } },
    });
  });
  it("stops the restriction after three completed appearances", async () => {
    const { db } = fixture([new Date(+tip - 7 * day)], 3);
    await expect(loadInjuryReturnContext(db, "p", tip)).resolves.toBeNull();
  });
});

describe("career opponent attribution", () => {
  it("requires decided games before both now and the target tip", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const db = { playerGameLog: { findMany } } as unknown as PrismaClient;
    await loadCareerVsOpponentDelta(db, "p", "Current", "Old", 20, null, new Date(+tip + 3 * day));
    expect(findMany.mock.calls[0][0].where.game).toMatchObject({
      date: { lt: new Date(+tip + day) }, homeScore: { gt: 0 }, awayScore: { gt: 0 },
      NOT: { homeScore: { equals: expect.anything() } },
    });
  });
  function dbFor(homeTeamId: string, awayTeamId: string, shotTeam: string) {
    const findMany = jest.fn(async ({ where }) => {
      const game = where.game;
      if (!game.OR.some((pair: { homeTeamId?: string; awayTeamId?: string }) =>
        (!pair.homeTeamId || pair.homeTeamId === homeTeamId) &&
        (!pair.awayTeamId || pair.awayTeamId === awayTeamId))) return [];
      if (game.shots?.none?.teamId === shotTeam && game.shots.none.playerId === "p") return [];
      return Array.from({ length: 5 }, (_, n) => ({
        points: 25, minutes: 30, game: { date: new Date(+tip - (n + 1) * day) },
      }));
    });
    return { playerGameLog: { findMany } } as unknown as PrismaClient;
  }
  it.each([["Old", "Third"], ["Current", "Old"]])(
    "excludes prior games playing for the opponent in %s vs %s", async (home, away) => {
      const db = dbFor(home, away, "Old");
      await expect(loadCareerVsOpponentDelta(db, "p", "Current", "Old", 20, null, tip)).resolves.toBeNull();
    },
  );
  it.each([["Old", "Current"], ["Current", "Old"]])(
    "retains genuine prior meetings in %s vs %s", async (home, away) => {
      const db = dbFor(home, away, "Current");
      const result = await loadCareerVsOpponentDelta(db, "p", "Current", "Old", 20, null, tip);
      expect(result?.samples).toBe(5);
      expect(result?.delta).toBeCloseTo(5);
    },
  );
});
