import { priorFinals } from "./scoreEligibility";
// Referee foul-call rate aggregator + projection-time lookup.
//
// Each NBA game is officiated by a 3-ref crew. Some refs call notably
// more fouls than others — Tony Brothers, Scott Foster, James Capers
// have multi-decade reputations as "tight" refs whose games trend
// higher in foul calls + free-throw attempts → higher game totals
// and a small per-player point bump for high-FT-rate scorers (and
// minutes risk for high-foul-rate role players).
//
// Pipeline:
//   1. nbaGameOfficials.ts ingests Officials per finished game from
//      stats.nba.com/boxscoresummaryv2.
//   2. recomputeRefereeFoulStats() walks games-officiated history per
//      ref and computes their average team-FTA + total-points relative
//      to league average. Bayesian-shrunk by sample size.
//   3. loadRefereeEffectForGame() at projection time pulls the assigned
//      crew's combined effect and returns a delta to apply to game
//      total / per-player points.
//
// All deltas are fed through the same FactorCorrections calibration
// loop as other factors — initial estimates may be wrong; reconciled
// outcomes pull them toward empirical truth over ~30+ fires.

import type { PrismaClient } from "@prisma/client";

// Minimum games officiated before we trust a ref's per-game averages.
// Below this, the ref stays at scale=1 (no effect emitted) so a ref
// who's only worked 3 games in the season doesn't get a wild shrunk
// estimate from 3 datapoints.
const MIN_GAMES_OFFICIATED = 10;

// Bayesian shrinkage K — at K games officiated, the empirical ratio
// gets ~50% trust. With 60 days of history a typical ref works ~25
// games, so K=15 means most refs converge to ~62% trust by season's
// end — meaningful but not over-confident.
const SHRINK_K = 15;

// League-average team FTA per game. Updates seasonally — current
// 2025-26 league avg is ~22.3, but we recompute from data on each
// run rather than hardcoding.

export interface RecomputeRefereeStatsResult {
  refsProcessed: number;
  rowsWritten: number;
  leagueAvgFta: number;
  leagueAvgTotal: number;
}

export async function recomputeRefereeFoulStats(
  prisma: PrismaClient,
): Promise<RecomputeRefereeStatsResult> {
  // Look back ~6 months for a meaningful season sample.
  const since = new Date(Date.now() - 180 * 86_400_000);

  // Per-game team FTA + total points, indexed by gameId. Used as
  // both the league baseline and the per-ref aggregation source.
  const games = await prisma.game.findMany({
    where: {
      ...priorFinals(new Date()),
      date: { gte: since, lt: new Date() },
    },
    select: {
      id: true,
      homeScore: true,
      awayScore: true,
      gameOfficials: { select: { officialId: true } },
      // Per-game team FTA = sum of all box-score FT attempts ÷ 2
      // (PlayerGameLog has no teamId, so we approximate per-team by
      // halving the total — this is fine since we use it as a relative
      // signal vs league average, not as an absolute team-FTA.)
      playerGameLogs: { where: { minutes: { gt: 0 } }, select: { ftAttempted: true } },
    },
  });
  if (games.length === 0) {
    return {
      refsProcessed: 0,
      rowsWritten: 0,
      leagueAvgFta: 0,
      leagueAvgTotal: 0,
    };
  }

  // Per-game total FTA (sum across both teams, then ÷ 2 to get
  // per-team avg). Per-game total points = home + away.
  type GameSummary = {
    totalFta: number;
    teamFta: number;
    totalPoints: number;
    fouls: number; // proxy via FTA / 2
  };
  const gameSummaries = new Map<string, GameSummary>();
  let leagueFtaTotal = 0;
  let leaguePointsTotal = 0;
  let leagueGames = 0;
  for (const g of games) {
    // Missing box scores are unknown. A recorded zero remains a valid observation.
    if (g.homeScore == null || g.awayScore == null || !g.playerGameLogs.length) continue;
    const totalFta = g.playerGameLogs.reduce(
      (s: number, l: { ftAttempted: number | null }) => s + (l.ftAttempted ?? 0),
      0,
    );
    const teamFta = totalFta / 2; // approximate per-team average
    const totalPoints = g.homeScore + g.awayScore;
    gameSummaries.set(g.id, {
      totalFta,
      teamFta,
      totalPoints,
      fouls: 0, // placeholder — not all data sources provide team fouls
    });
    leagueFtaTotal += teamFta;
    leaguePointsTotal += totalPoints;
    leagueGames++;
  }
  const leagueAvgFta = leagueGames > 0 ? leagueFtaTotal / leagueGames : 0;
  const leagueAvgTotal = leagueGames > 0 ? leaguePointsTotal / leagueGames : 0;

  // Per-ref aggregation.
  type RefAccum = {
    games: number;
    ftaSum: number;
    totalSum: number;
  };
  const refAccum = new Map<string, RefAccum>();
  for (const g of games) {
    const summary = gameSummaries.get(g.id);
    if (!summary) continue;
    for (const ro of g.gameOfficials) {
      const cur = refAccum.get(ro.officialId) ?? {
        games: 0,
        ftaSum: 0,
        totalSum: 0,
      };
      cur.games++;
      cur.ftaSum += summary.teamFta;
      cur.totalSum += summary.totalPoints;
      refAccum.set(ro.officialId, cur);
    }
  }

  // Wholesale-replace strategy.
  const toWrite: Array<{
    officialId: string;
    gamesOfficiated: number;
    avgTotalFouls: number;
    avgFtaPerTeam: number;
    avgTotalPoints: number;
    ftaVsLeague: number;
    totalPointsVsLeague: number;
  }> = [];
  for (const [officialId, v] of refAccum) {
    if (v.games < MIN_GAMES_OFFICIATED) continue;
    const avgFta = v.ftaSum / v.games;
    const avgTotal = v.totalSum / v.games;
    // Bayesian-shrunk vs-league deltas. Shrink toward 0 at low samples.
    const shrink = v.games / (v.games + SHRINK_K);
    const ftaVsLeague = (avgFta - leagueAvgFta) * shrink;
    const totalPointsVsLeague = (avgTotal - leagueAvgTotal) * shrink;
    toWrite.push({
      officialId,
      gamesOfficiated: v.games,
      avgTotalFouls: 0,
      avgFtaPerTeam: avgFta,
      avgTotalPoints: avgTotal,
      ftaVsLeague,
      totalPointsVsLeague,
    });
  }
  // Publish the replacement atomically. If coverage is insufficient to
  // estimate even one official, leave the previous complete snapshot intact.
  if (toWrite.length > 0) {
    await prisma.$transaction([
      prisma.refereeFoulStats.deleteMany({}),
      prisma.refereeFoulStats.createMany({ data: toWrite }),
    ]);
  }
  return {
    refsProcessed: toWrite.length,
    rowsWritten: toWrite.length,
    leagueAvgFta,
    leagueAvgTotal,
  };
}

