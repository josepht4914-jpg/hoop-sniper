// Per-team opponent-adjusted home-court residuals.
//
// The existing prediction formula at matchupAnalyzer.ts:6125 bakes a
// FLAT +85 ELO (~+3 pts) home-court advantage into every matchup,
// regardless of team. That treats Denver (massive altitude/crowd
// advantage) the same as Washington (mediocre at home, mediocre on
// road) — which is exactly the confounding the user pointed out:
//
//   "teams like washington wizards will lose games regardless if it
//    is a home or away game, which messes up the data, we need to see
//    if teams really improve or deprove based on home or away games"
//
// The right way to measure team-specific home court is RESIDUAL vs
// expected, where "expected" controls for opponent strength via ELO:
//
//   expectedNeutralMargin = (homeElo - awayElo) / 28   // no HCA boost
//   actualMargin          = homeScore - awayScore
//   residual              = actualMargin - expectedNeutralMargin
//
// The residual measures "how much did the home team outperform what
// pure team-strength would predict, in this matchup." Aggregated over
// many games per team:
//
//   team.homeBoost  = avg residual across team's home games
//   team.roadDelta  = avg residual across team's road games (sign
//                     flipped: positive = team performs BETTER than
//                     expected on the road)
//
// At the league level, homeBoost should average ~+3 and roadDelta
// should average ~-3 — that IS the league home-court advantage. But
// per-team, this surfaces real heterogeneity: DEN's homeBoost might
// land at +5, WAS's at +1.5; UTA might be -1 on the road while LAL
// runs +0.5.
//
// Bayesian shrinkage to the league mean for low-sample teams keeps
// cold-start clean. The function returns a Map keyed by teamId so
// callers can do a single lookup at prediction time.

import type { PrismaClient } from "@prisma/client";

// Lookback window. 365 days = full season + playoffs. Cross-season
// data is fine for home-court (venues don't change); cross-roster
// noise is small for this metric since we're measuring residual not
// margin.
const LOOKBACK_DAYS = 365;

// Bayesian shrinkage K — at K games of sample, the team-specific
// residual is weighted 50% vs the league prior. Tuned for ~30-40 home
// games per team per season → mid-season teams hit K and get half-
// weight on their own data. K=15 means even early-season teams
// (10-15 games) get meaningful weight on their own data.
const SHRINK_K = 15;

// Hard cap on per-team boost relative to league mean. League HCA
// is ~3 pts; the most extreme home-court teams in NBA history (90s
// Jazz, modern Nuggets) max around +5-6. Cap at ±3 deviation from
// league mean → effective range +0 to +6 home boost.
const MAX_DEVIATION = 3;

// ELO → points conversion. Matches matchupAnalyzer.ts line 6126:
// `eloMargin = diff / 28`. Centralized here so changes stay
// consistent with the prediction formula.
const ELO_PER_POINT = 28;

export interface TeamHomeCourt {
  // Points the team outperforms ELO by at home, opponent-controlled.
  // Positive = better than expected; negative = worse than expected.
  homeBoost: number;
  // Points the team outperforms ELO by on the road, opponent-controlled.
  // (Sign-corrected: positive = better than expected on the road.)
  roadDelta: number;
  homeSamples: number;
  roadSamples: number;
  // After Bayesian shrinkage to league prior. These are what callers
  // use at prediction time.
  shrunkHomeBoost: number;
  shrunkRoadDelta: number;
}

export interface HomeCourtResidualsResult {
  byTeam: Map<string, TeamHomeCourt>;
  leagueAvgHomeBoost: number;
  leagueAvgRoadDelta: number;
  totalGames: number;
  computedAt: Date;
}

