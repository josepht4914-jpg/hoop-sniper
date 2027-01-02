// Empirical H2H Monte Carlo anchor for game-level predictions.
//
// Pull recent same-matchup games (this season's regular-season H2H +
// the current playoff series), bootstrap-sample their actual margins
// N times, and use the resulting empirical mean as a Bayesian anchor
// against the model's projection. Conceptually the game-level analog
// of `scenarioBaseline.ts` for player props — find real historical
// outcomes under similar conditions and let those temper the model.
//
// Why this is useful: the parametric model uses team-level offensive/
// defensive ratings + pace + factor stack. H2H bootstrap uses ACTUAL
// outcomes when these specific teams faced each other. When the two
// disagree, blending toward H2H tempers parametric over-confidence
// (which is exactly what produced BOS +12.7 on a series that's
// actually averaged BOS +0.83 over 6 games).
//
// The output is a single "H2H bootstrap anchor" factor with the
// blended margin shift. Calibration loop validates it like any other
// factor — if H2H bootstrap doesn't correlate with outcomes, scale
// shrinks to 0 over time.

import type { PrismaClient } from "@prisma/client";
import { isEloFinal } from "./eloEngine";
import { priorFinals } from "./scoreEligibility";
import { forecastTeam } from "./forecastRoster";

// Bayesian shrinkage — at K matched games, the bootstrap mean has
// 50% weight. With 6 series games we want about 50% weight; with 12
// (regular season + playoffs) we want closer to 70%. K=6 works.
const SHRINK_K = 6;
// Lookback window. Cross-season matchups aren't useful — rosters
// change. Use the last 12 months (covers full regular season + all
// playoff matchups in current postseason).
const LOOKBACK_DAYS = 365;
// Minimum sample to apply ANY adjustment. Below 3 games, the bootstrap
// distribution is too wild to anchor on.
const MIN_GAMES = 3;
// Bootstrap iterations for the empirical mean / CI. 5000 converges
// the bootstrap mean to within ±0.1 pts of the true sample mean.
const BOOTSTRAP_N = 5000;
// Minimum same-venue subset size for a venue-conditional bootstrap.
// Below 3, fall back to overall mean + venue-shift correction.
const MIN_VENUE_SAMPLE = 3;
// Decay scale for injury-similarity weighting. The "distance" between
// past-game injury context and tonight's injury context is in units of
// missing impactValue. impactValue is roughly "estimated points-per-
// game contribution" with a long tail; a star like Embiid sits around
// 35-45, a starter around 18-22, a role player 8-12. So an "injury
// distance" of 25 means tonight is ~one-star-different from that past
// game (in either direction). exp(-25/INJURY_SCALE) at scale=25 gives
// weight 0.37 — the past game still contributes but is downweighted
// substantially. Tuned so that "tonight is full-strength but past game
// was missing a star" downweights to ~25% rather than zero.
const INJURY_SCALE = 25;
// Treat any past-game appearance with minutes < 5 as "did not play"
// for impact purposes. NBA garbage-time / blowout cleanup minutes
// can put a healthy player at 6-8 minutes — using a low threshold
// avoids classifying the wrong end of a blowout as "injured".
const MIN_MINUTES_PLAYED = 5;
// Window in which an InjuryReport status of "out" / "doubtful" is
// considered active for tonight. Reports stale by > 3 days are
// disregarded (status changes frequently in postseason).
const INJURY_REPORT_FRESH_DAYS = 3;
// Limit "missing impact" computation to the top-N players on each
// roster by impactValue. The core rotation is ~8 players; absences
// outside that don't move the line. This also makes the metric
// robust to deep-bench / two-way / G-league signings that wouldn't
// have played anyway.
const TOP_ROTATION_N = 8;
// Cap per-game missing impact at this many "star equivalents" worth
// of missing impact, to prevent a roster-construction-induced
// spurious spike from dominating distance. ~3 stars max per side.
const MAX_MISSING_IMPACT_PER_TEAM = 120;
// Minimum impactValue threshold for tonight's InjuryReport to count
// — same intuition: a backup C being out doesn't matter for the
// venue-conditional H2H bootstrap.
const MIN_ROTATION_IMPACT_TONIGHT = 8;

