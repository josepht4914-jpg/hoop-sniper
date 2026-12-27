// Per-pair effect when an OPPOSING-TEAM player is on the floor.
// Mirror of TeammateOutEffect (same-team) but for opponent-side
// matchups: captures "Rudy averages 8 RPG when Wemby plays vs his
// 11 RPG baseline" type signals that team-level "opp allowed RPG to
// centers" aggregates dilute.
//
// Pipeline:
//   1. For each game in the lookback window, pull all PlayerGameLog
//      rows. Both teams' rosters are loaded in one query.
//   2. For every (beneficiary on team A, opponent on team B) pair
//      where BOTH had ≥ MIN_MINUTES, accumulate the beneficiary's
//      stat into a "with this opponent on floor" bucket.
//   3. Separately, for each beneficiary, find games where opponent
//      did NOT play (different game, opp was DNP/not-rostered) and
//      accumulate as the "baseline" bucket.
//   4. Bayesian-shrunk delta = (withMean - baseline) × n/(n+K).
//   5. Write to opponent_presence_effects table.
//
// Idempotent: deletes the table and rebuilds from scratch each run.
// Compute cost ~5-10 min over a full season (similar to teammate
// effects since we're scanning the same per-game logs).
//
// Application is exposure-gated at projection time — see the factor
// in matchupAnalyzer.

import type { PrismaClient } from "@prisma/client";
import { ridgeFit } from "./ridgeRegression";
import { effectHistory, eligibleEffectGame, playedForSide } from "./effectHistory";

// 365 days = full current + prior season. Same window as teammate
// effects. Older data risks roster changes diluting the signal.
const LOOKBACK_DAYS = 365;

// Both players must have played ≥ this many minutes for the pair-
// game to count. Avoids garbage-time cameos polluting the bucket.
const MIN_MINUTES = 15;

// Minimum games where opponent played before we trust ANY effect.
// Below this the shrunk delta drifts toward 0 via Bayesian formula.
//
// Bumped from 3 → 6 (May 2026): a 3-game pair sample is too thin
// — with the prior K=12 shrinkage a 3-game pair retained 20% of raw
// delta, which let pairs like Maxey-on-Hart fire as "Suppressed by
// Maxey" (-0.8 PPG) on what is essentially noise from a single
// playoff series. Maxey isn't a defender; the WOWY is just
// statistical co-occurrence. With ≥6 games AND tighter K=25
// shrinkage, only sustained patterns survive (Towns-Brunson level
// cross-team rivalries with multiple seasons of pair history).
const MIN_WITH_GAMES = 6;

// Bayesian shrinkage constant. K=25 (was K=12 prior to May 2026):
// a pair now needs ~25 games to reach 50% of raw delta. The tighter
// prior is the right move because (a) opp-presence is a noisier
// signal than teammate-out (lots of confounders: scheme, lineups,
// injuries to OTHER players in the same game), and (b) the prior K
// was tuned before we noticed it allowed false-defender factors
// to fire. With K=25, a 6-game pair retains 6/(6+25) = 19% of raw
// delta; a 12-game pair retains 32%; a 25-game pair retains 50%.
// Genuine sustained patterns (~2 seasons of head-to-head) still
// surface meaningfully; small-sample noise is mostly silenced.
const SHRINK_K = 25;

// Per-stat caps on the absolute shrunk delta — extreme deltas off
// small samples are almost always noise.
const MAX_DELTAS: Record<string, number> = {
  points: 5,
  rebounds: 3,
  assists: 3,
  threes: 1.5,
};

const STATS = ["points", "rebounds", "assists", "threes"] as const;
type StatKind = (typeof STATS)[number];

function statValue(
  log: { points: number; rebounds: number; assists: number; threesMade: number },
  stat: StatKind,
): number {
  switch (stat) {
    case "points":
      return log.points;
    case "rebounds":
      return log.rebounds;
    case "assists":
      return log.assists;
    case "threes":
      return log.threesMade;
  }
}

export interface RecomputeOpePResult {
  gamesScanned: number;
  pairsWritten: number;
  pairsSkipped: number;
  errors: string[];
}

