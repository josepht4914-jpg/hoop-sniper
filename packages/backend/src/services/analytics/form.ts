// Recent-form engine: exponentially-weighted rolling record for a team, with opponent-ELO
// context and injury-awareness hooks. Pure function — `computeFormStats` takes game results
// and ELO snapshots in memory and returns a stat bundle. DB lookup + Claude writeup live in
// formEngine.ts so this stays easy to unit-test.

export interface FormGameInput {
  gameId: string;
  date: Date;
  opponentTeamId: string;
  opponentRating: number;
  teamScore: number;
  opponentScore: number;
  isHome: boolean;
}

export interface FormGameScored extends FormGameInput {
  won: boolean;
  margin: number;
  weight: number;
}

export interface FormStats {
  gamesConsidered: number;
  wins: number;
  losses: number;
  rawWinPct: number;
  weightedWinPct: number;
  avgMargin: number;
  weightedAvgMargin: number;
  avgOpponentRating: number;
  bottomTierOpponentShare: number; // fraction of wins vs opponents <= 1400 rating
  topTierOpponentShare: number; // fraction of wins vs opponents >= 1600
  games: FormGameScored[];
  // Heuristic sell/hold/buy signals for downstream consumers
  tags: string[];
}

export interface FormConfig {
  windowSize: number; // last N games (default 10)
  halfLifeGames: number; // weight halves every N games going back (default 5)
  bottomTierRatingCutoff: number;
  topTierRatingCutoff: number;
}

export const DEFAULT_FORM_CONFIG: FormConfig = {
  windowSize: 10,
  halfLifeGames: 5,
  bottomTierRatingCutoff: 1400,
  topTierRatingCutoff: 1600,
};

/**
 * games: newest-first array of the team's games. This function slices to the window,
 * applies exponential decay weights (newest=1, decays by half every halfLifeGames),
 * and returns aggregate stats.
 */
export function computeFormStats(
  games: FormGameInput[],
  config: FormConfig = DEFAULT_FORM_CONFIG,
): FormStats {
  const sliced = games.slice(0, config.windowSize);
  const decay = Math.pow(0.5, 1 / config.halfLifeGames);

  const scored: FormGameScored[] = sliced.map((g, i) => {
    const margin = g.teamScore - g.opponentScore;
    return {
      ...g,
      won: margin > 0,
      margin,
      weight: Math.pow(decay, i),
    };
  });

  const wins = scored.filter((g) => g.won).length;
  const losses = scored.length - wins;
  const rawWinPct = scored.length ? wins / scored.length : 0;

  const weightSum = scored.reduce((s, g) => s + g.weight, 0) || 1;
  const weightedWinPct =
    scored.reduce((s, g) => s + g.weight * (g.won ? 1 : 0), 0) / weightSum;
  const weightedAvgMargin = scored.reduce((s, g) => s + g.weight * g.margin, 0) / weightSum;
  const avgMargin = scored.length
    ? scored.reduce((s, g) => s + g.margin, 0) / scored.length
    : 0;
  const avgOpponentRating = scored.length
    ? scored.reduce((s, g) => s + g.opponentRating, 0) / scored.length
    : 0;

  const winsVsBottom = scored.filter(
    (g) => g.won && g.opponentRating <= config.bottomTierRatingCutoff,
  ).length;
  const winsVsTop = scored.filter(
    (g) => g.won && g.opponentRating >= config.topTierRatingCutoff,
  ).length;
  const bottomTierOpponentShare = wins ? winsVsBottom / wins : 0;
  const topTierOpponentShare = wins ? winsVsTop / wins : 0;

  const tags: string[] = [];
  if (wins >= 4 && bottomTierOpponentShare >= 0.6) tags.push("weak_schedule_inflation");
  if (weightedWinPct > rawWinPct + 0.1) tags.push("improving_recent");
  if (weightedWinPct < rawWinPct - 0.1) tags.push("trending_down");
  if (wins >= 3 && topTierOpponentShare >= 0.5) tags.push("quality_wins");
  if (Math.abs(avgMargin) >= 15) tags.push(avgMargin > 0 ? "dominating" : "getting_blown_out");

  return {
    gamesConsidered: scored.length,
    wins,
    losses,
    rawWinPct,
    weightedWinPct,
    avgMargin,
    weightedAvgMargin,
    avgOpponentRating,
    bottomTierOpponentShare,
    topTierOpponentShare,
    games: scored,
    tags,
  };
}

/** Rule-based template used when Claude writeup is unavailable. */
export function templateFormSummary(
  teamName: string,
  stats: FormStats,
  injuryNotes?: string[],
): string {
  if (stats.gamesConsidered === 0) {
    return `${teamName} has no recent games on record.`;
  }
  const parts: string[] = [];
  parts.push(`${teamName} has won ${stats.wins} of their last ${stats.gamesConsidered}`);
  if (stats.tags.includes("weak_schedule_inflation")) {
    parts.push(
      `but a large share of those wins came against bottom-tier opponents (avg opp rating ${stats.avgOpponentRating.toFixed(0)})`,
    );
  } else if (stats.tags.includes("quality_wins")) {
    parts.push(
      `with multiple wins against top-tier opponents (avg opp rating ${stats.avgOpponentRating.toFixed(0)})`,
    );
  } else {
    parts.push(`against an average opponent rating of ${stats.avgOpponentRating.toFixed(0)}`);
  }
  const avgMargin = stats.avgMargin;
  if (avgMargin >= 10) parts.push(`winning by an average of ${avgMargin.toFixed(1)} points`);
  else if (avgMargin <= -10) parts.push(`losing by an average of ${(-avgMargin).toFixed(1)} points`);
  if (stats.tags.includes("trending_down")) parts.push("recent trend is negative");
  if (stats.tags.includes("improving_recent")) parts.push("recent trend is positive");
  let out = parts.join(", ") + ".";
  if (injuryNotes && injuryNotes.length > 0) {
    out += ` Injury notes: ${injuryNotes.slice(0, 3).join("; ")}.`;
  }
  return out;
}
