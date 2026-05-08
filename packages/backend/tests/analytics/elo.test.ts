import {
  DEFAULT_ELO_CONFIG,
  expectedScore,
  impliedWinProb,
  movMultiplier,
  regressToMean,
  updateGame,
} from "../../src/services/analytics/elo";

describe("expectedScore", () => {
  it("equal ratings → 0.5", () => {
    expect(expectedScore(1500, 1500)).toBeCloseTo(0.5, 6);
  });

  it("higher self rating → >0.5", () => {
    expect(expectedScore(1700, 1500)).toBeGreaterThan(0.5);
  });

  it("homeCourtAdvantage shifts probability upward for home team", () => {
    const neutral = expectedScore(1500, 1500);
    const home = expectedScore(1500, 1500, 100);
    expect(home).toBeGreaterThan(neutral);
  });

  it("+400 rating advantage → ~0.91 expected win rate", () => {
    expect(expectedScore(1900, 1500)).toBeCloseTo(0.909, 2);
  });
});

describe("movMultiplier", () => {
  it("larger margins yield larger multipliers against same opponent", () => {
    expect(movMultiplier(20, 100)).toBeGreaterThan(movMultiplier(2, 100));
  });

  it("dampens when winner much stronger (runaway-favorite protection)", () => {
    const upsetMult = movMultiplier(10, -300); // underdog won by 10
    const expectedMult = movMultiplier(10, 300); // favorite won by 10
    expect(upsetMult).toBeGreaterThan(expectedMult);
  });

  it("is positive for any non-zero MoV", () => {
    expect(movMultiplier(1, 0)).toBeGreaterThan(0);
    expect(movMultiplier(30, 0)).toBeGreaterThan(0);
  });
});

describe("updateGame", () => {
  const game = {
    gameId: "g1",
    date: new Date("2026-01-01"),
    homeTeamId: "H",
    awayTeamId: "A",
    homeScore: 110,
    awayScore: 100,
  };

  it("winner gains rating, loser loses rating (zero-sum up to rounding)", () => {
    const u = updateGame(game, 1500, 1500);
    expect(u.home.delta).toBeGreaterThan(0);
    expect(u.away.delta).toBeLessThan(0);
    expect(u.home.delta + u.away.delta).toBeCloseTo(0, 6);
  });

  it("margin of victory increases home's delta when they win by more", () => {
    const close = updateGame({ ...game, homeScore: 101, awayScore: 100 }, 1500, 1500);
    const blowout = updateGame({ ...game, homeScore: 130, awayScore: 100 }, 1500, 1500);
    expect(blowout.home.delta).toBeGreaterThan(close.home.delta);
  });

  it("underdog win yields a bigger rating shift than expected win", () => {
    const favoriteWon = updateGame(game, 1700, 1300);
    const underdogWon = updateGame({ ...game, homeScore: 100, awayScore: 110 }, 1700, 1300);
    expect(Math.abs(underdogWon.home.delta)).toBeGreaterThan(Math.abs(favoriteWon.home.delta));
  });

  it("throws on tie (NBA has no ties)", () => {
    expect(() => updateGame({ ...game, homeScore: 100, awayScore: 100 }, 1500, 1500)).toThrow();
  });

  it("marginOfVictory is signed from team's own perspective", () => {
    const u = updateGame(game, 1500, 1500);
    expect(u.home.marginOfVictory).toBe(10);
    expect(u.away.marginOfVictory).toBe(-10);
  });
});

describe("regressToMean", () => {
  it("pulls high ratings down toward the mean", () => {
    const regressed = regressToMean(1800);
    expect(regressed).toBeLessThan(1800);
    expect(regressed).toBeGreaterThan(DEFAULT_ELO_CONFIG.meanRating);
  });

  it("pulls low ratings up toward the mean", () => {
    const regressed = regressToMean(1200);
    expect(regressed).toBeGreaterThan(1200);
    expect(regressed).toBeLessThan(DEFAULT_ELO_CONFIG.meanRating);
  });

  it("leaves mean-rated teams nearly unchanged", () => {
    expect(regressToMean(DEFAULT_ELO_CONFIG.meanRating)).toBeCloseTo(
      DEFAULT_ELO_CONFIG.meanRating,
      6,
    );
  });
});

describe("impliedWinProb", () => {
  it("Thunder vs Wizards style matchup: strong team >> 0.5 implied prob", () => {
    // OKC roughly 1700, WAS roughly 1350 in a realistic NBA season spread
    const p = impliedWinProb(1700, 1350, 100); // home OKC
    expect(p).toBeGreaterThan(0.85);
  });

  it("returns value in [0, 1]", () => {
    expect(impliedWinProb(1500, 1500)).toBeGreaterThanOrEqual(0);
    expect(impliedWinProb(1500, 1500)).toBeLessThanOrEqual(1);
  });
});