export interface H2HMonteCarloResult {
  // Number of past H2H games sampled.
  samples: number;
  // Empirical mean margin from THIS game's home-team perspective
  // (positive = home team historically wins by N).
  empiricalHomeMargin: number;
  // Bootstrap-derived 80% CI on the mean (used to communicate
  // uncertainty in the rationale).
  ci80: { low: number; high: number };
  // Empirical mean game total.
  empiricalTotal: number;
  // The Bayesian-blended margin adjustment to apply on top of the
  // model's prediction. Positive = shift toward home.
  marginAdjust: number;
  totalAdjust: number;
  // Weight given to the empirical sample (0 = no trust, 1 = full
  // trust). Driven by sample size via N/(N+K).
  empiricalWeight: number;
  // How venue was folded in:
  //   "same-venue" — bootstrapped only past games where THIS home team
  //                  was also at home (most direct estimate)
  //   "venue-shift" — overall bootstrap + half the home/away asymmetry
  //                   observed across the full H2H sample
  //   "overall" — only one venue represented; no venue conditioning
  //               possible, used unconditioned mean
  venueMode: "same-venue" | "venue-shift" | "overall";
  sameVenueSamples: number;
  crossVenueSamples: number;
  // Injury-state similarity: "tonight's missing impact" vs avg of
  // past-games' missing impact. Used to communicate WHY certain past
  // games may have been downweighted (e.g. "those BOS blowouts came
  // when Embiid was out — tonight he's playing, so they're worth less").
  tonightMissingHomeImpact: number;
  tonightMissingAwayImpact: number;
  avgPastMissingHomeImpact: number;
  avgPastMissingAwayImpact: number;
  // Injury-similar game count, adjusted for the venue mix actually used.
  effectiveSampleSize: number;
}

// Pure-function bootstrap: sample with replacement BOOTSTRAP_N times,
// take the mean of each resample, return the empirical mean across
// resamples + 80% CI bounds. Lets us communicate uncertainty without
// pulling in a stats library.
//
// When `weights` is provided, each sample is drawn with probability
// proportional to its weight (using the alias-method-equivalent of
// cumulative-distribution-function sampling). Weights are normalized
// internally — caller passes raw injury-similarity weights and we
// handle the rest.
function bootstrapDraws(
  values: number[],
  iterations: number,
  weights?: number[],
): { mean: number; means: number[] } {
  // Build a cumulative-weight array for O(log n) sampling. When no
  // weights are given, fall back to uniform — same as before.
  let cumulative: number[] | null = null;
  if (weights && weights.length === values.length) {
    cumulative = [];
    let running = 0;
    for (const w of weights) {
      running += Math.max(0, w);
      cumulative.push(running);
    }
    // If all weights are 0, treat as uniform — degenerate case.
    if (running <= 0) cumulative = null;
  }
  const sampleIndex = (): number => {
    if (!cumulative) return Math.floor(Math.random() * values.length);
    const r = Math.random() * cumulative[cumulative.length - 1];
    // Binary search.
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) {
      sum += values[sampleIndex()];
    }
    means.push(sum / values.length);
  }
  // The expected bootstrap mean is the weighted sample mean. Estimate
  // only the interval by simulation so repeated requests agree on the pick.
  const overallMean = cumulative && weights
    ? values.reduce((s, x, i) => s + x * Math.max(0, weights[i]), 0) /
      cumulative[cumulative.length - 1]
    : values.reduce((s, x) => s + x, 0) / values.length;
  return { mean: overallMean, means };
}