export async function recomputeOpponentPresenceEffects(
  prisma: PrismaClient,
  asOf: Date = new Date(),
): Promise<RecomputeOpePResult> {
  const result: RecomputeOpePResult = {
    gamesScanned: 0,
    pairsWritten: 0,
    pairsSkipped: 0,
    errors: [],
  };
  const asOfMs = asOf.getTime();
  const cutoff = new Date(asOfMs - LOOKBACK_DAYS * 86_400_000);

  // Pull EVERY player-game log in the window with team info attached.
  // We can't loop per-team like TeammateOutEffect because the pair
  // spans teams — better to load all logs once and group in memory.
  const logs = await prisma.playerGameLog.findMany({
    where: {
      game: effectHistory(asOf, cutoff),
      minutes: { gte: MIN_MINUTES },
    },
    select: {
      playerId: true,
      gameId: true,
      minutes: true,
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
      player: { select: { teamId: true } },
      game: { select: {
        date: true, homeScore: true, awayScore: true, homeTeamId: true, awayTeamId: true,
      } },
    },
  });
  if (logs.length === 0) {
    return result;
  }

  // ═══════════════════════════════════════════════════════════════════
  // RIDGE-REGRESSION REWRITE (May 2026 v2) — same fix pattern as
  // teammateOutEffects.ts. The per-pair WOWY math (mean-with-opp minus
  // mean-without-opp) had a critical confounder bug: when 5 SAS
  // starters all played in the same 3 Edwards-vs-SAS games, each
  // pair (Edwards-Wemby, Edwards-Vassell, Edwards-Sochan, etc.) got
  // attributed the SAME 3-game variance individually. The applied
  // factor at projection time worked around this by taking only the
  // top-1 effect, but the storage table was still polluted.
  //
  // Now: for each (beneficiary, stat) fit ONE regression with binary
  // "opponent-on-floor" features. Coefficients give the partial effect
  // of each opponent's presence, controlling for which other opponents
  // were also on the floor.
  // ═══════════════════════════════════════════════════════════════════
  const RECENCY_HALF_LIFE_DAYS = 120;
  const RECENCY_LN2 = Math.log(2);
  const nowMs = asOfMs;

  // Group logs by gameId.
  const logsByGame = new Map<string, typeof logs>();
  const weightByGame = new Map<string, number>();
  for (const l of logs) {
    if (!eligibleEffectGame(l.game, asOf, cutoff) || !playedForSide(l.game, l.player.teamId)) continue;
    const arr = logsByGame.get(l.gameId) ?? [];
    arr.push(l);
    logsByGame.set(l.gameId, arr);
    if (!weightByGame.has(l.gameId)) {
      const days = (nowMs - l.game.date.getTime()) / 86_400_000;
      weightByGame.set(l.gameId, Math.exp((-days * RECENCY_LN2) / RECENCY_HALF_LIFE_DAYS));
    }
  }
  result.gamesScanned = logsByGame.size;

  // Build per-game records, similar to teammateOutEffects.
  type GameRecord = {
    gameId: string;
    weight: number;
    teamA: string;
    teamB: string;
    aLogs: Map<string, { points: number; rebounds: number; assists: number; threesMade: number }>;
    bLogs: Map<string, { points: number; rebounds: number; assists: number; threesMade: number }>;
  };
  const gameRecords: GameRecord[] = [];
  for (const [gameId, gameLogs] of logsByGame) {
    const byTeam = new Map<string, typeof gameLogs>();
    for (const l of gameLogs) {
      if (!l.player.teamId) continue;
      const arr = byTeam.get(l.player.teamId) ?? [];
      arr.push(l);
      byTeam.set(l.player.teamId, arr);
    }
    const teamIds = [...byTeam.keys()];
    if (teamIds.length !== 2) continue;
    const [tA, tB] = teamIds;
    const toMap = (arr: typeof gameLogs) => {
      const m = new Map<string, { points: number; rebounds: number; assists: number; threesMade: number }>();
      for (const l of arr) m.set(l.playerId, { points: l.points, rebounds: l.rebounds, assists: l.assists, threesMade: l.threesMade });
      return m;
    };
    gameRecords.push({
      gameId,
      weight: weightByGame.get(gameId) ?? 1,
      teamA: tA,
      teamB: tB,
      aLogs: toMap(byTeam.get(tA)!),
      bLogs: toMap(byTeam.get(tB)!),
    });
  }

  // For each beneficiary, fit a per-stat regression with the OPPOSING
  // team's players-who-played as binary features. We do this in two
  // passes: first build a per-beneficiary feature set (which opposing
  // players ever appeared on the floor while beneficiary played), then
  // fit per stat.
  const benefData = new Map<string, {
    // For each game beneficiary played, which opposing players were on
    // the floor + the beneficiary's stats.
    rows: Array<{ weight: number; oppOnFloor: Set<string>; stats: { points: number; rebounds: number; assists: number; threesMade: number } }>;
    oppCount: Map<string, number>; // opp player id → games-with-opp
  }>();

  for (const g of gameRecords) {
    // Process each side: when player from team A plays vs team B, A's
    // beneficiaries see B's players as opponents and vice versa.
    for (const [benefSide, oppSide] of [
      [g.aLogs, g.bLogs],
      [g.bLogs, g.aLogs],
    ] as const) {
      const oppIds = [...oppSide.keys()];
      for (const [benefId, stats] of benefSide) {
        let bd = benefData.get(benefId);
        if (!bd) {
          bd = { rows: [], oppCount: new Map() };
          benefData.set(benefId, bd);
        }
        bd.rows.push({
          weight: g.weight,
          oppOnFloor: new Set(oppIds),
          stats,
        });
        for (const oid of oppIds) bd.oppCount.set(oid, (bd.oppCount.get(oid) ?? 0) + 1);
      }
    }
  }

  const rowsToWrite: Array<{
    beneficiaryId: string;
    opponentId: string;
    stat: string;
    samples: number;
    withMean: number;
    baseline: number;
    shrunkDelta: number;
    computedAt: Date;
  }> = [];

  const MIN_GAMES_FOR_FIT = 25;

  for (const [benefId, bd] of benefData) {
    if (bd.rows.length < MIN_GAMES_FOR_FIT) continue;
    // Stable feature index — every opposing player they ever shared a
    // game with. Filter to those with ≥MIN_WITH_GAMES shared games
    // so the design matrix isn't mostly-empty columns.
    const featureIds = [...bd.oppCount.entries()]
      .filter(([, n]) => n >= MIN_WITH_GAMES)
      .map(([id]) => id);
    if (featureIds.length === 0) continue;
    const featureIndex = new Map<string, number>();
    featureIds.forEach((id, i) => featureIndex.set(id, i));
    const P = featureIds.length;

    // Build weighted X, y (sqrt-weight trick — see teammateOutEffects).
    // CRITICAL: when fitting with an intercept, the intercept column
    // ALSO has to be sqrt-weighted. We pre-augment column 0 with sw
    // here and pass includeIntercept=false to ridgeFit so it doesn't
    // add an unweighted `1` column. Without this, fit.intercept
    // (used as `baseline`) drifts toward an un-weighted mean while
    // every other column is recency-anchored, biasing every
    // coefficient via `withMean = baseline + rawCoef`.
    const xWeighted: number[][] = [];
    const yByStat: Record<string, number[]> = { points: [], rebounds: [], assists: [], threes: [] };
    const sqrtW: number[] = [];
    for (const r of bd.rows) {
      const sw = Math.sqrt(r.weight);
      sqrtW.push(sw);
      // Row layout: [sqrt(w), x1*sqrt(w), x2*sqrt(w), ...]
      const row = new Array(P + 1).fill(0);
      row[0] = sw;
      for (const oid of r.oppOnFloor) {
        const idx = featureIndex.get(oid);
        if (idx !== undefined) row[idx + 1] = sw;
      }
      xWeighted.push(row);
      yByStat.points.push(r.stats.points * sw);
      yByStat.rebounds.push(r.stats.rebounds * sw);
      yByStat.assists.push(r.stats.assists * sw);
      yByStat.threes.push(r.stats.threesMade * sw);
    }

    for (const stat of STATS) {
      const lambda = stat === "threes" ? 0.4 : stat === "points" ? 2.0 : 1.0;
      // includeIntercept=false — we manually pre-augmented X with a
      // properly recency-weighted intercept column. manualIntercept=true
      // ALSO skips ridge regularization on col 0 (otherwise the
      // intercept gets penalized toward zero, biasing `baseline` and
      // every emitted delta). fit.coefs[0] is the intercept;
      // fit.coefs[1..P] are the per-opponent coefs.
      const fit = ridgeFit(xWeighted, yByStat[stat], lambda, false, true);
      if (!fit) continue;
      const baseline = fit.coefs[0];
      const minBaseline = stat === "points" ? 2 : 1;
      if (baseline < minBaseline) continue;
      for (let j = 0; j < P; j++) {
        const oppId = featureIds[j];
        const sampleCount = bd.oppCount.get(oppId) ?? 0;
        if (sampleCount < MIN_WITH_GAMES) continue;
        const rawCoef = fit.coefs[j + 1];
        const shrink = sampleCount / (sampleCount + SHRINK_K);
        let shrunkDelta = rawCoef * shrink;
        const cap = MAX_DELTAS[stat] ?? 5;
        if (Math.abs(shrunkDelta) > cap * 2.5) continue;
        shrunkDelta = Math.max(-cap, Math.min(cap, shrunkDelta));
        const minMagnitude = stat === "threes" ? 0.05 : 0.15;
        if (Math.abs(shrunkDelta) < minMagnitude) continue;
        const withMean = baseline + rawCoef;
        rowsToWrite.push({
          beneficiaryId: benefId,
          opponentId: oppId,
          stat,
          samples: sampleCount,
          withMean,
          baseline,
          shrunkDelta,
          computedAt: asOf,
        });
      } // end for j
    } // end for stat
  } // end for benefData

  // Prisma batches these lazy writes in one transaction. An empty
  // source or failed insert must leave the last valid generation intact.
  if (rowsToWrite.length) {
    const batches = [];
    for (let i = 0; i < rowsToWrite.length; i += 1000) {
      batches.push(prisma.opponentPresenceEffect.createMany({ data: rowsToWrite.slice(i, i + 1000) }));
    }
    await prisma.$transaction([prisma.opponentPresenceEffect.deleteMany({}), ...batches],
      { isolationLevel: "Serializable" });
    result.pairsWritten = rowsToWrite.length;
  }
  return result;
}

