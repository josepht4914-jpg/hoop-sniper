// Apply the same time and score window to all four matchup-effect inputs.
// Ties have appeared in older imports and cannot be decided NBA finals.
export function effectHistory(asOf: Date, since?: Date) {
  return {
    date: { lt: asOf, ...(since ? { gte: since } : {}) },
    homeScore: { gt: 0 },
    awayScore: { gt: 0 },
  };
}

type HistoricalGame = { date: Date; homeScore: number | null; awayScore: number | null };

export function eligibleEffectGame(game: HistoricalGame, asOf: Date, since?: Date) {
  const { date, homeScore, awayScore } = game;
  return date < asOf && (!since || date >= since) &&
    homeScore != null && awayScore != null && homeScore > 0 && awayScore > 0 && homeScore !== awayScore;
}

// PlayerGameLog lacks team-at-game. Never assign a player's current team
// to a historical game in which that team did not participate.
export function playedForSide(game: { homeTeamId: string; awayTeamId: string }, teamId: string | null) {
  return !!teamId && (game.homeTeamId === teamId || game.awayTeamId === teamId);
}
