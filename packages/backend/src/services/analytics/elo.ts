// NBA ELO — opponent-adjusted, margin-of-victory-weighted, with home-court advantage
// and between-season mean reversion. Pure functions; no DB access.
//
// Algorithm (FiveThirtyEight NBA model):
//   expected = 1 / (1 + 10^((opp - self - hca*isHome)/400))
//   movMult  = (|mov|+3)^0.8 / (7.5 + 0.006*winnerEloDiff)   // dampens blowouts by fav
//   delta    = K * movMult * (actual - expected)
//
// The MoV multiplier is calibrated so it averages ~1 across typical NBA scorelines; e.g.
// a 10-point win between evenly-matched teams yields mult ≈ 1.04, a 3-point win ≈ 0.6,
// a 30-point win ≈ 2.2. Runaway-favorite cap: when a stronger team blows out a weaker
// one, the denominator grows with `winnerEloDiff` so their rating doesn't spiral.
//
// Between seasons, regress each rating: new = regressFactor*old + (1-regressFactor)*meanRating.
// Recency weighting is implicit: each update shifts the rating, so older games' influence decays
// naturally as new updates arrive. Season regression provides the explicit decay across seasons.

export interface EloConfig {
  K: number;
  homeCourtAdvantage: number;
  meanRating: number;
  regressFactor: number; // fraction of prior rating kept across seasons (0..1)
}

export const DEFAULT_ELO_CONFIG: EloConfig = {
  K: 20,
  homeCourtAdvantage: 100,
  meanRating: 1505,
  regressFactor: 0.75,
};

export interface GameResult {
  gameId: string;
  date: Date;
  homeTeamId: string;
  awayTeamId: string;
  homeScore: number;
  awayScore: number;
}

export interface EloUpdate {
  gameId: string;
  date: Date;
  home: TeamUpdate;
  away: TeamUpdate;
}

export interface TeamUpdate {
  teamId: string;
  preRating: number;
  postRating: number;
  delta: number;
  opponentRating: number;
  expectedScore: number;
  actualScore: number; // 1 win, 0 loss, 0.5 tie (rare in NBA regular-season OT rules — none)
  marginOfVictory: number; // signed from this team's perspective (positive = won by N)
  won: boolean;
  isHome: boolean;
}

export function expectedScore(selfRating: number, oppRating: number, homeAdj = 0): number {
  const diff = oppRating - selfRating - homeAdj;
  return 1 / (1 + Math.pow(10, diff / 400));
}

export function movMultiplier(marginOfVictory: number, winnerEloDiff: number): number {
  const absMov = Math.abs(marginOfVictory);
  // Beyond a 1,250-point upset the linear denominator changes sign.
  // Bound the extrapolation so an underdog win never deducts Elo. The
  // replay engine still applies its existing 50-point per-game cap.
  const denom = Math.max(1, 7.5 + 0.006 * winnerEloDiff);
  return Math.pow(absMov + 3, 0.8) / denom;
}

/**
 * Pre-game adjustments. All three sources combine into a single effective
 * rating that's used for expected WP and MoV weighting, but the delta is
 * applied to the UNADJUSTED rating so we don't permanently ding a team for
 * a night their star was out / they were on a back-to-back.
 *
 * - homeMissing / awayMissing: ELO points lost to unavailable players.
 * - homeRestDelta / awayRestDelta: rest-days adjustment (B2B penalty, etc).
 *   Signed — typically negative for the tired team.
 * - homeCourtOverride: per-venue HCA (e.g. Denver altitude ~140 vs league
 *   default ~100). If omitted, uses config.homeCourtAdvantage.
 */
export interface LineupAdjustmentInput {
  homeMissing?: number;
  awayMissing?: number;
  homeRestDelta?: number;
  awayRestDelta?: number;
  homeCourtOverride?: number;
}

export function updateGame(
  game: GameResult,
  homeRating: number,
  awayRating: number,
  config: EloConfig = DEFAULT_ELO_CONFIG,
  lineup: LineupAdjustmentInput = {},
): EloUpdate {
  const { K } = config;
  const hca = lineup.homeCourtOverride ?? config.homeCourtAdvantage;
  const mov = game.homeScore - game.awayScore;
  if (mov === 0) throw new Error(`Tie in NBA game ${game.gameId} is not allowed`);
  const homeWon = mov > 0;
  const homeActual = homeWon ? 1 : 0;
  const awayActual = 1 - homeActual;

  const homeEff =
    homeRating - (lineup.homeMissing ?? 0) + (lineup.homeRestDelta ?? 0);
  const awayEff =
    awayRating - (lineup.awayMissing ?? 0) + (lineup.awayRestDelta ?? 0);

  const homeExpected = expectedScore(homeEff, awayEff, hca);
  const awayExpected = 1 - homeExpected;

  // winner ELO diff for MoV multiplier dampening — uses adjusted ratings
  // so MoV weight reflects who was *actually* expected to win.
  const winnerPre = homeWon ? homeEff + hca : awayEff;
  const loserPre = homeWon ? awayEff : homeEff + hca;
  const winnerDiff = winnerPre - loserPre;
  const mult = movMultiplier(mov, winnerDiff);

  const homeDelta = K * mult * (homeActual - homeExpected);
  const awayDelta = K * mult * (awayActual - awayExpected);

  return {
    gameId: game.gameId,
    date: game.date,
    home: {
      teamId: game.homeTeamId,
      preRating: homeRating,
      postRating: homeRating + homeDelta,
      delta: homeDelta,
      opponentRating: awayRating,
      expectedScore: homeExpected,
      actualScore: homeActual,
      marginOfVictory: mov,
      won: homeWon,
      isHome: true,
    },
    away: {
      teamId: game.awayTeamId,
      preRating: awayRating,
      postRating: awayRating + awayDelta,
      delta: awayDelta,
      opponentRating: homeRating,
      expectedScore: awayExpected,
      actualScore: awayActual,
      marginOfVictory: -mov,
      won: !homeWon,
      isHome: false,
    },
  };
}

export function regressToMean(rating: number, config: EloConfig = DEFAULT_ELO_CONFIG): number {
  return config.regressFactor * rating + (1 - config.regressFactor) * config.meanRating;
}

// Implied win probability for a team against an opponent (used for drift "fair value" comparison)
export function impliedWinProb(selfRating: number, oppRating: number, homeAdj = 0): number {
  return expectedScore(selfRating, oppRating, homeAdj);
}

// Per-venue home-court advantage. Altitude venues (Denver, Utah) have a
// measurably larger HCA; leaguewide average is ~100. Numbers calibrated
// loosely against 538's team-specific HCA estimates.
export const VENUE_HCA_OVERRIDES: Record<string, number> = {
  DEN: 140,
  UTA: 135,
};

export function homeCourtFor(teamAbbrev: string | null | undefined, config: EloConfig = DEFAULT_ELO_CONFIG): number {
  if (!teamAbbrev) return config.homeCourtAdvantage;
  return VENUE_HCA_OVERRIDES[teamAbbrev.toUpperCase()] ?? config.homeCourtAdvantage;
}

// Days-of-rest ELO adjustment. NBA teams on zero-day rest (back-to-back)
// underperform by ~2-3% WP; 3+ days of rest gives a small bump. Values are
// signed from the team's perspective.
export function restDaysAdjustment(daysRest: number | null): number {
  if (daysRest === null || daysRest === undefined) return 0;
  if (daysRest <= 0) return -25; // back-to-back
  if (daysRest === 1) return 0;
  if (daysRest === 2) return 5;
  return 10; // 3+ days
}
