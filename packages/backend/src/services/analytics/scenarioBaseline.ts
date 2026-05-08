// Scenario-matching baseline: instead of layering factors on top of a
// "general recent average" projection, find this shooter's HISTORICAL
// games whose conditions most closely match tonight's matchup —
// (defender on the floor, key teammates absent, opposing team) — and
// average the actual stat lines from those games. The result is a
// projection mid that already encodes the defender effect and absence
// effects, so the layered factors don't need to fire (they would
// double-count whatever the matched games contributed).
//
// Why this beats exposure-scaled factor layering:
//   - Exposure scaling assumes additive linearity (defender effect
//     stacks linearly with absence effects). Real games are
//     interactive — Watson out + Gobert in might compound non-linearly.
//   - Scenario averages capture compound effects empirically.
//
// Why fallback exists: scenario samples are often THIN (3-15 matches
// for a specific (defender, OUT-set) combo). Below ~5 matches the
// noise dominates the signal, so we fall back to the current
// exposure-scaled factor approach.

import type { PrismaClient } from "@prisma/client";

// Min match-quality samples to PREFER the scenario baseline over the
// exposure-scaled fallback. Lowered from 5 → 3 because the most
// meaningful matchups (e.g. Jokić-vs-Gobert) typically only have 3-4
// head-to-head games per season — requiring 5 means the scenario
// match never kicks in for exactly the matchups the user cares about.
// Bayesian shrinkage handles the noise at low samples (3 games gets
// 33% blend weight, not full replacement).
// May 2026 audit: prior MIN_PREFER_SAMPLES=3 and SHRINK_K=4 was the
// most overfit-prone path in the entire model. At N=3 matched games,
// blend weight = 3/(3+4) = 43% — nearly half the projection mid was
// being replaced by a 3-game compound (defender + outs + opponent)
// scenario mean. Combined with weightedSamples often dropping to ~1.5
// after recency-weighting, the gate `weightedSamples >= 1.8` was
// permissively letting through phantom signal. Tightened to:
//   MIN_PREFER_SAMPLES = 5: cleaner sample, 5/(5+8) = 38% weight
//   SHRINK_K = 8: matched-scenario sample needs to be substantial
//     before its mean dominates the projection
// Trade-off: scenario factor fires less often, but when it fires
// the magnitude is on a sample that survives the noise floor.
const MIN_PREFER_SAMPLES = 5;
// Hard floor — below this we don't return anything.
const MIN_RETURN_SAMPLES = 3;
// Bayesian shrinkage K — at K matched samples, scenario weight is 50%.
const SHRINK_K = 8;
// Recency half-life: matched games that are older than this contribute
// less to the scenario mean. Tightened from 45 → 21 after the Duren
// audit (May 2026): a 45-day window was averaging in 30+ PPG games
// from March with current 10 PPG slumps, producing a +5 scenario
// delta on a player who's been ice-cold for 3 weeks. NBA performance
// regimes shift on roughly 2–3 week timescales (role changes, minor
// injuries, fatigue cycles), so the half-life should be inside that
// window rather than spanning it. Empirical recheck: at 21 days,
// Duren's recency-weighted PPG comes out ~12 vs ~18 at 45 days —
// closer to his actual 7-game form.
const RECENCY_HALF_LIFE_DAYS = 21;
const RECENCY_LN2 = Math.log(2);
// Sanity gate: scenario-matched delta vs the recent baseline can't
// exceed FORM_ALIGNMENT_MAX_PCT of the recent baseline. Caps factor
// from going wild when the matched scenario games are concentrated
// in a different performance regime than the current one. 25% on a
// 15 PPG player = max ±3.75 PPG delta, enough room for genuine
// scenario lifts but not enough to overwhelm a clear slump signal.
export const SCENARIO_DELTA_MAX_PCT = 0.25;
// Defender exposure threshold — only count a game as "defender played"
// if they accumulated this many partial possessions on the shooter.
const DEFENDER_MIN_POSSESSIONS = 3;