// Compute opponent-adjusted home-court residuals for every team with
// games in the lookback window. Pure function — pulls from Game and
// EloRating only. Caller is expected to cache the result for ~1 day
// (this is stable; recomputing per-request would be wasteful).
export async function computeHomeCourtResiduals(
  prisma: PrismaClient,
): Promise<HomeCourtResidualsResult> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000);
  // Pull finished games + each team's CURRENT ELO. Per-game pre-tipoff
  // ELO would be more precise, but EloRating only stores the latest
  // snapshot, not history. Using current ELO biases residuals toward
  // 0 for teams whose strength has changed mid-window (e.g., late-
  // season risers); the bias is small and washes out in aggregate.
  const games = await prisma.game.findMany({
    where: {
      date: { gte: since },
      homeScore: { not: null },
      awayScore: { not: null },
    },
    select: {
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
  });
  if (games.length === 0) {
    return {
      byTeam: new Map(),
      leagueAvgHomeBoost: 0,
      leagueAvgRoadDelta: 0,
      totalGames: 0,
      computedAt: new Date(),
    };
  }
  const elos = await prisma.eloRating.findMany({
    select: { teamId: true, rating: true },
  });
  const eloByTeam = new Map(elos.map((e) => [e.teamId, e.rating]));
  // Per-team residual accumulators.
  const homeResiduals = new Map<string, number[]>();
  const roadResiduals = new Map<string, number[]>();
  let leagueResidualSum = 0;
  let leagueCount = 0;
  for (const g of games) {
    const homeElo = eloByTeam.get(g.homeTeamId);
    const awayElo = eloByTeam.get(g.awayTeamId);
    if (homeElo == null || awayElo == null) continue;
    // Expected margin assuming NEUTRAL court — no HCA boost. Diff
    // matches the prediction formula's pre-HCA team strength delta.
    const expectedNeutral = (homeElo - awayElo) / ELO_PER_POINT;
    const actualMargin = (g.homeScore ?? 0) - (g.awayScore ?? 0);
    const residual = actualMargin - expectedNeutral;
    leagueResidualSum += residual;
    leagueCount++;
    if (!homeResiduals.has(g.homeTeamId)) homeResiduals.set(g.homeTeamId, []);
    homeResiduals.get(g.homeTeamId)!.push(residual);
    // Road perspective: from the AWAY team's view, the residual is
    // sign-flipped (positive home residual = away under-performed).
    if (!roadResiduals.has(g.awayTeamId)) roadResiduals.set(g.awayTeamId, []);
    roadResiduals.get(g.awayTeamId)!.push(-residual);
  }
  const leagueAvgHomeBoost = leagueCount > 0 ? leagueResidualSum / leagueCount : 0;
  // League average road delta is the negation by symmetry — every home
  // game is also a road game for the other team, so league(road) =
  // -league(home).
  const leagueAvgRoadDelta = -leagueAvgHomeBoost;
  const allTeamIds = new Set([...homeResiduals.keys(), ...roadResiduals.keys()]);
  const byTeam = new Map<string, TeamHomeCourt>();
  for (const teamId of allTeamIds) {
    const homeArr = homeResiduals.get(teamId) ?? [];
    const roadArr = roadResiduals.get(teamId) ?? [];
    const homeBoost =
      homeArr.length > 0
        ? homeArr.reduce((s, x) => s + x, 0) / homeArr.length
        : leagueAvgHomeBoost;
    const roadDelta =
      roadArr.length > 0
        ? roadArr.reduce((s, x) => s + x, 0) / roadArr.length
        : leagueAvgRoadDelta;
    // Bayesian shrinkage toward league prior. Each team's empirical
    // mean gets weight n/(n+K), the league prior gets K/(n+K).
    const homeShrink = homeArr.length / (homeArr.length + SHRINK_K);
    const roadShrink = roadArr.length / (roadArr.length + SHRINK_K);
    let shrunkHomeBoost =
      homeShrink * homeBoost + (1 - homeShrink) * leagueAvgHomeBoost;
    let shrunkRoadDelta =
      roadShrink * roadDelta + (1 - roadShrink) * leagueAvgRoadDelta;
    // Cap deviation from league prior — guard against extreme
    // pathologies (e.g., a small-sample team with a fluky stretch).
    const homeDev = shrunkHomeBoost - leagueAvgHomeBoost;
    const roadDev = shrunkRoadDelta - leagueAvgRoadDelta;
    if (Math.abs(homeDev) > MAX_DEVIATION) {
      shrunkHomeBoost =
        leagueAvgHomeBoost + Math.sign(homeDev) * MAX_DEVIATION;
    }
    if (Math.abs(roadDev) > MAX_DEVIATION) {
      shrunkRoadDelta =
        leagueAvgRoadDelta + Math.sign(roadDev) * MAX_DEVIATION;
    }
    byTeam.set(teamId, {
      homeBoost,
      roadDelta,
      homeSamples: homeArr.length,
      roadSamples: roadArr.length,
      shrunkHomeBoost,
      shrunkRoadDelta,
    });
  }
  return {
    byTeam,
    leagueAvgHomeBoost,
    leagueAvgRoadDelta,
    totalGames: leagueCount,
    computedAt: new Date(),
  };
}

// Module-level cache. The residuals are stable on a daily timescale
// and used in every prediction — recomputing on every call would mean
// hundreds of redundant ~1500-row queries. TTL = 6 hours; refresh
// happens lazily on the next call after expiry. For a forced
// recompute (after schedule re-ingest, etc.), call invalidate().
let cached: HomeCourtResidualsResult | null = null;
const CACHE_TTL_MS = 6 * 3600 * 1000;

export async function getHomeCourtResiduals(
  prisma: PrismaClient,
): Promise<HomeCourtResidualsResult> {
  const now = Date.now();
  if (cached && now - cached.computedAt.getTime() < CACHE_TTL_MS) {
    return cached;
  }
  cached = await computeHomeCourtResiduals(prisma);
  return cached;
}

export function invalidateHomeCourtCache(): void {
  cached = null;
}

// Helper: combined home-court adjustment for a specific matchup.
// Returns the points-shift to apply to the home team's expected
// margin. League prior (≈+3) is what the flat HOME_COURT constant
// already encodes; this returns the DELTA from that prior, so the
// existing flat boost stays in place and we only add per-pair
// asymmetry on top.
//
//   homeBoost above league = home team plays especially well at home
//   awayDelta below league  = away team struggles especially on the road
//
// Both contribute additively to the home margin shift.
export function homeCourtMarginDelta(
  result: HomeCourtResidualsResult,
  homeTeamId: string,
  awayTeamId: string,
): number {
  const home = result.byTeam.get(homeTeamId);
  const away = result.byTeam.get(awayTeamId);
  if (!home || !away) return 0;
  // Home team's deviation from league average home boost.
  const homeAboveAvg = home.shrunkHomeBoost - result.leagueAvgHomeBoost;
  // Away team's deviation from league average road delta. Negative
  // means they're WORSE on the road than average → positive shift
  // for the home team. So we subtract their delta-from-average rather
  // than add.
  const awayBelowAvg = result.leagueAvgRoadDelta - away.shrunkRoadDelta;
  return homeAboveAvg + awayBelowAvg;
}
