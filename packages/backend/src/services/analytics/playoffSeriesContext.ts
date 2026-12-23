// Playoff series state + Game-7-aware margin shrinkage.
//
// Why this exists: by Game 7 of a tight playoff series, season-long
// team-strength averages over-state the predicted margin. Both teams
// have adjusted to each other; gameplans have run out; the outcome
// regresses toward "two desperate teams playing under pressure"
// rather than "season-long X pts better team beats Y". Empirical
// data: NBA Game 7 absolute margins average ~9-10 pts vs ~12-13 for
// other playoff games — a ~25-30% compression. ESPN's BPI / 538's
// Elo derivative apply similar in-series shrinkage. Books also
// tighten Game 7 spreads even when prior games were blowouts.
//
// Three series-aware adjustments emitted as factors so the operator
// can see exactly why a projected margin compressed:
//
//   1. Game 7 shrink (0.55× margin) — when this game IS Game 7
//   2. Series convergence (0.85× margin) — Game 5+ in a competitive
//      series (2-2 / 3-2 / 2-3 / 3-3)
//   3. Recent momentum — shifts margin toward the team that won the
//      last 2 in-series games. Capped at ±5 pts.
//
// Each factor's ACTUAL coefficient is calibrated by the existing
// FactorCorrections loop. The constants below are nominal initial
// emissions; they get scaled to the empirical ratio over time.

import type { PrismaClient } from "@prisma/client";

import { isPlayoffGame, SERIES_WINDOW_MS } from "../playoffSeries";
import { isEloFinal } from "./eloEngine";

export interface PlayoffSeriesState {
  // True when this game is a playoff game; false for regular season.
  isPlayoff: boolean;
  // 1-7 — game number in the current series. 0 if undeterminable.
  gameNumber: number;
  // Wins so far for HOME team (this game's home team).
  homeWinsBefore: number;
  // Wins so far for AWAY team.
  awayWinsBefore: number;
  // Most-recent (up to) 3 in-series margins from the HOME team's
  // perspective. Positive = home team won by N; negative = away.
  // First element is most recent.
  last3HomeMargins: number[];
  // True when this game is Game 7 of the series (series 3-3 entering).
  isGame7: boolean;
  // True when series is 2-2, 3-2, 2-3, or 3-3 entering this game —
  // i.e., both teams have at least 2 wins and the series is alive.
  isCompetitiveLateGame: boolean;
  // Sum of last-2 margins (home perspective) — drives the momentum
  // factor. +14 means home won the last two by avg 7. -14 means away.
  // 0 when fewer than 2 in-series games have been played.
  recentMomentum: number;
}

// Compute series state for a game by looking at prior playoff H2H
// games between the same two teams. Returns isPlayoff=false (and zeros)
// for regular-season games. Single Prisma query — cheap.
export async function loadPlayoffSeriesState(
  prisma: PrismaClient,
  gameId: string,
): Promise<PlayoffSeriesState> {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { id: true, date: true, externalId: true, homeTeamId: true, awayTeamId: true },
  });
  if (!game || !isPlayoffGame(game.externalId)) {
    return {
      isPlayoff: false,
      gameNumber: 0,
      homeWinsBefore: 0,
      awayWinsBefore: 0,
      last3HomeMargins: [],
      isGame7: false,
      isCompetitiveLateGame: false,
      recentMomentum: 0,
    };
  }
  // Prior playoff games between these two teams within the last 45 days.
  // 45 days is a generous window — a series usually plays out in 14-21
  // days, but conference finals into Finals can extend, AND postponed
  // games can stretch a series beyond 30 days (the 2017 Pelicans fire
  // postponement precedent). The previous 30-day window silently
  // truncated those — gameNumber undercounted (M1 audit).
  //
  // M1 fix: do NOT filter on `homeScore: { not: null }` for the
  // gameNumber count. A scheduled-and-tipped playoff game IS Game N in
  // the series whether or not its score has finished ingesting yet.
  // The previous filter was the cause of `isGame7` failing to detect a
  // real Game 7 during the ~5-30 min window between game-end and
  // score-ingest — exactly when users hit the matchup endpoint.
  const since = new Date(game.date.getTime() - SERIES_WINDOW_MS);
  const priorGames = await prisma.game.findMany({
    where: {
      date: { gte: since, lt: game.date },
      OR: [
        { homeTeamId: game.homeTeamId, awayTeamId: game.awayTeamId },
        { homeTeamId: game.awayTeamId, awayTeamId: game.homeTeamId },
      ],
    },
    select: {
      externalId: true,
      homeTeamId: true,
      homeScore: true,
      awayScore: true,
      date: true,
    },
    orderBy: { date: "desc" },
  });
  const playoffPrior = priorGames.filter((g) => isPlayoffGame(g.externalId));
  // gameNumber counts ALL prior playoff games between these teams,
  // even those whose scores haven't finished ingesting yet.
  const gameNumber = playoffPrior.length + 1;
  // Win/loss counting + recentMomentum REQUIRE both scores to be
  // present (M1 dual-null guard for the `?? 0` defaults at line 111
  // of the prior version — those defaults silently injected 0-0
  // "ties" into the recentMomentum mean as soon as the homeScore
  // filter was relaxed for gameNumber).
  let homeWins = 0;
  let awayWins = 0;
  const last3HomeMargins: number[] = [];
  for (const g of playoffPrior) {
    if (+g.date >= Date.now() || !isEloFinal(g)) continue;
    const isThisGameHomeTeamHome = g.homeTeamId === game.homeTeamId;
    const homeMargin = g.homeScore! - g.awayScore!;
    // Convert to the perspective of THIS game's home team.
    const marginFromHomePerspective = isThisGameHomeTeamHome ? homeMargin : -homeMargin;
    // M2 fix: explicit < 0 / > 0 / == 0 — a tie (impossible in NBA but
    // possible if data is corrupted) previously defaulted to away.
    if (marginFromHomePerspective > 0) homeWins++;
    else if (marginFromHomePerspective < 0) awayWins++;
    // ties: skip silently (data corruption — neither team gets credit).
    if (last3HomeMargins.length < 3) last3HomeMargins.push(marginFromHomePerspective);
  }
  // Game 7 requires 3-3 entering AND BOTH prior scores recorded so
  // the win counts are trustworthy.
  const isGame7 = gameNumber === 7 && homeWins === 3 && awayWins === 3;
  const isCompetitiveLateGame =
    gameNumber >= 5 && gameNumber <= 7 && homeWins >= 2 && awayWins >= 2 && homeWins < 4 && awayWins < 4;
  const recentMomentum =
    last3HomeMargins.length >= 2
      ? last3HomeMargins[0] + last3HomeMargins[1]
      : 0;
  return {
    isPlayoff: true,
    gameNumber,
    homeWinsBefore: homeWins,
    awayWinsBefore: awayWins,
    last3HomeMargins,
    isGame7,
    isCompetitiveLateGame,
    recentMomentum,
  };
}