// Load opponent-presence effects relevant to a single beneficiary
// for tonight's projection. Returns a Map indexed by opponent player
// ID, each with a per-stat sub-map.
export async function loadOpponentPresenceEffects(
  prisma: PrismaClient,
  beneficiaryId: string,
  asOf?: Date,
): Promise<Map<string, Map<string, { delta: number; samples: number }>>> {
  const rows = await prisma.opponentPresenceEffect.findMany({
    where: {
      beneficiaryId,
      samples: { gte: MIN_WITH_GAMES },
      // This derived table can outlive its producer. Expire an unrefreshed
      // estimate after the weekly analytics window instead of reusing
      // old matchups indefinitely.
      ...(asOf ? { computedAt: { lte: asOf, gte: new Date(+asOf - 7 * 86_400_000) } } : {}),
    },
    select: { opponentId: true, stat: true, shrunkDelta: true, samples: true },
  });
  const out = new Map<string, Map<string, { delta: number; samples: number }>>();
  for (const r of rows) {
    let perStat = out.get(r.opponentId);
    if (!perStat) {
      perStat = new Map();
      out.set(r.opponentId, perStat);
    }
    perStat.set(r.stat, { delta: r.shrunkDelta, samples: r.samples });
  }
  return out;
}

// Single-flight recompute trigger. Mirrors triggerTeammateEffectsRecompute.
let recomputeInFlight: Promise<void> | null = null;
export async function triggerOpponentPresenceEffectsRecompute(
  prisma: PrismaClient,
  asOf?: Date,
): Promise<void> {
  if (recomputeInFlight) return recomputeInFlight;
  recomputeInFlight = (async () => {
    try {
      const r = await recomputeOpponentPresenceEffects(prisma, asOf ?? new Date());
      // eslint-disable-next-line no-console
      console.log(
        `[opponentPresenceEffects] recomputed: ${r.pairsWritten} pairs · ${r.pairsSkipped} skipped · ${r.gamesScanned} games scanned`,
      );
    } finally {
      recomputeInFlight = null;
    }
  })();
  return recomputeInFlight;
}