// Per-game crew effect. Sums the 3 officials' (Bayesian-shrunk) deltas
// vs league. Returns null when no officials are tagged for this game
// (cold start / pre-tipoff before our post-game ingest runs).
export interface RefereeCrewEffect {
  officialNames: string[];
  // Combined crew effect on team total (per-team) and game total points.
  // Already shrunk inside RefereeFoulStats so caller just sums.
  teamFtaDelta: number;
  gameTotalDelta: number;
  // Number of refs in the crew that have stats (≥10 games officiated).
  // Used as a sample-size signal for the projection — when only 1 of
  // 3 refs has stats the effect is less reliable.
  refsWithStats: number;
}

export async function loadRefereeCrewEffect(
  prisma: PrismaClient,
  gameId: string,
  asOf: Date = new Date(),
): Promise<RefereeCrewEffect | null> {
  const officials = await prisma.gameOfficial.findMany({
    where: { gameId },
    include: {
      official: {
        select: {
          id: true,
          name: true,
          refereeStats: {
            select: { ftaVsLeague: true, totalPointsVsLeague: true, computedAt: true },
          },
        },
      },
    },
  });
  if (officials.length === 0) return null;
  // Fix (May 2026 review): each ref's `ftaVsLeague`/`totalPointsVsLeague`
  // is computed from the SAME games they officiated — most regular-season
  // games have 3 refs, and each ref's stat reflects the same game-total
  // deviation. Summing across the 3 refs roughly TRIPLED the magnitude
  // of any real crew effect downstream. AVERAGE the deltas instead so
  // the surfaced value is a per-game expectation, not a per-ref-count
  // accumulator. Same fix to teamFtaDelta.
  let teamFtaDeltaSum = 0;
  let gameTotalDeltaSum = 0;
  let refsWithStats = 0;
  const officialNames: string[] = [];
  for (const o of officials) {
    officialNames.push(o.official.name);
    const stats = o.official.refereeStats;
    if (!stats || !(stats.computedAt < asOf)) continue;
    teamFtaDeltaSum += stats.ftaVsLeague;
    gameTotalDeltaSum += stats.totalPointsVsLeague;
    refsWithStats++;
  }
  const teamFtaDelta = refsWithStats > 0 ? teamFtaDeltaSum / refsWithStats : 0;
  const gameTotalDelta = refsWithStats > 0 ? gameTotalDeltaSum / refsWithStats : 0;
  return { officialNames, teamFtaDelta, gameTotalDelta, refsWithStats };
}