export interface ScenarioBaselineResult {
  // Number of historical games matched.
  samples: number;
  // Sum of recency weights — when low, scenario mean is unstable.
  weightedSamples: number;
  // Match quality: "exact" = defender + ALL specified outs matched;
  // "partial" = defender + ≥half of outs matched;
  // "defender-only" = defender played but few/no out matches;
  // "out-only" = ≥half of outs matched but defender didn't play these
  //   games (less useful — primarily about absence effects).
  matchType: "exact" | "partial" | "defender-only" | "out-only";
  // Recency-weighted stat-line means. Already per-game.
  ppg: number;
  rebPg: number;
  astPg: number;
  threesPg: number;
  minutesPg: number;
  // Whether the caller should USE this as primary baseline (replacing
  // the layered approach) vs treat as informational. False when
  // samples are below the prefer-threshold.
  useAsPrimary: boolean;
  // For surfacing in factor detail strings.
  matchedGameDates: Date[];
}

// Find shooter's games where the primary defender guarded them, then
// score each by how well the OUT-teammate set matches tonight's set.
// Returns the recency-weighted mean of stat lines from the best
// matches.
export async function loadScenarioBaseline(
  prisma: PrismaClient,
  shooterId: string,
  primaryDefenderId: string | null,
  outTeammateIds: string[],
  // Hard ceiling on lookback. Avoids pulling 3-year-old games that
  // aren't representative of current rotations / coaching schemes.
  lookbackDays = 365,
  // Upper-bound cutoff — only consider games BEFORE this date. Critical
  // for back-test integrity: without an upper bound, callers projecting
  // for a future game could (in a replay/back-test path) include games
  // FROM the predicted game forward, causing direct outcome leakage.
  // In live production this is `new Date()` (now), so the production
  // path is safe — but enforcing the parameter at the function level
  // makes the back-test path correct too.
  asOf: Date = new Date(),
): Promise<ScenarioBaselineResult | null> {
  // No anchor — without a defender or any OUT teammate to match on,
  // there's nothing to scenario-match. Caller should use the recent
  // baseline as-is.
  if (!primaryDefenderId && outTeammateIds.length === 0) return null;

  const cutoff = new Date(asOf.getTime() - lookbackDays * 86_400_000);

  // Pull every game where the shooter played AND the game is finished.
  // Strict upper bound: game.date < asOf. Combined with the
  // `homeScore: not null` filter (game has finalized score), this
  // is a two-layer guarantee that no in-progress game leaks in.
  // Joining matchups + every relevant teammate's PlayerGameLog in one
  // batch keeps this O(games × teammates) memory but no N+1 queries.
  const shooterLogs = await prisma.playerGameLog.findMany({
    where: {
      playerId: shooterId,
      game: { homeScore: { not: null }, date: { gte: cutoff, lt: asOf } },
    },
    select: {
      gameId: true,
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
      minutes: true,
      game: {
        select: { id: true, date: true, homeTeamId: true, awayTeamId: true },
      },
      player: { select: { teamId: true } },
    },
    orderBy: { game: { date: "desc" } },
  });

  if (shooterLogs.length === 0) return null;

  const gameIds = shooterLogs.map((l) => l.gameId);

  // Defender presence in those games (≥ DEFENDER_MIN_POSSESSIONS on
  // this shooter). Only fetch if we have a defender to match.
  const defenderGameIds = new Set<string>();
  if (primaryDefenderId) {
    const matchups = await prisma.playerDefenderMatchup.findMany({
      where: {
        gameId: { in: gameIds },
        shooterId,
        defenderId: primaryDefenderId,
        partialPossessions: { gte: DEFENDER_MIN_POSSESSIONS },
      },
      select: { gameId: true },
    });
    for (const m of matchups) defenderGameIds.add(m.gameId);
  }

  // Teammate presence: for each OUT-teammate we want to know which
  // games they DID play (so we can negate to find "they were OUT"
  // games). Single in-clause query.
  const teammatePresence = new Map<string, Set<string>>(); // teammateId → set of gameIds played
  // Cross-roster fix (May 2026 review): the prior implementation
  // counted a teammate as OUT whenever they had no PlayerGameLog row
  // for that historical game. But missing-from-game-log can ALSO mean
  // "wasn't on the team yet" (traded mid-season, signed after the
  // game was played, two-way callup not yet promoted). Counting those
  // as "OUT" inflated `matchedOuts`, pushing thin scenarios into
  // higher match tiers than they deserve. Build a per-teammate
  // active-roster window from any game-log activity within ±20 days
  // of the historical game date — if a teammate had ZERO games
  // anywhere in that window, treat them as "not on team" and don't
  // count as OUT or PRESENT for scenario-matching purposes.
  const teammateActiveWindows = new Map<string, Set<number>>(); // teammateId → set of "day buckets" (date as YYYYMMDD int) where they played any game
  if (outTeammateIds.length > 0) {
    // First pull only games in our scenario window for the OUT-tally.
    const logs = await prisma.playerGameLog.findMany({
      where: {
        playerId: { in: outTeammateIds },
        gameId: { in: gameIds },
      },
      select: { playerId: true, gameId: true },
    });
    for (const id of outTeammateIds) teammatePresence.set(id, new Set());
    for (const l of logs) teammatePresence.get(l.playerId)?.add(l.gameId);

    // Second pull: ALL of each OUT-teammate's games (any team) so we
    // can detect roster activity windows. The cost is one extra
    // findMany; results are typically <500 rows total because we're
    // only fetching for a handful of OUT teammates.
    const allTeammateLogs = await prisma.playerGameLog.findMany({
      where: { playerId: { in: outTeammateIds } },
      select: { playerId: true, game: { select: { date: true } } },
    });
    for (const id of outTeammateIds) teammateActiveWindows.set(id, new Set());
    for (const l of allTeammateLogs) {
      if (!l.game?.date) continue;
      const dayBucket =
        l.game.date.getUTCFullYear() * 10000 +
        (l.game.date.getUTCMonth() + 1) * 100 +
        l.game.date.getUTCDate();
      teammateActiveWindows.get(l.playerId)?.add(dayBucket);
    }
  }
  // Helper: was this teammate active in NBA games within ±20 days of
  // the given date? If so, missing-from-game-log on that exact date
  // genuinely means OUT. If not, they probably weren't on the team
  // yet.
  const ROSTER_WINDOW_DAYS = 20;
  const wasOnRosterNear = (teammateId: string, gameDate: Date): boolean => {
    const buckets = teammateActiveWindows.get(teammateId);
    if (!buckets || buckets.size === 0) return false;
    const targetMs = gameDate.getTime();
    for (const bucket of buckets) {
      const yyyy = Math.floor(bucket / 10000);
      const mm = Math.floor((bucket % 10000) / 100) - 1;
      const dd = bucket % 100;
      const bucketMs = Date.UTC(yyyy, mm, dd);
      if (Math.abs(bucketMs - targetMs) <= ROSTER_WINDOW_DAYS * 86_400_000) {
        return true;
      }
    }
    return false;
  };

  // Score each game.
  type Scored = {
    gameId: string;
    date: Date;
    weight: number;
    points: number;
    rebounds: number;
    assists: number;
    threesMade: number;
    minutes: number;
    matchedOuts: number; // count of tonight's OUTs that were also out here
    defenderPlayed: boolean;
  };
  const scored: Scored[] = [];
  // Fix 1.1 (May 2026 audit): use asOf, not Date.now(). The function
  // documents asOf as the "back-test integrity" cutoff (see prologue
  // around line 96-104) and the lookback filter at line 122 already
  // anchors on it. Recency weights MUST anchor on the same tip-time
  // for back-tests to produce the right magnitudes; otherwise every
  // historical match gets weight ~0 and the scenario short-circuits
  // silently. In live production asOf ≈ Date.now(), so this is a no-op.
  const nowMs = asOf.getTime();
  for (const log of shooterLogs) {
    const date = log.game.date;
    const daysAgo = (nowMs - date.getTime()) / 86_400_000;
    const weight = Math.exp((-daysAgo * RECENCY_LN2) / RECENCY_HALF_LIFE_DAYS);
    const defenderPlayed = primaryDefenderId
      ? defenderGameIds.has(log.gameId)
      : false;
    let matchedOuts = 0;
    for (const outId of outTeammateIds) {
      // If teammate WASN'T on the roster around this game date, skip:
      // we can't tell whether they were "OUT" or "not on team yet."
      // Conservative: don't count either way.
      if (!wasOnRosterNear(outId, date)) continue;
      if (!teammatePresence.get(outId)?.has(log.gameId)) matchedOuts++;
    }
    scored.push({
      gameId: log.gameId,
      date,
      weight,
      points: log.points,
      rebounds: log.rebounds,
      assists: log.assists,
      threesMade: log.threesMade,
      minutes: log.minutes,
      matchedOuts,
      defenderPlayed,
    });
  }

  // Stratify: try strictest match first, fall through to looser tiers
  // until we have enough samples.
  const requireDefender = primaryDefenderId !== null;
  const totalOuts = outTeammateIds.length;
  // Half is rounded UP — for 3 outs we need ≥2 matches; for 1 out we
  // need that 1 to match.
  const HALF = Math.max(1, Math.ceil(totalOuts / 2));

  type Tier = {
    label: ScenarioBaselineResult["matchType"];
    filter: (s: Scored) => boolean;
  };
  const tiers: Tier[] = [];
  // Tier 1: defender + ALL outs match
  if (requireDefender && totalOuts > 0) {
    tiers.push({
      label: "exact",
      filter: (s) => s.defenderPlayed && s.matchedOuts === totalOuts,
    });
  }
  // Tier 2: defender + ≥half outs match
  if (requireDefender && totalOuts > 0) {
    tiers.push({
      label: "partial",
      filter: (s) => s.defenderPlayed && s.matchedOuts >= HALF,
    });
  }
  // Tier 3: defender played (no out constraint)
  if (requireDefender) {
    tiers.push({ label: "defender-only", filter: (s) => s.defenderPlayed });
  }
  // Tier 4: ≥half outs match (no defender constraint) — when defender
  // is absent or we only have OUT context.
  if (totalOuts > 0) {
    tiers.push({
      label: "out-only",
      filter: (s) => s.matchedOuts >= HALF,
    });
  }

  for (const tier of tiers) {
    const matched = scored.filter(tier.filter);
    if (matched.length < MIN_RETURN_SAMPLES) continue;
    const weightedSamples = matched.reduce((a, b) => a + b.weight, 0);
    if (weightedSamples <= 0) continue;
    const wPoints = matched.reduce((a, b) => a + b.points * b.weight, 0);
    const wReb = matched.reduce((a, b) => a + b.rebounds * b.weight, 0);
    const wAst = matched.reduce((a, b) => a + b.assists * b.weight, 0);
    const wThrees = matched.reduce((a, b) => a + b.threesMade * b.weight, 0);
    const wMin = matched.reduce((a, b) => a + b.minutes * b.weight, 0);
    return {
      samples: matched.length,
      weightedSamples,
      matchType: tier.label,
      ppg: wPoints / weightedSamples,
      rebPg: wReb / weightedSamples,
      astPg: wAst / weightedSamples,
      threesPg: wThrees / weightedSamples,
      minutesPg: wMin / weightedSamples,
      useAsPrimary:
        matched.length >= MIN_PREFER_SAMPLES && weightedSamples >= MIN_PREFER_SAMPLES * 0.6,
      matchedGameDates: matched
        .sort((a, b) => b.date.getTime() - a.date.getTime())
        .map((s) => s.date),
    };
  }
  return null;
}

// Compute a Bayesian-shrunk blend between the existing baseline (the
// recent-7 or current projection mid) and the scenario mean. Used by
// the projection to apply the scenario insight without fully replacing
// the baseline when sample is borderline.
//
// Returns the blended mid AND the implied delta the caller should
// apply (new − current). Caller then shifts mid/low/high by that delta
// and emits an explanation factor.
export function blendScenarioWithBaseline(
  current: number,
  scenarioMean: number,
  scenarioSamples: number,
  // Fix 1.3 (May 2026 audit): the rest of the module returns
  // `weightedSamples` as the effective sample size and computes
  // `scenarioMean` as a recency-weighted average. The shrinkage
  // denominator must use the same effective N — using raw count here
  // over-weights old matched games. Optional for back-compat; if
  // omitted, falls back to raw count (existing behavior).
  weightedSamples?: number,
): { blended: number; delta: number; weight: number } {
  const effectiveN =
    typeof weightedSamples === "number" && Number.isFinite(weightedSamples)
      ? weightedSamples
      : scenarioSamples;
  const w = effectiveN / (effectiveN + SHRINK_K);
  const blended = current * (1 - w) + scenarioMean * w;
  return { blended, delta: blended - current, weight: w };
}
