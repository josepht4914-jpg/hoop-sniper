// Defender-residual baseline normalization.
//
// THE PROBLEM
// -----------
// The model uses a player's last-7 (median) as the projection baseline.
// But that baseline is BIASED by which defenders the player happened to
// face in those 7 games. A star whose last 5 games were vs elite
// perimeter defenders has a depressed baseline; a role player whose
// last 5 were vs sieves has an inflated baseline. Then we apply
// tonight's defender effect on top of that biased starting point —
// double-counting on one side, missing on the other.
//
// THE FIX
// -------
// For each game in the baseline window, identify the primary defender
// who guarded the player and subtract that defender's calibrated per-
// game effect from the player's actual points. The "neutralized" value
// is what the player would have scored against an average defender.
// Average those neutralized values to get the player's true-talent
// baseline. Tonight's defender effect then layers cleanly on top.
//
// EXAMPLE (from agent backtest, May 2026)
// ---------------------------------------
//   Jokić last-7 raw median = 24.0 PPG
//   Jokić last-7 neutralized = 33.1 PPG  (+9.1)
//     5 of 7 baseline games covered; dominant defenders had
//     calibrated -1.2 to -2.4 per-game effects on Jokić
//   Brunson 28.0 → 26.2 (-1.8): inverse case — recent defenders
//     were below average, neutralization correctly LOWERS baseline
//
// SAFEGUARDS
// ----------
// 1. Per-game cap of ±5 PPG on the neutralization adjustment
//    (defends against a mis-calibrated pair effect amplifying)
// 2. Pair samples ≥ 30 partial-possessions before we trust the
//    delta (matches the existing PAIR_STRONG_SAMPLES threshold)
// 3. Coverage shrinkage: when only K of N games have defender data,
//    blend `K/N × neutralized + (1-K/N) × raw`. Capped at 0.7 max
//    weight — never 100% trust in neutralization
// 4. Garbage-time filter: skip baseline games where the matchup
//    occurred in a blowout (margin > 20 AND matchupMinutes < 8) —
//    same filter applied at calibration ingest

import type { PrismaClient } from "@prisma/client";

const LEAGUE_PACE = 99;
const PAIR_MIN_SAMPLES = 30;
const PER_GAME_CAP = 5;
const MAX_COVERAGE_WEIGHT = 0.7;
// Garbage-time and dust-matchup thresholds. Mirrored from
// defenderEffects.ts so we don't apply neutralization using
// the very rows we filter out at calibration time.
const MIN_MATCHUP_MINUTES = 4;
const MIN_PARTIAL_POSSESSIONS = 3;
const BLOWOUT_MARGIN = 20;
const BLOWOUT_MATCHUP_MIN = 8;

export interface NeutralizationResult {
  // Per-game neutralized point value. When a game isn't covered
  // (no matchup data, dust pair, or garbage-time filter) the entry
  // is omitted — caller falls back to the raw value for that game.
  neutralizedByGame: Map<string, number>;
  // Fraction of input games we successfully neutralized. Used by
  // the consumer to shrink the neutralized average toward the raw
  // average (we never fully trust neutralization).
  coverage: number;
  // For factor-detail strings: which defender we identified per
  // game. Useful for the "defender adjustment +6.4 from {names}"
  // UI annotation.
  dominantDefenderByGame: Map<string, string>;
  // Per-game adjustment (signed) — caller can sum to display the
  // total adjustment that went into the baseline.
  adjustmentByGame: Map<string, number>;
}

interface InputGame {
  gameId: string;
  minutes: number;
  points: number;
}

