// Per-pair (defender, shooter) calibration. Aggregates the per-game
// matchup rows from `player_defender_matchups` (NBA boxscorematchupsv3
// data) into a leaner table keyed on the (defender, shooter) pair.
// For each pair, computes:
//
//   - Per-100-possession rates against THIS defender (pts/3PM/AST/FG%)
//   - The shooter's overall baseline across ALL defenders
//   - Bayesian-shrunk delta = pair-rate − baseline, capped per-stat
//
// At projection time, `loadDefenderEffectForShooter()` does a lineup-
// aware lookup: given a shooter and the opposing roster, it picks the
// most-frequent past defender who's actually playing tonight (filters
// out OUT/DOUBTFUL injuries) and returns the calibrated delta.
//
// Same Bayesian-shrinkage / wholesale-rebuild pattern as
// `teammateOutEffects.ts`. Recompute is idempotent and cheap (~3s).

import type { PrismaClient } from "@prisma/client";
import { effectHistory, eligibleEffectGame } from "./effectHistory";

// Bayesian shrinkage constant — number of (recency-weighted) partial
// possessions before the shrunk delta is at ~50% of the raw observed
// delta.
//
// Raised from 35 → 75 after the LaRavia-vs-SGA audit (May 2026):
// SGA had 28.89 partial possessions of LaRavia matchup data, ALL
// from garbage-time minutes in 4 blowouts. The old K=35 retained
// 45% of the raw delta — yielding a -8.41 shrunk delta on a pair
// that should be near-zero. K=75 retains only 28% of the raw, which
// pulls thin samples much harder toward the league mean. Combined
// with the garbage-time filter below, this makes per-pair effects
// require GENUINE non-blowout sample volume before they fire at
// projection-time strength.
const SHRINK_K = 75;

// Recency decay half-life in days. A game from `RECENCY_HALF_LIFE` days
// ago contributes 50% of the weight of a game today; a game from
// 2× half-life ago contributes 25%, etc. 60 days is a sports-analytics
// default — captures the "recent form is more predictive" intuition
// while still using a full season's data for sample size. The decay
// uses exp(-daysAgo × ln2 / HALF_LIFE) so the half-life math is exact.
const RECENCY_HALF_LIFE_DAYS = 60;
const RECENCY_LN2 = Math.log(2);

// Pair sample threshold for INCLUSION in the table. Pairs with less
// than 10 partial possessions are too thin to learn from — skip.
const MIN_PAIR_POSSESSIONS = 10;

// Asymmetric caps on the per-100 deltas. Defenders mostly suppress
// scorers (negative deltas) and rarely amplify them, so the lower
// bound is wider than the upper. Three-point and assist deltas are
// more symmetric — pressure can push both up (spamming threes) and
// down (forcing turnovers).
const MAX_PTS_DELTA_LOWER = -12;
const MAX_PTS_DELTA_UPPER = 6;
const MAX_THREES_DELTA_LOWER = -3;
const MAX_THREES_DELTA_UPPER = 1.5;
const MAX_AST_DELTA_LOWER = -3;
const MAX_AST_DELTA_UPPER = 3;

// Below this baseline points-per-100, the shooter is too low-volume
// for the ratio math to be stable. Skip.
const MIN_BASELINE_PTS_PER_100 = 8;

export interface RecomputeDefenderEffectsResult {
  pairsConsidered: number;
  pairsWritten: number;
  pairsSkipped: number; // below thresholds
  errors: string[];
}

interface PairAggregate {
  defenderId: string;
  shooterId: string;
  // Unweighted volume and distinct games measure physical coverage.
  observedPossessions: number;
  // Decayed volume and outcomes measure rates and confidence.
  partialPossessions: number;
  fga: number;
  fgm: number;
  points: number;
  threesAttempted: number;
  threesMade: number;
  assists: number;
  // Distinct game IDs where this pair matched up (after garbage-time
  // filter). Used at projection time to compute the realistic
  // per-game share (partialPossessions / gamesObserved). Without
  // this, every defender effect was scaled to the SHOOTER's full-
  // game possessions (~60), but McDaniels-vs-Jokić-class pairs
  // actually only match up for ~3-5 possessions per game due to
  // switching, position differences, lineup rotations.
  gameIds: Set<string>;
}

