import {
  DEFAULT_FORM_CONFIG,
  computeFormStats,
  FormGameInput,
  templateFormSummary,
} from "../../src/services/analytics/form";

// margin is signed from team perspective: +10 = won by 10, -10 = lost by 10
function game(
  i: number,
  opts: { margin: number; opp: number; daysAgo: number },
): FormGameInput {
  const teamScore = 100 + Math.max(0, opts.margin);
  const opponentScore = 100 + Math.max(0, -opts.margin);
  return {
    gameId: `g${i}`,
    date: new Date(Date.now() - opts.daysAgo * 86400e3),
    opponentTeamId: `opp${i}`,
    opponentRating: opts.opp,
    teamScore,
    opponentScore,
    isHome: i % 2 === 0,
  };
}

describe("computeFormStats", () => {
  it("honors window size", () => {
    const inputs = Array.from({ length: 20 }, (_, i) =>
      game(i, { margin: 5, opp: 1500, daysAgo: i }),
    );
    const stats = computeFormStats(inputs, { ...DEFAULT_FORM_CONFIG, windowSize: 10 });
    expect(stats.gamesConsidered).toBe(10);
    expect(stats.wins).toBe(10);
  });

  it("weighted win pct should exceed raw win pct when recent games are wins and older games are losses", () => {
    const inputs: FormGameInput[] = [
      // newest 5 are wins
      ...Array.from({ length: 5 }, (_, i) => game(i, { margin: 10, opp: 1500, daysAgo: i })),
      // older 5 are losses
      ...Array.from({ length: 5 }, (_, i) =>
        game(5 + i, { margin: -10, opp: 1500, daysAgo: 5 + i }),
      ),
    ];
    const stats = computeFormStats(inputs);
    expect(stats.weightedWinPct).toBeGreaterThan(stats.rawWinPct);
    expect(stats.tags).toContain("improving_recent");
  });

  it("flags weak_schedule_inflation when wins are against low-rated teams", () => {
    const inputs = [
      game(0, { margin: 8, opp: 1350, daysAgo: 0 }),
      game(1, { margin: 5, opp: 1320, daysAgo: 1 }),
      game(2, { margin: 12, opp: 1380, daysAgo: 2 }),
      game(3, { margin: 3, opp: 1400, daysAgo: 3 }),
      game(4, { margin: -20, opp: 1700, daysAgo: 4 }),
    ];
    const stats = computeFormStats(inputs);
    expect(stats.tags).toContain("weak_schedule_inflation");
  });

  it("handles empty input safely", () => {
    const stats = computeFormStats([]);
    expect(stats.gamesConsidered).toBe(0);
    expect(stats.wins).toBe(0);
    expect(stats.rawWinPct).toBe(0);
  });

  it("correctly signs margins for losses", () => {
    const inputs = [game(0, { margin: -15, opp: 1500, daysAgo: 0 })];
    const stats = computeFormStats(inputs);
    expect(stats.games[0].margin).toBe(-15);
    expect(stats.games[0].won).toBe(false);
  });
});

describe("templateFormSummary", () => {
  it("mentions record and opponent quality", () => {
    const inputs = Array.from({ length: 5 }, (_, i) =>
      game(i, { margin: i < 4 ? 8 : -5, opp: 1350, daysAgo: i }),
    );
    const stats = computeFormStats(inputs);
    const summary = templateFormSummary("Test Team", stats);
    expect(summary).toMatch(/Test Team/);
    expect(summary).toMatch(/won 4 of their last 5/);
  });

  it("handles zero games gracefully", () => {
    const stats = computeFormStats([]);
    const summary = templateFormSummary("Empty Team", stats);
    expect(summary).toMatch(/no recent games/);
  });

  it("appends injury notes when provided", () => {
    const inputs = [game(0, { margin: 5, opp: 1500, daysAgo: 0 })];
    const stats = computeFormStats(inputs);
    const summary = templateFormSummary("Team A", stats, ["Star out (ankle)"]);
    expect(summary).toMatch(/Injury notes/);
    expect(summary).toMatch(/Star out/);
  });
});