// Apply series-aware adjustments to a (margin, winProb) pair. Returns
// the adjusted values + a list of factor descriptions (label + delta)
// so callers can surface the reasoning. Pure function — no IO.
//
// The shrink coefficients are nominal emissions. Each emit goes
// through the calibration loop as a factor with a known label, and
// over time the empirical scale converges to the right magnitude.
// If Game-7 shrink turns out to be 0.4 (more aggressive than 0.55),
// the calibration will pull the next emission toward that.
export interface SeriesAdjustmentResult {
  marginAdjust: number; // additive (delta on home margin)
  winProbAdjust: number; // additive (delta on home win prob, +/-)
  factors: Array<{
    label: string;
    marginDelta: number;
    detail: string;
  }>;
}

export function applyPlayoffSeriesAdjustments(
  predictedMargin: number,
  state: PlayoffSeriesState,
): SeriesAdjustmentResult {
  if (!state.isPlayoff) {
    return { marginAdjust: 0, winProbAdjust: 0, factors: [] };
  }
  let marginAdjust = 0;
  let winProbAdjust = 0;
  const factors: Array<{ label: string; marginDelta: number; detail: string }> = [];

  // 1. Game 7 shrink — most evidence-backed. Empirical NBA data:
  //    Game 7 absolute margins ~25-30% smaller than other playoff
  //    games. We initially shrink by 45% (× 0.55) — calibration loop
  //    will tune this from reconciled outcomes.
  if (state.isGame7) {
    const target = predictedMargin * 0.55;
    const delta = target - predictedMargin;
    marginAdjust += delta;
    factors.push({
      label: "Game 7 — series tied",
      marginDelta: delta,
      detail: `Series tied 3-3; Game 7 margins historically run ~30% tighter than series average. Margin shrunk toward 0 by 45%.`,
    });
    // Slight win-prob shrink toward 50% — Game 7s are higher variance.
    const wpShrink = -0.05 * Math.sign(predictedMargin);
    winProbAdjust += wpShrink;
  }
  // 2. Series convergence — Game 5+ in a competitive series. Less
  //    aggressive than Game 7 shrink (×0.85) because the series isn't
  //    decisive yet, but team-quality estimates have converged.
  else if (state.isCompetitiveLateGame) {
    const target = predictedMargin * 0.85;
    const delta = target - predictedMargin;
    marginAdjust += delta;
    factors.push({
      label: "Series convergence",
      marginDelta: delta,
      detail: `Game ${state.gameNumber} of competitive series (${state.homeWinsBefore}-${state.awayWinsBefore}); team gameplans have converged. Margin shrunk by 15%.`,
    });
  }

  // 3. Recent momentum — last-2 in-series margins. PHI winning Games
  //    5 and 6 by 16 + 13 = home perspective -29. Shift margin toward
  //    PHI by clamp(recentMomentum × 0.15, ±5). Cap of ±5 prevents
  //    a single 30-pt blowout from dominating the projection.
  if (state.last3HomeMargins.length >= 2) {
    const momentumDelta = Math.max(-5, Math.min(5, state.recentMomentum * 0.15));
    if (Math.abs(momentumDelta) >= 1) {
      marginAdjust += momentumDelta;
      const winnerSide = momentumDelta > 0 ? "home" : "away";
      factors.push({
        label: `Recent series momentum: ${winnerSide}`,
        marginDelta: momentumDelta,
        detail: `Last 2 in-series games combined home margin ${state.recentMomentum >= 0 ? "+" : ""}${state.recentMomentum}; recent form skew applied.`,
      });
    }
  }

  // Hard cap on combined adjustment so a stack of factors can't move
  // margin by more than 10 points. (Game 7 shrink alone caps at the
  // raw margin × 0.45 ≈ ±13 for typical predictions; momentum adds
  // up to ±5; total worst case ~±13 either way without this cap.
  // Cap at ±10 for safety.)
  const capped = Math.max(-10, Math.min(10, marginAdjust));
  if (capped !== marginAdjust) {
    factors.push({ label: "Series adjustment cap", marginDelta: capped - marginAdjust,
      detail: "The combined series adjustment is limited to 10 points in either direction." });
  }
  marginAdjust = capped;
  winProbAdjust = Math.max(-0.10, Math.min(0.10, winProbAdjust));

  return { marginAdjust, winProbAdjust, factors };
}