// Compute neutralized point values for each game in the input list.
// The shape mirrors what the matchupAnalyzer passes when building the
// last-7 median baseline; coverage + dominantDefenderByGame are
// surfaced for transparency in factor-detail strings.
export async function loadNeutralizedPointsByGame(
  prisma: PrismaClient,
  playerId: string,
  games: InputGame[],
): Promise<NeutralizationResult> {
  const empty: NeutralizationResult = {
    neutralizedByGame: new Map(),
    coverage: 0,
    dominantDefenderByGame: new Map(),
    adjustmentByGame: new Map(),
  };
  if (games.length === 0) return empty;

  const gameIds = games.map((g) => g.gameId);

  // 1. Pull all matchup rows + game scores for the input games.
  //    `gameId IN (...)` + `shooterId = playerId` is index-friendly.
  //    Pull the game's homeScore/awayScore so we can apply the
  //    blowout filter consistently with calibration.
  const matchups = await prisma.playerDefenderMatchup.findMany({
    where: {
      gameId: { in: gameIds },
      shooterId: playerId,
      partialPossessions: { gte: MIN_PARTIAL_POSSESSIONS },
      matchupMinutes: { gte: MIN_MATCHUP_MINUTES },
    },
    select: {
      gameId: true,
      defenderId: true,
      partialPossessions: true,
      matchupMinutes: true,
      game: {
        select: { homeScore: true, awayScore: true },
      },
    },
  });

  // 2. Identify the TOP 2 defenders per game by partial-possessions.
  //    Why top 2 instead of winner-takes-all: NBA defenses cross-
  //    match a lot. A wing like McDaniels might guard Murray for
  //    3 stints × 2 minutes (= 6 min total spread across 3
  //    possession buckets), while a guard like DiVincenzo gets
  //    1 long 5-min stint. The single-largest-PP-bucket "wins"
  //    even though McDaniels actually guarded Murray for MORE
  //    total time. Blending by PP share fixes that — if the top
  //    2 are within 1.7× of each other, treat them as co-primary
  //    and weight their effects by share. Otherwise use #1 alone.
  //
  //    Drop garbage-time matchups (large margin AND short matchup
  //    time) to keep neutralization from amplifying noise.
  type DefRow = { defenderId: string; partialPossessions: number };
  const byGameRows = new Map<string, DefRow[]>();
  for (const m of matchups) {
    const homeScore = m.game.homeScore ?? null;
    const awayScore = m.game.awayScore ?? null;
    const margin =
      homeScore != null && awayScore != null
        ? Math.abs(homeScore - awayScore)
        : 0;
    if (margin > BLOWOUT_MARGIN && m.matchupMinutes < BLOWOUT_MATCHUP_MIN) {
      // Garbage-time matchup. Skip — same logic as calibration ingest
      // so we don't neutralize using rows we don't even calibrate from.
      continue;
    }
    const arr = byGameRows.get(m.gameId) ?? [];
    arr.push({
      defenderId: m.defenderId,
      partialPossessions: m.partialPossessions,
    });
    byGameRows.set(m.gameId, arr);
  }
  // Sort each game's rows desc by PP and keep the top 2 for blending.
  const dominantByGame = new Map<string, string>();
  const allDefenderIds = new Set<string>();
  // Keep the per-game top-2 list available downstream so we can
  // blend their deltas. Map<gameId, [{id, ppShare}, ...]>
  const topDefendersByGame = new Map<
    string,
    Array<{ defenderId: string; share: number }>
  >();
  // Threshold for treating defender #2 as co-primary. If
  // top.pp / second.pp <= BLEND_RATIO, blend. Otherwise winner-
  // takes-all. 1.7× is empirical: in MIN-cross-match games the top-
  // two PPs typically sit at ~1.2-1.6×. A run-away #1 (e.g. when one
  // defender truly locks up the matchup) still gets winner-takes-all.
  const BLEND_RATIO = 1.7;
  for (const [gid, rows] of byGameRows) {
    rows.sort((a, b) => b.partialPossessions - a.partialPossessions);
    const top = rows[0];
    const second = rows[1];
    if (!top) continue;
    allDefenderIds.add(top.defenderId);
    // Always store the #1 dominant for transparency / labeling.
    dominantByGame.set(gid, top.defenderId);
    if (
      second &&
      top.partialPossessions / second.partialPossessions <= BLEND_RATIO
    ) {
      // Co-primary: blend by PP share.
      const totalPP = top.partialPossessions + second.partialPossessions;
      const topShare = top.partialPossessions / totalPP;
      const secondShare = second.partialPossessions / totalPP;
      topDefendersByGame.set(gid, [
        { defenderId: top.defenderId, share: topShare },
        { defenderId: second.defenderId, share: secondShare },
      ]);
      allDefenderIds.add(second.defenderId);
    } else {
      // Winner-takes-all.
      topDefendersByGame.set(gid, [{ defenderId: top.defenderId, share: 1 }]);
    }
  }

  if (allDefenderIds.size === 0) {
    // No usable matchup data for any game. Coverage = 0; caller
    // falls back to raw baseline.
    return empty;
  }

  // 3. Batch-fetch DefenderShooterEffect rows for all the dominant
  //    defenders at once. `samples ≥ PAIR_MIN_SAMPLES` is a hard
  //    floor on the calibration confidence — pairs below it are
  //    considered noise and skipped.
  const effects = await prisma.defenderShooterEffect.findMany({
    where: {
      shooterId: playerId,
      defenderId: { in: [...allDefenderIds] },
      samples: { gte: PAIR_MIN_SAMPLES },
    },
    select: {
      defenderId: true,
      shrunkPtsDelta: true,
      defender: { select: { firstName: true, lastName: true } },
    },
  });
  const deltaByDefender = new Map<
    string,
    { delta: number; name: string }
  >();
  for (const e of effects) {
    deltaByDefender.set(e.defenderId, {
      delta: e.shrunkPtsDelta,
      name: `${e.defender.firstName} ${e.defender.lastName}`,
    });
  }

  // 4. For each game, compute the neutralized points value:
  //      personalPoss   = (game_minutes / 48) × LEAGUE_PACE × 0.9
  //      blendedDelta   = Σ (defender_delta × defender_share)
  //                       across the top 1-2 defenders for that game
  //      deltaPg        = clamp(blendedDelta × personalPoss / 100,
  //                              ±PER_GAME_CAP)
  //      neutralized    = actual_points − deltaPg
  //
  //    Why subtract: shrunkPtsDelta is the per-100 swing the defender
  //    produced (negative = suppressed). To "remove" that suppression
  //    from the observed points, we subtract the per-game equivalent.
  //    Result: what the player would have scored vs an average defender
  //    that night.
  //
  //    The PP-share blend is the May 2026 fix for cross-matching
  //    teams (e.g. MIN cross-matches McDaniels onto Murray for short
  //    stints with DiVincenzo splitting the rest). Winner-take-all
  //    by single-largest-PP misses those nuanced assignments — the
  //    blend correctly weights both defenders' calibrated deltas.
  const neutralizedByGame = new Map<string, number>();
  const adjustmentByGame = new Map<string, number>();
  const dominantNameByGame = new Map<string, string>();
  for (const g of games) {
    const tops = topDefendersByGame.get(g.gameId);
    if (!tops || tops.length === 0) continue;
    // Compute share-weighted blended delta. Defenders without a
    // calibrated effect are treated as "average" (delta=0) for that
    // share — this prevents a single thin-data defender from getting
    // 100% credit when their pair-effect isn't yet learned.
    let blendedDelta = 0;
    let totalCoveredShare = 0;
    let blendedName: string | null = null;
    let topNameShare = 0;
    for (const t of tops) {
      const eff = deltaByDefender.get(t.defenderId);
      if (!eff) continue;
      // Dust-delta filter: defenders whose pair-effect on this
      // shooter is below 0.4 per-100 contribute nothing — neither
      // signal nor noise.
      if (Math.abs(eff.delta) < 0.4) continue;
      blendedDelta += eff.delta * t.share;
      totalCoveredShare += t.share;
      if (t.share > topNameShare) {
        topNameShare = t.share;
        blendedName = eff.name;
      }
    }
    if (totalCoveredShare === 0 || !blendedName) continue;
    // Renormalize the blended delta by total covered share — if only
    // 1 of 2 top defenders had a calibrated effect, divide by that
    // share so we don't dilute the signal we DO have.
    blendedDelta = blendedDelta / totalCoveredShare;
    const personalPoss = (g.minutes / 48) * LEAGUE_PACE * 0.9;
    const deltaPgRaw = (blendedDelta * personalPoss) / 100;
    const deltaPg = Math.max(
      -PER_GAME_CAP,
      Math.min(PER_GAME_CAP, deltaPgRaw),
    );
    const neutralized = g.points - deltaPg;
    neutralizedByGame.set(g.gameId, neutralized);
    adjustmentByGame.set(g.gameId, -deltaPg);
    dominantNameByGame.set(g.gameId, blendedName);
  }
  const coverage = neutralizedByGame.size / games.length;

  return {
    neutralizedByGame,
    coverage,
    dominantDefenderByGame: dominantNameByGame,
    adjustmentByGame,
  };
}

// Blend the neutralized series with the raw series, weighted by
// coverage. When coverage is high (e.g. 6 of 7 games covered) we
// trust neutralization at MAX_COVERAGE_WEIGHT (0.7). When coverage
// is low (1 of 7), we mostly use raw. Never 100% trust because the
// pair calibration itself has uncertainty.
export function blendCoverage(
  neutralizedValue: number,
  rawValue: number,
  coverage: number,
): number {
  const w = Math.min(coverage, MAX_COVERAGE_WEIGHT);
  return w * neutralizedValue + (1 - w) * rawValue;
}