function bootstrap(
  values: number[],
  iterations: number,
  weights: number[],
  cross?: { values: number[]; weights: number[]; share: number },
): { mean: number; ciLow: number; ciHigh: number } {
  if (!values.length) return { mean: 0, ciLow: 0, ciHigh: 0 };
  let { mean, means } = bootstrapDraws(values, iterations, weights);
  if (cross && cross.share > 0) {
    // Each replicate must estimate the same venue mixture as the point
    // estimate. Combine independent draws before sorting for quantiles.
    const other = bootstrapDraws(cross.values, iterations, cross.weights);
    const mix = (a: number, b: number) => (1 - cross.share) * a + cross.share * b;
    mean = mix(mean, other.mean);
    means = means.map((x, i) => mix(x, other.means[i]));
  }
  means.sort((a, b) => a - b);
  return {
    mean,
    ciLow: means[Math.floor(iterations * 0.1)],
    ciHigh: means[Math.floor(iterations * 0.9)],
  };
}

// Pull same-matchup games from the last LOOKBACK_DAYS, run the
// bootstrap, and return the blended adjustment + empirical metrics.
// Returns null when insufficient sample (< MIN_GAMES).
export async function computeH2HMonteCarloAnchor(
  prisma: PrismaClient,
  gameId: string,
  predictedHomeMargin: number,
  predictedTotal: number,
): Promise<H2HMonteCarloResult | null> {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: {
      id: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      season: true,
    },
  });
  if (!game) return null;
  const since = new Date(game.date.getTime() - LOOKBACK_DAYS * 86_400_000);
  const cutoff = new Date(Math.min(+game.date, Date.now()));
  const candidates = await prisma.game.findMany({
    where: {
      date: { gte: since, lt: cutoff },
      ...(game.season && game.season !== "unknown" ? { season: game.season } : {}),
      homeScore: { not: null },
      awayScore: { not: null },
      OR: [
        { homeTeamId: game.homeTeamId, awayTeamId: game.awayTeamId },
        { homeTeamId: game.awayTeamId, awayTeamId: game.homeTeamId },
      ],
    },
    select: {
      id: true,
      date: true,
      homeTeamId: true,
      homeScore: true,
      awayScore: true,
      externalId: true,
    },
    orderBy: { date: "desc" },
  });
  const priorGames = candidates.filter(isEloFinal);
  if (priorGames.length < MIN_GAMES) return null;

  // ── Injury context: compute "missing impact value" per past game and
  // for tonight, then weight each past game's bootstrap contribution by
  // similarity to tonight's missing-impact profile.
  //
  // PAST GAMES: query PlayerGameLog rosters for each past game; players
  // who played < MIN_MINUTES_PLAYED are treated as "out for that game".
  // Sum their impactValue per side. This is the most reliable signal —
  // we know who actually didn't play, regardless of how the injury
  // report read at the time.
  //
  // TONIGHT: query the latest InjuryReport per player on each team
  // within INJURY_REPORT_FRESH_DAYS. status === "out" or "doubtful"
  // (the practical "not playing" set) sums into the tonight-missing
  // impact totals.
  //
  // Distance per past game: |homeMissingThen - homeMissingNow| +
  // |awayMissingThen - awayMissingNow| (in this-game's home/away
  // orientation). Weight = exp(-distance / INJURY_SCALE).
  // Current teams and impact values are mutable. Use equal injury weights
  // when replaying a past tip without a point-in-time roster.
  const historical = +cutoff === +game.date;
  const pastGameIds = priorGames.map((g) => g.id);
  const pastGameLogs = historical ? [] : await prisma.playerGameLog.findMany({
    where: { gameId: { in: pastGameIds } },
    select: {
      gameId: true,
      playerId: true,
      minutes: true,
    },
  });
  // Each team's full roster snapshot at the time of each past game can
  // be approximated by "every player who appeared for that team in
  // ±30 days surrounding the past game" — but for impact-missing math
  // we just need the sum of impactValue for players who DID NOT play
  // in that game vs players who did. Simpler: for each past game,
  // load the team's CURRENT roster (Player.teamId === then-team-id +
  // impactValue), and any player on that roster who has zero/low
  // minutes in PlayerGameLog for that gameId is counted as missing.
  //
  // Caveat: traded players will look "missing" for past games. For a
  // 365-day window that's a real source of noise. Mitigation: cap
  // each player's per-game missing contribution at impactValue × 1
  // and use a soft distance metric — small inaccuracy survives the
  // weighted bootstrap.
  // Top-TOP_ROTATION_N players per team by impactValue. The core
  // rotation matters; everyone else doesn't move the line and adds
  // noise to the distance metric (G-league signings, two-ways, deep
  // bench all show up as "missing" in past games even though they'd
  // never have played).
  const home = forecastTeam(game.homeTeamId, game.date);
  const away = forecastTeam(game.awayTeamId, game.date);
  const homeRoster = historical ? [] : await prisma.player.findMany({
    where: home,
    select: { id: true, impactValue: true },
    orderBy: { impactValue: "desc" },
    take: TOP_ROTATION_N,
  });
  const awayRoster = historical ? [] : await prisma.player.findMany({
    where: away,
    select: { id: true, impactValue: true },
    orderBy: { impactValue: "desc" },
    take: TOP_ROTATION_N,
  });
  const homeImpact = new Map(homeRoster.map((p) => [p.id, p.impactValue]));
  const awayImpact = new Map(awayRoster.map((p) => [p.id, p.impactValue]));
  // Group past-game logs by gameId → set of playerIds who played ≥ MIN_MINUTES_PLAYED.
  const playedByGame = new Map<string, Set<string>>();
  for (const log of pastGameLogs) {
    if ((log.minutes ?? 0) < MIN_MINUTES_PLAYED) continue;
    if (!playedByGame.has(log.gameId)) playedByGame.set(log.gameId, new Set());
    playedByGame.get(log.gameId)!.add(log.playerId);
  }
  // Build a per-(team, past-game) "who was actively on this roster in
  // ±ROSTER_WINDOW_DAYS" set. A current top-8 player only counts as
  // "missing" from a past game if they appeared in some other game for
  // that team within ±30 days of the past game — otherwise, they
  // weren't on the team yet (or had been traded away), and treating
  // them as "missing" is roster-construction noise, not injury.
  const ROSTER_WINDOW_DAYS = 30;
  const topRosterIds = new Set<string>([
    ...homeImpact.keys(),
    ...awayImpact.keys(),
  ]);
  // Pull every game log from the surrounding window for these top-8
  // players, and bucket by (playerId, dateKey) for cheap membership
  // check per past game.
  const rosterWindowStart = new Date(
    priorGames[priorGames.length - 1].date.getTime() -
      ROSTER_WINDOW_DAYS * 86_400_000,
  );
  const rosterWindowEnd = new Date(
    priorGames[0].date.getTime() + ROSTER_WINDOW_DAYS * 86_400_000,
  );
  const rosterWindowLogs = historical ? [] : await prisma.playerGameLog.findMany({
    where: {
      playerId: { in: Array.from(topRosterIds) },
      minutes: { gt: 0 },
      game: {
        ...priorFinals(cutoff),
        date: { gte: rosterWindowStart, lte: rosterWindowEnd, lt: cutoff },
      },
      // A recent appearance for a previous employer cannot establish
      // that a traded player was missing from tonight's team.
      OR: [
        { playerId: { in: [...homeImpact.keys()] }, game: {
          OR: [{ homeTeamId: game.homeTeamId }, { awayTeamId: game.homeTeamId }],
        } },
        { playerId: { in: [...awayImpact.keys()] }, game: {
          OR: [{ homeTeamId: game.awayTeamId }, { awayTeamId: game.awayTeamId }],
        } },
      ],
    },
    select: {
      playerId: true,
      game: { select: { date: true } },
    },
  });
  // Map: playerId → sorted array of dates the player appeared in a
  // game involving their current team. Cheap because we already filtered
  // to ~16 players × ~80 games = ~1280 rows.
  const playerDates = new Map<string, number[]>();
  for (const log of rosterWindowLogs) {
    const ts = log.game.date.getTime();
    if (!playerDates.has(log.playerId)) playerDates.set(log.playerId, []);
    playerDates.get(log.playerId)!.push(ts);
  }
  for (const arr of playerDates.values()) arr.sort((a, b) => a - b);
  // Returns true if `pid` had ANY appearance within ±ROSTER_WINDOW_DAYS
  // of `pastGameDate` — i.e., was active on a roster around that time.
  const wasActiveAtTime = (pid: string, pastGameDate: Date): boolean => {
    const dates = playerDates.get(pid);
    if (!dates || dates.length === 0) return false;
    const lo = pastGameDate.getTime() - ROSTER_WINDOW_DAYS * 86_400_000;
    const hi = pastGameDate.getTime() + ROSTER_WINDOW_DAYS * 86_400_000;
    // Binary search: find first index ≥ lo, check if it's ≤ hi.
    let l = 0;
    let r = dates.length;
    while (l < r) {
      const m = (l + r) >> 1;
      if (dates[m] < lo) l = m + 1;
      else r = m;
    }
    return l < dates.length && dates[l] <= hi;
  };
  // Compute missing impact per past game — relative to TONIGHT's home
  // and away rosters (we orient missingness in tonight's perspective).
  // pastMissingHome[i] = sum of impactValue of tonight's home-roster
  // players who did NOT play in priorGames[i].
  const pastMissingHome: number[] = [];
  const pastMissingAway: number[] = [];
  for (const g of priorGames) {
    const played = playedByGame.get(g.id) ?? new Set<string>();
    let homeMissing = 0;
    for (const [pid, iv] of homeImpact) {
      // Only count as missing if the player was actively on a roster
      // around that past game's date AND didn't play. Otherwise this
      // is trade/signing noise.
      if (!played.has(pid) && wasActiveAtTime(pid, g.date)) homeMissing += iv;
    }
    let awayMissing = 0;
    for (const [pid, iv] of awayImpact) {
      if (!played.has(pid) && wasActiveAtTime(pid, g.date)) awayMissing += iv;
    }
    // Cap per-team missing impact — defensive: even after the
    // roster-window filter, very rare blowout DNP-rest scenarios can
    // pile up. ~3 stars worth max.
    pastMissingHome.push(Math.min(MAX_MISSING_IMPACT_PER_TEAM, homeMissing));
    pastMissingAway.push(Math.min(MAX_MISSING_IMPACT_PER_TEAM, awayMissing));
  }
  // Tonight's missing impact: latest fresh InjuryReport per player on
  // each team where status indicates not-playing.
  const freshAfter = new Date(game.date.getTime() - INJURY_REPORT_FRESH_DAYS * 86_400_000);
  const tonightInjuries = historical ? [] : await prisma.injuryReport.findMany({
    where: {
      reportedAt: { gte: freshAfter, lte: cutoff },
      OR: [{ player: home }, { player: away }],
    },
    select: {
      playerId: true,
      status: true,
      reportedAt: true,
      player: { select: { teamId: true, impactValue: true } },
    },
    orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
  });
  // Keep only the LATEST report per player.
  const latestInjuryByPlayer = new Map<
    string,
    { status: string; teamId: string | null; impactValue: number }
  >();
  for (const r of tonightInjuries) {
    if (latestInjuryByPlayer.has(r.playerId)) continue;
    latestInjuryByPlayer.set(r.playerId, {
      status: (r.status ?? "").toLowerCase(),
      teamId: r.player?.teamId ?? null,
      impactValue: r.player?.impactValue ?? 0,
    });
  }
  let tonightMissingHome = 0;
  let tonightMissingAway = 0;
  for (const inj of latestInjuryByPlayer.values()) {
    // Treat "out" and "doubtful" as not-playing tonight. "questionable"
    // is genuine 50/50 — count at half weight. "probable" / "day_to_day"
    // / "healthy" / unknown — count as 0.
    let factor = 0;
    if (inj.status === "out" || inj.status === "doubtful") factor = 1;
    else if (inj.status === "questionable") factor = 0.5;
    if (factor === 0) continue;
    // Skip non-rotation absences for the same reason as past games —
    // a 14th man being out doesn't move the line.
    if (inj.impactValue < MIN_ROTATION_IMPACT_TONIGHT) continue;
    const contribution = inj.impactValue * factor;
    if (inj.teamId === game.homeTeamId) tonightMissingHome += contribution;
    else if (inj.teamId === game.awayTeamId) tonightMissingAway += contribution;
  }
  tonightMissingHome = Math.min(MAX_MISSING_IMPACT_PER_TEAM, tonightMissingHome);
  tonightMissingAway = Math.min(MAX_MISSING_IMPACT_PER_TEAM, tonightMissingAway);
  // Compute injury-similarity weight per past game.
  // distance = |pastHomeMissing - tonightHomeMissing| + |pastAwayMissing - tonightAwayMissing|
  // weight = exp(-distance / INJURY_SCALE)
  // A past game with same injury context as tonight gets weight 1;
  // a past game where ~one star MORE was out gets ~0.37.
  const injuryWeights = priorGames.map((_, i) => {
    const distance =
      Math.abs(pastMissingHome[i] - tonightMissingHome) +
      Math.abs(pastMissingAway[i] - tonightMissingAway);
    return Math.exp(-distance / INJURY_SCALE);
  });
  const avgPastMissingHomeImpact =
    pastMissingHome.reduce((s, x) => s + x, 0) / pastMissingHome.length;
  const avgPastMissingAwayImpact =
    pastMissingAway.reduce((s, x) => s + x, 0) / pastMissingAway.length;
  // Split prior games by VENUE relative to tonight's game. This is the
  // key mechanic the user asked for: home/away IS considered, but
  // folded INTO the empirical mean rather than emitted separately.
  //   sameVenue   = past game where THIS game's home team was also at home
  //   crossVenue  = past game where THIS game's home team was on the road
  // Margins are oriented to THIS game's home perspective in both
  // subsets so the means are directly comparable.
  const sameVenueMargins: number[] = [];
  const sameVenueTotals: number[] = [];
  const sameVenueWeights: number[] = [];
  const crossVenueMargins: number[] = [];
  const crossVenueTotals: number[] = [];
  const crossVenueWeights: number[] = [];
  for (let i = 0; i < priorGames.length; i++) {
    const g = priorGames[i];
    const isThisHomeAtHome = g.homeTeamId === game.homeTeamId;
    const margin = (g.homeScore ?? 0) - (g.awayScore ?? 0);
    const homePerspective = isThisHomeAtHome ? margin : -margin;
    const total = (g.homeScore ?? 0) + (g.awayScore ?? 0);
    if (isThisHomeAtHome) {
      sameVenueMargins.push(homePerspective);
      sameVenueTotals.push(total);
      sameVenueWeights.push(injuryWeights[i]);
    } else {
      crossVenueMargins.push(homePerspective);
      crossVenueTotals.push(total);
      crossVenueWeights.push(injuryWeights[i]);
    }
  }
  // Combined arrays for fallback / venue-shift derivation.
  const allMargins = [...sameVenueMargins, ...crossVenueMargins];
  const allTotals = [...sameVenueTotals, ...crossVenueTotals];
  const allWeights = [...sameVenueWeights, ...crossVenueWeights];

  // Decide which empirical estimator to use:
  //   (A) Same-venue bootstrap when sameVenue is dense enough — most
  //       direct estimate of "BOS-when-home vs PHI" outcomes.
  //   (B) Overall bootstrap + venue-shift correction when same-venue
  //       sample is sparse but cross-venue exists. The shift is half
  //       the home/away asymmetry observed in the H2H sample (so a
  //       neutral game would equal the overall mean).
  //   (C) Overall bootstrap when only one venue is represented — no
  //       way to estimate venue-shift, so just use the unconditioned
  //       mean (matches old behavior).
  let marginBs: { mean: number; ciLow: number; ciHigh: number };
  let totalBs: { mean: number; ciLow: number; ciHigh: number };
  let venueMode: "same-venue" | "venue-shift" | "overall";
  const sum = (values: number[]) => values.reduce((total, x) => total + x, 0);
  const sameWeight = sum(sameVenueWeights);
  const crossWeight = sum(crossVenueWeights);
  let effectiveSampleSize: number;
  if (sameVenueMargins.length >= MIN_VENUE_SAMPLE) {
    marginBs = bootstrap(sameVenueMargins, BOOTSTRAP_N, sameVenueWeights);
    totalBs = bootstrap(sameVenueTotals, BOOTSTRAP_N, sameVenueWeights);
    venueMode = "same-venue";
    effectiveSampleSize = sameWeight;
  } else if (sameWeight > 0 && crossWeight > 0) {
    // The capped half-difference correction moves up to half the total
    // weight from cross-venue to same-venue games, preserving the original
    // point estimate. A canceled group supplies no evidence for that mean.
    const totalWeight = sameWeight + crossWeight;
    const crossShare = Math.max(0, crossWeight / totalWeight - 0.5);
    const sameShare = 1 - crossShare;
    // For two independent group means with evidence S and C, a mixture
    // a*same + b*cross has variance proportional to a²/S + b²/C.
    effectiveSampleSize = Math.min(totalWeight,
      1 / (sameShare ** 2 / sameWeight + crossShare ** 2 / crossWeight));
    marginBs = bootstrap(sameVenueMargins, BOOTSTRAP_N, sameVenueWeights, {
      values: crossVenueMargins, weights: crossVenueWeights, share: crossShare,
    });
    totalBs = bootstrap(sameVenueTotals, BOOTSTRAP_N, sameVenueWeights, {
      values: crossVenueTotals, weights: crossVenueWeights, share: crossShare,
    });
    venueMode = "venue-shift";
  } else {
    marginBs = bootstrap(allMargins, BOOTSTRAP_N, allWeights);
    totalBs = bootstrap(allTotals, BOOTSTRAP_N, allWeights);
    venueMode = "overall";
    effectiveSampleSize = sum(allWeights);
  }
  // Bayesian weight on the empirical mean — at SHRINK_K games we trust
  // the bootstrap at 50%; below that, weight shrinks toward the
  // parametric model.
  //
  // Two adjustments to "raw count":
  //   1. venue: use the actual contribution of each venue group
  //   2. injury weighting: each group's effective sample size is the
  //      sum of injury-similarity weights. If a 6-game sample
  //      had 4 games where Embiid was out (low weight ~0.2 each) and 2
  //      games at full health (weight ~1.0), the effective N is
  //      ~2.8, NOT 6. This stops "we have lots of past games" from
  //      over-counting when most of those games look injury-different
  //      from tonight.
  const venueRawN =
    venueMode === "same-venue" ? sameVenueMargins.length : priorGames.length;
  // Use the smaller of raw venue count and effective sample size — if
  // injury weighting collapses ESS below raw count, that's the more
  // honest sample.
  const effectiveN = Math.min(venueRawN, effectiveSampleSize);
  const weight = effectiveN / (effectiveN + SHRINK_K);
  // Blend toward empirical: adjusted = predicted + weight × (empirical - predicted)
  // This adjustment ON TOP of the model's prediction is what we
  // emit as a factor. Cap at ±8 pts margin / ±15 pts total so a
  // wild empirical sample doesn't dominate.
  const rawMarginAdjust = weight * (marginBs.mean - predictedHomeMargin);
  const rawTotalAdjust = weight * (totalBs.mean - predictedTotal);
  const marginAdjust = Math.max(-8, Math.min(8, rawMarginAdjust));
  const totalAdjust = Math.max(-15, Math.min(15, rawTotalAdjust));
  return {
    samples: priorGames.length,
    empiricalHomeMargin: marginBs.mean,
    ci80: { low: marginBs.ciLow, high: marginBs.ciHigh },
    empiricalTotal: totalBs.mean,
    marginAdjust,
    totalAdjust,
    empiricalWeight: weight,
    venueMode,
    sameVenueSamples: sameVenueMargins.length,
    crossVenueSamples: crossVenueMargins.length,
    tonightMissingHomeImpact: tonightMissingHome,
    tonightMissingAwayImpact: tonightMissingAway,
    avgPastMissingHomeImpact,
    avgPastMissingAwayImpact,
    effectiveSampleSize,
  };
}