interface ShooterBaseline {
  partialPossessions: number;
  fga: number;
  fgm: number;
  points: number;
  threesAttempted: number;
  threesMade: number;
  assists: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export async function recomputeDefenderEffects(
  prisma: PrismaClient,
  asOf: Date = new Date(),
): Promise<RecomputeDefenderEffectsResult> {
  const result: RecomputeDefenderEffectsResult = {
    pairsConsidered: 0,
    pairsWritten: 0,
    pairsSkipped: 0,
    errors: [],
  };

  // Pull all matchup rows in one shot and aggregate in memory. The
  // table is small (~30k–60k rows for a full season) so this is
  // cheap. Avoids N+1 queries we'd hit aggregating per-pair via SQL.
  // Joins `game.date` so we can recency-weight each row — recent
  // matchups are more predictive than old ones (defenders adjust,
  // roles change mid-season, lineup contexts evolve).
  //
  // Also pulls `matchupMinutes` and the game's final score so we can
  // exclude GARBAGE-TIME rows below — see the filter inside the
  // aggregation loop. This is critical: without it, blowout matchups
  // (where stars sit Q4 and scrubs play out the clock) get treated
  // as "the defender held the star scoreless" when really they
  // never overlapped during competitive minutes.
  const rows = await prisma.playerDefenderMatchup.findMany({
    where: {
      game: effectHistory(asOf), partialPossessions: { gt: 0 },
      // Exclude short, low-possession stints before transferring them.
      // Keep the margin-dependent check and defensive checks below.
      NOT: { matchupMinutes: { gt: 0, lt: 1 }, partialPossessions: { lt: 5 } },
    },
    select: {
      gameId: true,
      defenderId: true,
      shooterId: true,
      partialPossessions: true,
      fga: true,
      fgm: true,
      points: true,
      threesAttempted: true,
      threesMade: true,
      assists: true,
      matchupMinutes: true,
      game: {
        select: { date: true, homeScore: true, awayScore: true },
      },
    },
  });

  // Recency weight reference point — "now" at recompute time. Per-row
  // weights are exp(-(now - gameDate)·ln2 / HALF_LIFE), so a game today
  // has weight 1.0, a game HALF_LIFE days ago has weight 0.5, etc.
  const nowMs = asOf.getTime();

  // Aggregate per (defender, shooter) pair AND per shooter (baseline),
  // each row scaled by its recency weight. After this loop, the
  // aggregate values are recency-weighted floats; rate math (per-100,
  // FG%, etc.) is correct because both numerator and denominator are
  // weighted by the same per-row factor.
  const byPair = new Map<string, PairAggregate>();
  const byShooter = new Map<string, ShooterBaseline>();
  let garbageTimeFiltered = 0;
  for (const r of rows) {
    if (!eligibleEffectGame(r.game, asOf) || !(r.partialPossessions > 0)) continue;
    const matchupMinutes = r.matchupMinutes ?? 0;
    const partialPoss = r.partialPossessions;
    const margin = Math.abs(r.game.homeScore! - r.game.awayScore!);
    // Garbage-time filter (revised May 2026 Embiid audit). Prior rules
    // dropped any row where margin > 20 AND matchupMinutes < 8 — but
    // KAT vs Embiid in the 5/5/2026 NYK +39 game had 16 partial
    // possessions over 3.8 minutes (real primary-defender coverage)
    // and got DROPPED. After dropping that game plus other heavily-
    // recency-decayed older games, KAT's pair-aggregate fell below
    // MIN_PAIR_POSSESSIONS=10 entirely, so KAT was REMOVED from
    // Embiid's DSE. Position-fallback then picked Mikal Bridges
    // (a guard, "G-F") as Embiid's tough defender instead — bug.
    //
    // New gate uses partialPossessions as the primary signal because
    // it directly measures coverage volume. Drop only when:
    //   1. Truly trivial (< 1 min AND < 5 partial poss): single
    //      coincidental tag, no real coverage.
    //   2. Decisive blowout (margin > 25) AND coverage was thin
    //      (< 8 partial poss): genuinely garbage-time only.
    // A 16-partial-possession matchup in a 39-pt blowout is now
    // KEPT (real coverage in Q1-Q3 even if Q4 was garbage).
    if (matchupMinutes > 0 && matchupMinutes < 1 && partialPoss < 5) {
      garbageTimeFiltered++;
      continue;
    }
    if (margin > 25 && partialPoss < 8) {
      garbageTimeFiltered++;
      continue;
    }
    const daysAgo = (nowMs - r.game.date.getTime()) / 86_400_000;
    const w = Math.exp((-daysAgo * RECENCY_LN2) / RECENCY_HALF_LIFE_DAYS);
    const pkey = `${r.defenderId}::${r.shooterId}`;
    const p = byPair.get(pkey) ?? {
      defenderId: r.defenderId,
      shooterId: r.shooterId,
      observedPossessions: 0,
      partialPossessions: 0,
      fga: 0,
      fgm: 0,
      points: 0,
      threesAttempted: 0,
      threesMade: 0,
      assists: 0,
      gameIds: new Set<string>(),
    };
    p.observedPossessions += r.partialPossessions;
    p.partialPossessions += r.partialPossessions * w;
    p.fga += r.fga * w;
    p.fgm += r.fgm * w;
    p.points += r.points * w;
    p.threesAttempted += r.threesAttempted * w;
    p.threesMade += r.threesMade * w;
    p.assists += r.assists * w;
    p.gameIds.add(r.gameId);
    byPair.set(pkey, p);

    const s = byShooter.get(r.shooterId) ?? {
      partialPossessions: 0,
      fga: 0,
      fgm: 0,
      points: 0,
      threesAttempted: 0,
      threesMade: 0,
      assists: 0,
    };
    s.partialPossessions += r.partialPossessions * w;
    s.fga += r.fga * w;
    s.fgm += r.fgm * w;
    s.points += r.points * w;
    s.threesAttempted += r.threesAttempted * w;
    s.threesMade += r.threesMade * w;
    s.assists += r.assists * w;
    byShooter.set(r.shooterId, s);
  }
  result.pairsConsidered = byPair.size;
  // eslint-disable-next-line no-console
  console.log(
    `[defenderEffects] additional garbage-time exclusions ${garbageTimeFiltered} of ${rows.length} transferred rows`,
  );

  // Compute per-shooter baselines once.
  const baselines = new Map<
    string,
    {
      ptsPer100: number;
      fgPct: number;
      threesPer100: number;
      astPer100: number;
    }
  >();
  for (const [shooterId, s] of byShooter) {
    if (s.partialPossessions <= 0) continue;
    if (s.fga <= 0) continue;
    const ptsPer100 = (s.points / s.partialPossessions) * 100;
    const fgPct = s.fgm / s.fga;
    const threesPer100 = (s.threesMade / s.partialPossessions) * 100;
    const astPer100 = (s.assists / s.partialPossessions) * 100;
    baselines.set(shooterId, { ptsPer100, fgPct, threesPer100, astPer100 });
  }

  const toWrite: Array<{
    defenderId: string;
    shooterId: string;
    partialPossessions: number;
    fga: number;
    fgm: number;
    points: number;
    threesAttempted: number;
    threesMade: number;
    assists: number;
    ptsPer100: number;
    fgPct: number;
    threesPer100: number;
    astPer100: number;
    baselinePtsPer100: number;
    baselineFgPct: number;
    baselineThreesPer100: number;
    baselineAstPer100: number;
    shrunkPtsDelta: number;
    shrunkThreesDelta: number;
    shrunkAstDelta: number;
    samples: number;
    gamesObserved: number;
    computedAt: Date;
  }> = [];

  for (const [, p] of byPair) {
    if (p.partialPossessions < MIN_PAIR_POSSESSIONS) {
      result.pairsSkipped++;
      continue;
    }
    const baseline = baselines.get(p.shooterId);
    if (!baseline) {
      result.pairsSkipped++;
      continue;
    }
    if (baseline.ptsPer100 < MIN_BASELINE_PTS_PER_100) {
      result.pairsSkipped++;
      continue;
    }
    const ptsPer100 = (p.points / p.partialPossessions) * 100;
    const fgPct = p.fga > 0 ? p.fgm / p.fga : 0;
    const threesPer100 = (p.threesMade / p.partialPossessions) * 100;
    const astPer100 = (p.assists / p.partialPossessions) * 100;

    const rawPtsDelta = ptsPer100 - baseline.ptsPer100;
    const rawThreesDelta = threesPer100 - baseline.threesPer100;
    const rawAstDelta = astPer100 - baseline.astPer100;

    const shrink = p.partialPossessions / (p.partialPossessions + SHRINK_K);
    // Fix 1.5 (May 2026 audit): per-stat sample availability gate.
    // The 3PT/AST per-100 deltas are noisy when the pair barely saw a
    // shot of that type — a rim-protector center who switched onto a
    // shooter for 5 possessions and never saw a 3PA shouldn't propagate
    // a phantom 3PT-defense credit. Multiplicative scaler is gentler
    // than a hard gate (no cliff at threshold-1 vs threshold).
    // 8 weighted threes / 6 weighted assists chosen as the points where
    // the empirical per-100 estimate becomes less than ~30% noise.
    const threesAttemptScale = Math.min(1, p.threesAttempted / 8);
    const astAttemptScale = Math.min(1, p.assists / 6);
    const shrunkPtsDelta = clamp(
      rawPtsDelta * shrink,
      MAX_PTS_DELTA_LOWER,
      MAX_PTS_DELTA_UPPER,
    );
    const shrunkThreesDelta = clamp(
      rawThreesDelta * shrink * threesAttemptScale,
      MAX_THREES_DELTA_LOWER,
      MAX_THREES_DELTA_UPPER,
    );
    const shrunkAstDelta = clamp(
      rawAstDelta * shrink * astAttemptScale,
      MAX_AST_DELTA_LOWER,
      MAX_AST_DELTA_UPPER,
    );

    // Aggregate count columns are Int in the schema. Round the
    // recency-weighted floats when persisting; the per-100 rates above
    // were computed from the un-rounded floats so accuracy is preserved.
    toWrite.push({
      defenderId: p.defenderId,
      shooterId: p.shooterId,
      // Only physical volume is divided by the raw game count. Weighted
      // counts, rates and shrinkage all use the decayed volume in samples.
      partialPossessions: p.observedPossessions,
      fga: Math.round(p.fga),
      fgm: Math.round(p.fgm),
      points: Math.round(p.points),
      threesAttempted: Math.round(p.threesAttempted),
      threesMade: Math.round(p.threesMade),
      assists: Math.round(p.assists),
      ptsPer100,
      fgPct,
      threesPer100,
      astPer100,
      baselinePtsPer100: baseline.ptsPer100,
      baselineFgPct: baseline.fgPct,
      baselineThreesPer100: baseline.threesPer100,
      baselineAstPer100: baseline.astPer100,
      shrunkPtsDelta,
      shrunkThreesDelta,
      shrunkAstDelta,
      samples: p.partialPossessions,
      gamesObserved: p.gameIds.size,
      computedAt: asOf,
    });
  }

  // Prisma batches these lazy writes in one transaction. An empty
  // source or failed insert must leave the last valid generation intact.
  if (toWrite.length) {
    const batches = [];
    for (let i = 0; i < toWrite.length; i += 1000) {
      batches.push(prisma.defenderShooterEffect.createMany({ data: toWrite.slice(i, i + 1000) }));
    }
    await prisma.$transaction([prisma.defenderShooterEffect.deleteMany({}), ...batches],
      { isolationLevel: "Serializable" });
    result.pairsWritten = toWrite.length;
  }
  return result;
}

// ----------------------------------------------------------------------------
// Projection-time lookup
// ----------------------------------------------------------------------------

function expectedCoverage(minutes: number, pace: number) {
  const volume = (minutes / 48) * pace * 0.9;
  return Number.isFinite(volume) && volume > 0 ? volume : 0;
}

export interface DefenderEffectLookup {
  defenderId: string;
  defenderName: string;
  samples: number;
  // Per-100-possession deltas (already shrunk + capped).
  ptsDeltaPer100: number;
  threesDeltaPer100: number;
  astDeltaPer100: number;
  // Source strategy used to pick this defender.
  source: "pair" | "blend" | "position-fallback";
  // Optional second-defender contribution when source = "blend".
  blendedWith?: { defenderName: string; samples: number };
  // For position-fallback picks, the defender's season minutes-per-game.
  // Frontend uses this to label low-confidence picks (e.g. "position-level
  // fallback (n mpg)") so users can tell when the chosen defender is a
  // rotation player vs a starter.
  fallbackMpg?: number;
  // When the #1 defender (by samples) was filtered out due to injury
  // status, the name of that primary defender so the cite can read
  // "vs Ausar (Duren doubtful — using #2 defender)" rather than just
  // "vs Ausar." Without this transparency users see a confusing cite
  // (Ausar isn't Mobley's primary defender) and lose trust in the
  // model's reasoning. Set only when the fallback fired.
  preferredDefenderUnavailable?: { name: string; reason: string };
  // Shooter's expected possessions tonight (mpg/48 × pace × 0.9 — the
  // shooter's TOTAL personal possessions). Used by the position-
  // fallback path which has no measured per-pair share, in conjunction
  // with FALLBACK_MATCHUP_SHARE.
  expectedPossessions: number;
  // Realistic per-game matchup share for THIS specific (defender,
  // shooter) pair. Computed as totalPartialPossessions /
  // gamesObserved during recomputeDefenderEffects. Replaces the prior
  // assumption that the defender guards the shooter for the full
  // game — that produced 6× over-weighting on average across the
  // dataset (see diagDsePairWeighting.ts). 0 for position-fallback
  // entries, which use FALLBACK_MATCHUP_SHARE × expectedPossessions
  // as a heuristic instead.
  avgPossessionsPerGame: number;
}

// Strong-match threshold — at this many partial possessions
// cumulative, we trust the pair-level effect on its own. Below this,
// fall back to position-level aggregate.
//
// Bumped 30 → 60 in the May 2026 LaRavia/SGA fix. "Partial possessions"
// is a noise unit, not a game count — 30 partial possessions is only
// ~5-7 minutes of overlap, which is well inside the random-variance
// band. Requiring 60 means roughly two full quarters of competitive
// matchup time before we trust the pair-level delta as STRONG.
const PAIR_STRONG_SAMPLES = 60;
// Lower bound: if even the top defender has fewer than this many
// possessions, no factor fires (signal too thin).
//
// Walked back 40 → 25 → 15 across two May 2026 audit rounds:
//   v1 (40): the original threshold was eliminating real rotation
//   defenders; Oubre at 39.7 raw samples got pushed to position-
//   fallback when he should be primary defender.
//   v2 (25): paired the fix with the garbage-time filter unblock
//   (was dropping 96% of rows due to mm<4 threshold). With the
//   correct filter, weighted-sample counts come down because:
//     - Most pre-2026 games carry near-zero weight (60-day half-life)
//     - The blowout filter excludes 1-2 very-recent matchups
//   So Oubre's effective samples for Brunson recompute to ~14.5
//   from a single competitive 41.5-pp game three months ago × 0.35
//   recency weight. Real signal but below the v2 threshold.
//   v3 (15): captures legit rotation defenders whose competitive-
//   game samples decay below 25 due to recency. Gate is now: at
//   least one recent competitive game with 15+ weighted partial
//   possessions. False-positive risk is bounded by SHRINK_K=75 +
//   garbage-time filter + position compatibility.
const PAIR_MIN_SAMPLES = 15;
// Blend threshold: when two defenders are within this ratio of each
// other's samples, blend their deltas by expected possession share.
// Blend two close-sample defenders so the projection isn't a winner-
// takes-all on samples alone. Bumped 1.3 → 1.7 alongside the v3
// PAIR_MIN_SAMPLES walkdown to 15: with smaller per-pair sample sizes
// (compared to the old buggy filter that retained inflated samples),
// pairs are routinely within ~50% of each other. The previous 1.3
// ratio meant a 18.9-sample primary alongside a 13.0-sample secondary
// got NO blending (1.45 > 1.3) — model used winner-takes-all on the
// 18.9 alone. With 1.7 they blend at sample-weighted proportions. The
// SHRINK_K=75 prior keeps thin-blend deltas honest.
const BLEND_RATIO = 1.7;

// Bucket the NBA position-strings into broad coverage classes for the
// position-fallback's defender-shooter compatibility filter. We don't
// want a backup C (e.g. Kornet) being returned as the "best defender"
// against a guard (e.g. Edwards) — they wouldn't share defensive
// assignments in real lineups. Without this filter the fallback over-
// fires: aggregating shrunkPtsDelta across ALL shooters favors centers
// (more extreme deltas from rim attempts), so a single C ends up
// pinned to every shooter who lacks a strong pair-level history.
//
// Buckets are intentionally permissive at the edges (G-F counts as
// both Guard and Wing for compatibility) since modern positional
// fluidity means a 6-6 wing might switch onto a guard. But a pure G
// can never be paired with a pure C in the fallback.
type PosBucket = "guard" | "wing" | "big";
function positionBuckets(position: string | null | undefined): Set<PosBucket> {
  if (!position) return new Set(["guard", "wing", "big"]); // unknown — allow all
  const out = new Set<PosBucket>();
  if (/G/.test(position)) out.add("guard");
  if (/F/.test(position)) out.add("wing");
  if (/C/.test(position)) out.add("big");
  return out;
}

// Directional position compatibility — "can this defender plausibly
// guard this shooter?" Earlier symmetric-bucket version had a known
// bug: pure-G shooter and pure-C defender both got the 'wing' bucket
// (G via 1-2-switch tolerance, C via 4-5-switch tolerance), so their
// intersection was non-empty and the model thought Drummond could
// guard Brunson. Confirmed in production: position-fallback was
// suggesting Drummond as Brunson's primary defender despite Drummond
// being a backup C who never actually guards point guards.
//
// New rules:
//   Pure G shooter (e.g., Brunson)  → defender must be G or F
//                                     (NOT a pure C)
//   Pure C shooter (e.g., Embiid)   → defender must be C or F
//                                     (NOT a pure G)
//   Wing/combo shooter              → defender can be anyone
//                                     (modern switching)
//   Combo defender (G-F, F-C, etc.) → defender role flexes; allow.
function positionsCompatible(
  shooterPos: string | null | undefined,
  defenderPos: string | null | undefined,
): boolean {
  if (!shooterPos || !defenderPos) return true;
  const sIsPureG = shooterPos === "G" || shooterPos === "PG" || shooterPos === "SG";
  const sIsPureC = shooterPos === "C";
  // Fix (May 2026 Embiid audit): the prior `/[GF]/.test(...)` and
  // `/[CF]/.test(...)` regexes were too permissive — "G-F" matches
  // both because the substring "F" appears, but a combo guard like
  // Mikal Bridges (position string "G-F") is NOT a legitimate center
  // defender for a Joel Embiid (position "C") matchup. The position-
  // fallback was picking Bridges as Embiid's "tough defender" because
  // (a) the garbage-time filter dropped KAT/Robinson/Anunoby's pair
  // data and (b) "G-F" passed the lax regex compatibility check.
  // Switch to explicit position-bucket whitelists.
  if (sIsPureG) {
    // Pure-G shooter: compatible with G/SG/PG/SF, F (true PF), F-G
    // (defensive wing), G-F (combo guard). NOT compatible with pure
    // bigs (C, F-C, C-F) — true centers don't switch onto guards.
    if (defenderPos === "C") return false;
    if (defenderPos === "F-C" || defenderPos === "C-F") return false;
    return true;
  }
  if (sIsPureC) {
    // Pure-C shooter: compatible with C, PF, F (true forward), F-C,
    // C-F. NOT compatible with combo guards (G-F, F-G) or any pure
    // guard position. The previous `/[CF]/.test("G-F")` returned true
    // because "F" appears as a substring; the bug shipped Mikal
    // Bridges (G-F) as a candidate Embiid defender.
    return (
      defenderPos === "C" ||
      defenderPos === "PF" ||
      defenderPos === "F" ||
      defenderPos === "F-C" ||
      defenderPos === "C-F"
    );
  }
  // Everything else (wings, combo forwards): allow any non-guard
  // defender. Pure guards (PG/SG/G) shouldn't be the primary defender
  // on a SF/PF shooter, but combo guards (G-F) often are in modern
  // switching schemes.
  if (
    defenderPos === "PG" ||
    defenderPos === "SG" ||
    defenderPos === "G"
  ) {
    // Allow if shooter is a guard-leaning combo (G-F)
    return shooterPos === "G-F" || shooterPos === "F-G";
  }
  return true;
}

// Candidate rows for one (shooter, opponent roster) lookup. Pulls all
// pair effects for this shooter on the opposing team; includes the
// defender's player record so we can check current teamId (filter out
// players who've been traded since accumulating matchups against this
// shooter). Shared by the single-defender pick AND the multi-defender
// list — the analyzer needs both per player, and this query used to
// run twice with identical arguments per shooter per analyze.
async function fetchPairCandidates(
  prisma: PrismaClient,
  shooterId: string,
  opponentTeamId: string,
  asOf?: Date,
) {
  return prisma.defenderShooterEffect.findMany({
    where: {
      shooterId,
      ...(asOf ? { computedAt: { lte: asOf } } : {}),
      defender: { teamId: opponentTeamId },
    },
    include: {
      defender: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
    orderBy: { samples: "desc" },
  });
}
type PairCandidates = Awaited<ReturnType<typeof fetchPairCandidates>>;

export async function loadDefenderEffectForShooter(
  prisma: PrismaClient,
  shooterId: string,
  opponentTeamId: string,
  outOpponentIds: Set<string>,
  shooterMinutesPerGame: number,
  matchupPace: number, // possessions per 48 min for this matchup
  // Shooter's position (G / F / C / G-F / etc.) used to gate the
  // position-fallback so a backup C can't fire as the "best defender"
  // against a guard. When null, fallback is unfiltered (legacy
  // behavior — used by callers without position data).
  shooterPosition?: string | null,
  fallbackCache?: DefenderFallbackCache,
  asOf?: Date,
): Promise<DefenderEffectLookup | null> {
  const candidates = await fetchPairCandidates(prisma, shooterId, opponentTeamId, asOf);
  return deriveSingleDefenderFromCandidates(
    prisma,
    candidates,
    opponentTeamId,
    outOpponentIds,
    shooterMinutesPerGame,
    matchupPace,
    shooterPosition ?? null,
    fallbackCache,
    asOf,
  );
}

async function deriveSingleDefenderFromCandidates(
  prisma: PrismaClient,
  candidates: PairCandidates,
  opponentTeamId: string,
  outOpponentIds: Set<string>,
  shooterMinutesPerGame: number,
  matchupPace: number,
  shooterPosition: string | null,
  fallbackCache?: DefenderFallbackCache,
  asOf?: Date,
): Promise<DefenderEffectLookup | null> {
  // Filter out OUT/DOUBTFUL defenders (lineup-awareness — see plan).
  // This is the user's specific concern: when Holiday is out, Murphy
  // should be picked instead.
  const eligible = candidates.filter((c) => !outOpponentIds.has(c.defenderId));

  // Detect "#1 defender filtered out due to injury status" — used by
  // the Mobley/Ausar transparency fix. When the highest-samples
  // defender (#1 by `orderBy` above) is in `outOpponentIds`, the
  // function falls through to #2 (e.g., Ausar over Duren). Without
  // this signal the cite reads "vs Ausar" with no context — users
  // who know basketball ask "but Duren is the primary, why Ausar?"
  // Capture the displaced #1's name so downstream callers can render
  // "vs Ausar (Duren doubtful — using #2 defender)".
  const candidateTop = candidates[0];
  const preferredDefenderUnavailable =
    candidateTop && outOpponentIds.has(candidateTop.defenderId)
      ? {
          name: `${candidateTop.defender.firstName} ${candidateTop.defender.lastName}`,
          reason: "doubtful",
        }
      : undefined;

  // Personal possessions estimate for converting per-100 to per-game.
  // (mpg / 48) × matchupPace × 0.9 (≈ team usage share). Typical
  // starter: 30/48 × 99 × 0.9 ≈ 56 personal possessions.
  const expectedPossessions = expectedCoverage(shooterMinutesPerGame, matchupPace);

  if (eligible.length === 0) {
    // No eligible pair — try position-level fallback. Pick the
    // OPPONENT's overall best defender (lowest avg shrunkPtsDelta
    // across all their shooters with samples ≥ 30) who is playing.
    return await positionLevelFallback(
      prisma,
      opponentTeamId,
      outOpponentIds,
      expectedPossessions,
      shooterPosition,
      fallbackCache,
      asOf,
    );
  }

  const top = eligible[0];
  if (top.samples < PAIR_MIN_SAMPLES) {
    return await positionLevelFallback(
      prisma,
      opponentTeamId,
      outOpponentIds,
      expectedPossessions,
      shooterPosition,
      fallbackCache,
      asOf,
    );
  }

  // Count actual possessions per observed game. Recency decay already
  // enters the rate and its shrinkage through samples.
  const topAvgPerGame =
    top.gamesObserved > 0 ? top.partialPossessions / top.gamesObserved : 0;

  // Blend check: if a second eligible defender has samples within
  // BLEND_RATIO of the top, combine their per-game assignments.
  const second = eligible.length > 1 ? eligible[1] : null;
  if (
    second &&
    second.samples >= PAIR_MIN_SAMPLES &&
    top.samples / second.samples <= BLEND_RATIO
  ) {
    const totalW = top.samples + second.samples;
    // Blended share: sum of both defenders' per-game shares is the
    // right answer because a blend represents BOTH guarding the
    // shooter, so the combined exposure is additive.
    const secondAvgPerGame =
      second.gamesObserved > 0 ? second.partialPossessions / second.gamesObserved : 0;
    // Rates already reflect the confidence in each pair. The combined
    // rate times total volume must recover the two per-game contributions.
    const volume = topAvgPerGame + secondAvgPerGame;
    const blend = (first: number, other: number) =>
      volume > 0 ? (first * topAvgPerGame + other * secondAvgPerGame) / volume : 0;
    return {
      defenderId: top.defenderId,
      defenderName: `${top.defender.firstName} ${top.defender.lastName}`,
      samples: totalW,
      ptsDeltaPer100: blend(top.shrunkPtsDelta, second.shrunkPtsDelta),
      threesDeltaPer100: blend(top.shrunkThreesDelta, second.shrunkThreesDelta),
      astDeltaPer100: blend(top.shrunkAstDelta, second.shrunkAstDelta),
      source: "blend",
      blendedWith: {
        defenderName: `${second.defender.firstName} ${second.defender.lastName}`,
        samples: second.samples,
      },
      expectedPossessions,
      avgPossessionsPerGame: Math.min(volume, expectedPossessions),
      preferredDefenderUnavailable,
    };
  }

  // Strong pair-level match.
  if (top.samples >= PAIR_STRONG_SAMPLES) {
    return {
      defenderId: top.defenderId,
      defenderName: `${top.defender.firstName} ${top.defender.lastName}`,
      samples: top.samples,
      ptsDeltaPer100: top.shrunkPtsDelta,
      threesDeltaPer100: top.shrunkThreesDelta,
      astDeltaPer100: top.shrunkAstDelta,
      source: "pair",
      expectedPossessions,
      avgPossessionsPerGame: Math.min(topAvgPerGame, expectedPossessions),
      preferredDefenderUnavailable,
    };
  }

  // Mid-strength: between MIN and STRONG. Use it but the shrunk delta
  // is already heavily damped by SHRINK_K, so this is fine.
  return {
    defenderId: top.defenderId,
    defenderName: `${top.defender.firstName} ${top.defender.lastName}`,
    samples: top.samples,
    ptsDeltaPer100: top.shrunkPtsDelta,
    threesDeltaPer100: top.shrunkThreesDelta,
    astDeltaPer100: top.shrunkAstDelta,
    source: "pair",
    expectedPossessions,
    avgPossessionsPerGame: Math.min(topAvgPerGame, expectedPossessions),
    preferredDefenderUnavailable,
  };
}

// Multi-defender lookup (May 2026 v4 share-weighted summation).
//
// Replaces the old "pick top-1 defender, optionally blend top-2"
// approach with a return of EVERY measurable defender on the
// opposing roster. The analyzer then sums share-weighted
// contributions across all of them — capturing team-direct-defense
// rather than just the dominant single matchup.
//
// Per the methodology agent review (NBA analytics literature
// validated): summation is the correct functional form; missing-
// data-as-zero is correct (don't normalize to 100% share); share-
// weighting beats sample-size weighting for projection. Known
// limitation: lineup confounding (can't separate one defender's
// contribution from team-scheme behind them) requires lineup-
// level RAPM which we don't ingest yet.
export async function loadAllDefenderEffectsForShooter(
  prisma: PrismaClient,
  shooterId: string,
  opponentTeamId: string,
  outOpponentIds: Set<string>,
  shooterMinutesPerGame: number,
  matchupPace: number,
  asOf?: Date,
): Promise<DefenderEffectLookup[]> {
  const candidates = await fetchPairCandidates(prisma, shooterId, opponentTeamId, asOf);
  return deriveAllDefendersFromCandidates(
    candidates,
    outOpponentIds,
    shooterMinutesPerGame,
    matchupPace,
  );
}

function deriveAllDefendersFromCandidates(
  candidates: PairCandidates,
  outOpponentIds: Set<string>,
  shooterMinutesPerGame: number,
  matchupPace: number,
): DefenderEffectLookup[] {
  // Note: NO position-compatibility filter is applied here.
  // boxscorematchupsv3 records ACTUAL defender-shooter possessions
  // including switches — a backup C briefly guarding a guard during
  // a screen action is REAL data, not a position-mismatch error to
  // filter out. The single-defender path's position filter applies
  // only to the position-FALLBACK case (when no measured pair data
  // exists), not to measured pairs. We mirror that behavior here:
  // measured pairs are kept regardless of position; the existing
  // per-100 caps + credibility weighting + share-weighting handle
  // thin-sample switching residue without needing a position gate.
  const eligible = candidates.filter(
    (c) => !outOpponentIds.has(c.defenderId) && c.samples >= PAIR_MIN_SAMPLES,
  );
  if (eligible.length === 0) return [];

  const expectedPossessions = expectedCoverage(shooterMinutesPerGame, matchupPace);

  const results: DefenderEffectLookup[] = [];
  for (const c of eligible) {
    const avgPerGame =
      c.gamesObserved > 0 ? c.partialPossessions / c.gamesObserved : 0;
    if (avgPerGame <= 0) continue;
    results.push({
      defenderId: c.defenderId,
      defenderName: `${c.defender.firstName} ${c.defender.lastName}`,
      samples: c.samples,
      ptsDeltaPer100: c.shrunkPtsDelta,
      threesDeltaPer100: c.shrunkThreesDelta,
      astDeltaPer100: c.shrunkAstDelta,
      source: "pair",
      expectedPossessions,
      avgPossessionsPerGame: avgPerGame,
    });
  }
  // Different defenders' averages can come from different games.
  // They share one projected game, so preserve the mix without allocating
  // more possessions than this shooter is expected to play.
  const total = results.reduce((n, d) => n + d.avgPossessionsPerGame, 0);
  if (total > expectedPossessions) {
    for (const d of results) d.avgPossessionsPerGame *= expectedPossessions / total;
  }
  return results;
}

// Combined lookup for callers that need BOTH the single-defender pick
// and the multi-defender list for the same shooter (the matchup
// analyzer needs both per contributor). One candidates query serves
// both derivations — the standalone loaders above each re-run the
// identical query, which doubled the round-trips per player.
export interface DefenderEffectsForShooter {
  single: DefenderEffectLookup | null;
  all: DefenderEffectLookup[];
}

export async function loadDefenderEffectsForShooter(
  prisma: PrismaClient,
  shooterId: string,
  opponentTeamId: string,
  outOpponentIds: Set<string>,
  shooterMinutesPerGame: number,
  matchupPace: number,
  shooterPosition?: string | null,
  fallbackCache?: DefenderFallbackCache,
  asOf?: Date,
): Promise<DefenderEffectsForShooter> {
  const candidates = await fetchPairCandidates(prisma, shooterId, opponentTeamId, asOf);
  const single = await deriveSingleDefenderFromCandidates(
    prisma,
    candidates,
    opponentTeamId,
    outOpponentIds,
    shooterMinutesPerGame,
    matchupPace,
    shooterPosition ?? null,
    fallbackCache,
    asOf,
  );
  const all = deriveAllDefendersFromCandidates(
    candidates,
    outOpponentIds,
    shooterMinutesPerGame,
    matchupPace,
  );
  return { single, all };
}

// Minimum minutes-per-game thresholds for the position-level fallback.
// Without a minutes filter, an end-of-bench wing with strong per-possession
// defense (e.g. Javonte Green at ~13.9 mpg on DET) can outrank a 30-mpg
// starting wing because aggregate shrunkPtsDelta is most negative. That
// produced the "Donovan Mitchell's primary defender = Javonte Green"
// production bug in May 2026.
//
// Tiered fallback:
//   - First try defenders with ≥ STARTER_MPG mpg (rotation regulars and
//     starters). This is the right pick for "primary defender" tonight.
//   - If nobody on the opponent's roster qualifies (e.g. injuries gutted
//     the wings), drop to ≥ ROTATION_MPG mpg (deeper rotation player).
//   - If still nobody qualifies, return null rather than firing a fringe
//     5-mpg player as the projected primary defender.
const FALLBACK_STARTER_MPG = 18;
const FALLBACK_ROTATION_MPG = 12;

type FallbackDefenderAgg = {
  defenderId: string;
  name: string;
  position: string | null;
  weightedPts: number;
  weightedThrees: number;
  weightedAst: number;
  totalSamples: number;
};
interface FallbackAggregate {
  defenders: FallbackDefenderAgg[];
  mpgByDefender: Map<string, number>;
}

// Per-analyze cache for the fallback aggregate. The two queries behind
// positionLevelFallback depend on opponentTeamId and the projection cutoff — the out-tonight,
// position, and minutes filters all run in memory afterwards — yet the
// aggregate was re-queried for every shooter on the side (~7 shooters ×
// 2 queries per team per analyze). Callers that loop over a roster
// create one cache per analyze and pass it through; the promise value
// gives concurrent shooters single-flight semantics.
export type DefenderFallbackCache = Map<string, Promise<FallbackAggregate>>;

export function createDefenderFallbackCache(): DefenderFallbackCache {
  return new Map();
}

async function loadFallbackAggregate(
  prisma: PrismaClient,
  opponentTeamId: string,
  asOf?: Date,
): Promise<FallbackAggregate> {
  // Pull all the opponent's defender effects with at least 30
  // possessions. Group by defender, average their pts deltas. Also
  // pull defender position so we can filter by compatibility.
  const allEffects = await prisma.defenderShooterEffect.findMany({
    where: {
      defender: { teamId: opponentTeamId },
      ...(asOf ? { computedAt: { lte: asOf } } : {}),
      samples: { gte: 30 },
    },
    select: {
      defenderId: true,
      samples: true,
      shrunkPtsDelta: true,
      shrunkThreesDelta: true,
      shrunkAstDelta: true,
      defender: {
        select: { id: true, firstName: true, lastName: true, position: true },
      },
    },
  });
  const agg = new Map<string, FallbackDefenderAgg>();
  for (const e of allEffects) {
    const cur =
      agg.get(e.defenderId) ?? {
        defenderId: e.defenderId,
        name: `${e.defender.firstName} ${e.defender.lastName}`,
        position: e.defender.position,
        weightedPts: 0,
        weightedThrees: 0,
        weightedAst: 0,
        totalSamples: 0,
      };
    cur.weightedPts += e.shrunkPtsDelta * e.samples;
    cur.weightedThrees += e.shrunkThreesDelta * e.samples;
    cur.weightedAst += e.shrunkAstDelta * e.samples;
    cur.totalSamples += e.samples;
    agg.set(e.defenderId, cur);
  }
  // Pull season minutes-per-game for every defender that survived the
  // ≥30-sample / sample-aggregation pass. We need this to filter out
  // end-of-bench wings whose strong per-possession defensive metrics
  // outrank rotation starters in the aggregate (see Donovan Mitchell /
  // Javonte Green production bug, May 2026). Single batched query keyed
  // by playerId — no N+1.
  const candidateIds = [...agg.keys()];
  const mpgRows =
    candidateIds.length > 0
      ? await prisma.playerStats.findMany({
          where: {
            playerId: { in: candidateIds }, scope: "season",
            ...(asOf ? { fetchedAt: { lte: asOf } } : {}),
          },
          orderBy: { season: "desc" },
          select: { playerId: true, minutesPerGame: true },
        })
      : [];
  const mpgByDefender = new Map<string, number>();
  for (const r of mpgRows) {
    if (!mpgByDefender.has(r.playerId)) mpgByDefender.set(r.playerId, r.minutesPerGame);
  }
  return { defenders: [...agg.values()], mpgByDefender };
}

function getFallbackAggregate(
  prisma: PrismaClient,
  opponentTeamId: string,
  cache?: DefenderFallbackCache,
  asOf?: Date,
): Promise<FallbackAggregate> {
  const key = asOf ? `${opponentTeamId}:${asOf.getTime()}` : opponentTeamId;
  if (!cache) return loadFallbackAggregate(prisma, opponentTeamId, asOf);
  let promise = cache.get(key);
  if (!promise) {
    promise = loadFallbackAggregate(prisma, opponentTeamId, asOf);
    cache.set(key, promise);
    // Don't let one failed load poison every later shooter on this
    // side — evict so the next caller retries, matching the old
    // per-shooter query semantics where each attempt was independent.
    void promise.catch(() => cache.delete(key));
  }
  return promise;
}

// Position-level fallback: pick the OPPONENT's best perimeter
// defender — measured as the player with the most-negative average
// `shrunkPtsDelta` across all their shooter pairs (with sample ≥ 30
// per pair). Used when the specific shooter doesn't have enough
// pair-level history with anyone on the opponent.
async function positionLevelFallback(
  prisma: PrismaClient,
  opponentTeamId: string,
  outOpponentIds: Set<string>,
  expectedPossessions: number,
  // Shooter's position. When non-null, only return defenders whose
  // position is compatible (same broad bucket) with the shooter's.
  // Prevents the "Kornet vs Edwards" matchup-impossibility bug where
  // a backup C wins the fallback for an entire opposing roster of
  // guards because his aggregate shrunkPtsDelta is most negative.
  shooterPosition: string | null,
  fallbackCache?: DefenderFallbackCache,
  asOf?: Date,
): Promise<DefenderEffectLookup | null> {
  const { defenders, mpgByDefender } = await getFallbackAggregate(
    prisma,
    opponentTeamId,
    fallbackCache,
    asOf,
  );
  // Filter to playing defenders, then pick the most-suppressing one
  // (most-negative average pts delta). When a shooter position is
  // supplied, also drop defenders whose position bucket can't plausibly
  // cover the shooter (G never defends C, etc.) — see positionsCompatible
  // for the bucket rules. This prevents the "Kornet (C) vs Edwards (G)"
  // misfire where the fallback over-fires across an entire roster.
  let eligible = defenders
    .filter((d) => !outOpponentIds.has(d.defenderId))
    .filter((d) => d.totalSamples >= 100); // total across shooters
  if (shooterPosition) {
    const compat = eligible.filter((d) =>
      positionsCompatible(shooterPosition, d.position),
    );
    // Only filter if at least one position-compatible defender exists.
    // If none do (e.g. opponent has no compatible defenders with
    // sufficient samples), prefer no fallback over a wrong-position one.
    if (compat.length > 0) {
      eligible = compat;
    } else {
      // No compatible defender → return null rather than emitting a
      // mis-positioned tough-defender factor. Better to fire no factor
      // than the wrong factor.
      return null;
    }
  }
  if (eligible.length === 0) return null;

  // Tiered minutes filter — try starters/rotation-regulars first, then
  // deeper rotation, else give up rather than picking a fringe player.
  // A defender with no PlayerStats row gets mpg=0 and is treated as
  // ineligible; this is the safe default for two-way / G-League call-ups
  // who don't have a season scope row yet.
  const mpgFor = (d: FallbackDefenderAgg) => mpgByDefender.get(d.defenderId) ?? 0;
  let mpgFiltered = eligible.filter(
    (d) => mpgFor(d) >= FALLBACK_STARTER_MPG,
  );
  if (mpgFiltered.length === 0) {
    mpgFiltered = eligible.filter((d) => mpgFor(d) >= FALLBACK_ROTATION_MPG);
  }
  if (mpgFiltered.length === 0) {
    // No rotation-level defender available. Better to return no
    // defender effect than to anchor on a 5-mpg fringe player.
    return null;
  }
  eligible = mpgFiltered;

  eligible.sort(
    (a, b) => a.weightedPts / a.totalSamples - b.weightedPts / b.totalSamples,
  );
  const best = eligible[0];
  // Half the pair-level effect — fallback is less specific so we
  // don't apply the full delta.
  const SCALE = 0.5;
  // Position-fallback path has no per-pair `gamesObserved` to draw
  // from, so we estimate the matchup share from typical primary-
  // defender data. Empirically (per diagDsePairWeighting.ts audit
  // May 2026) primary same-position defenders cover ~25% of the
  // shooter's possessions per game (Gobert-Jokic at 40-71% is the
  // upper end; most starters cover their assigned shooter for
  // 15-25%). 25% × 60 expected possessions ≈ 15 partial possessions
  // per game, which is in the right ballpark.
  const FALLBACK_MATCHUP_SHARE = 0.25;
  return {
    defenderId: best.defenderId,
    defenderName: best.name,
    samples: best.totalSamples,
    ptsDeltaPer100: (best.weightedPts / best.totalSamples) * SCALE,
    threesDeltaPer100: (best.weightedThrees / best.totalSamples) * SCALE,
    astDeltaPer100: (best.weightedAst / best.totalSamples) * SCALE,
    source: "position-fallback",
    fallbackMpg: mpgFor(best),
    expectedPossessions,
    avgPossessionsPerGame: expectedPossessions * FALLBACK_MATCHUP_SHARE,
  };
}
