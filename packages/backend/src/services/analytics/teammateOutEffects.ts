// Per-pair "without-this-teammate" calibration. Implements the
// correlation-betting signal: "when player A sits, what does player B
// historically do on each stat?" Computed from PlayerGameLog by
// pairing every (beneficiary, out-teammate) on the same team across
// the team's history.
//
// Math approach (May 2026 v2 — switched from per-pair WOWY to ridge
// regression):
//   The original per-pair WOWY (mean-without-X minus mean-with-X)
//   silently double-counted when multiple teammates were out
//   together. Concrete bug: Harden had +3.5 to +4 shrunkDelta on
//   EVERY Cavs teammate including a 5-MPG backup like Craig Porter
//   Jr., because his "out" games heavily overlapped with starters'
//   "out" games and the per-pair math attributed the entire usage
//   redistribution to each absent player individually.
//
//   The ridge fix: for each (beneficiary, stat), fit ONE regression
//     y_g = β₀ + Σ_t β_t × 1{teammate t is OUT in game g} + ε
//   where the features are binary OUT-indicators per rotation
//   teammate. The coefficient β_t gives the partial effect of
//   teammate t's absence CONTROLLING for the others. A backup
//   whose "out" is highly correlated with a starter's "out" gets
//   their coefficient pulled toward zero by the ridge penalty
//   (because the starter's coef "absorbs" the joint variance).
//
//   We store the same per-pair table schema for downstream
//   compatibility, but `shrunkDelta` now holds the regression
//   coefficient instead of the naive WOWY delta.
//
// Idempotent and rebuilds-from-scratch: each invocation deletes the
// table and writes the current snapshot, so we don't have to track
// "what's stale." Reruns on a scheduler.

import type { PrismaClient } from "@prisma/client";
import { ridgeFit } from "./ridgeRegression";

// How many recent days of game logs to include. Longer = more
// samples per pair, but rosters change so very old data can mislead.
// 365 days = full prior season + current.
const LOOKBACK_DAYS = 365;

// Minimum games where the teammate was out before we trust ANY effect
// for that pair. Below this we still write the row (for transparency)
// but the shrunk delta drifts toward 0.
const MIN_OUT_GAMES = 3;

// Bayesian shrinkage constant. With K=15, a pair needs ~15 "without"
// games before the shrunk delta is at ~50% of the raw observed delta.
// Aligned with our other calibration shrinkage parameters (per-factor
// pick calibration uses K=30 because that's per-stat per-LABEL — much
// larger sample base; per-pair samples are thinner so we shrink less).
const SHRINK_K = 15;

// Cap on the absolute shrunk delta — extreme deltas off small samples
// are almost always noise. Different per stat because the units differ.
const MAX_DELTAS: Record<string, number> = {
  points: 5,
  rebounds: 2.5,
  assists: 2.5,
  threes: 1.5,
};

// Stats we calibrate. Mirrors the player-prop stats we project.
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

export interface RecomputeResult {
  teamsProcessed: number;
  pairsWritten: number;
  pairsSkipped: number; // skipped because both buckets had no samples
  errors: string[];
}

export async function recomputeTeammateOutEffects(
  prisma: PrismaClient,
  asOf: Date = new Date(),
): Promise<RecomputeResult> {
  const result: RecomputeResult = {
    teamsProcessed: 0,
    pairsWritten: 0,
    pairsSkipped: 0,
    errors: [],
  };
  const asOfMs = asOf.getTime();
  const cutoff = new Date(asOfMs - LOOKBACK_DAYS * 86400000);
  const teams = await prisma.team.findMany({ select: { id: true } });

  // We rebuild the entire table from scratch each run. Simpler than
  // diff-and-update; the table is small (~14k rows max league-wide)
  // so a wholesale replace is cheap.
  await prisma.teammateOutEffect.deleteMany({});

  for (const team of teams) {
    try {
      // All player logs for this team in the lookback window. The
      // `homeScore: { not: null }` filter is defense-in-depth: even
      // though our ingest only writes PlayerGameLog rows for finished
      // games, an explicit query-level filter prevents accidental
      // contamination if a future ingest path ever writes mid-game
      // partial state.
      const logs = await prisma.playerGameLog.findMany({
        where: {
          player: { teamId: team.id },
          game: { date: { gte: cutoff }, homeScore: { not: null } },
        },
        select: {
          playerId: true,
          gameId: true,
          minutes: true,
          points: true,
          rebounds: true,
          assists: true,
          threesMade: true,
        },
      });
      if (logs.length === 0) continue;

      // Pull each game's date so we can build per-player active
      // windows and decide who was on the active roster on each date.
      // PlayerGameLog often omits DNPs entirely (player didn't play =
      // no log row at all), so we can't use "log row with minutes=0"
      // alone. Instead we infer active-roster from log activity: a
      // player is "active for game G" if they have at least one logged
      // appearance within ±20 days of G. That window catches players
      // returning from short injuries while excluding traded-away or
      // not-yet-arrived players.
      const ACTIVE_WINDOW_DAYS = 20;
      const gameDates = await prisma.game.findMany({
        where: { id: { in: [...new Set(logs.map((l) => l.gameId))] } },
        select: { id: true, date: true },
      });
      const dateById = new Map(gameDates.map((g) => [g.id, g.date]));

      // For each player, compute their list of game dates they have
      // logs for (= recent activity stamps) AND average minutes when
      // they played. We only treat a teammate's absence as meaningful
      // if they're a rotation player — averaging ≥12 MPG when active.
      // A deep-bench guy (5 MPG when healthy) being "out" doesn't
      // shift anyone else's stats; including them just adds noise to
      // the calibration table.
      const ROTATION_MIN_MPG = 12;
      const playerLogDates = new Map<string, Date[]>();
      const playerMinutesData = new Map<string, { sum: number; n: number }>();
      for (const l of logs) {
        const d = dateById.get(l.gameId);
        if (!d) continue;
        const arr = playerLogDates.get(l.playerId) ?? [];
        arr.push(d);
        playerLogDates.set(l.playerId, arr);
        if ((l.minutes ?? 0) > 0) {
          const m = playerMinutesData.get(l.playerId) ?? { sum: 0, n: 0 };
          m.sum += l.minutes ?? 0;
          m.n += 1;
          playerMinutesData.set(l.playerId, m);
        }
      }
      for (const arr of playerLogDates.values()) arr.sort((a, b) => a.getTime() - b.getTime());
      // Set of player IDs that average ≥ROTATION_MIN_MPG when they
      // play. Only members of this set will be considered as
      // potential "out teammates" — a deep-bench scrub being absent
      // doesn't change anyone's stat profile in a calibratable way.
      const rotationPlayerIds = new Set<string>();
      for (const [pid, m] of playerMinutesData) {
        if (m.n >= 5 && m.sum / m.n >= ROTATION_MIN_MPG) rotationPlayerIds.add(pid);
      }

      const isActiveOnDate = (playerId: string, date: Date): boolean => {
        const dates = playerLogDates.get(playerId);
        if (!dates || dates.length === 0) return false;
        const t = date.getTime();
        const window = ACTIVE_WINDOW_DAYS * 86400000;
        // Binary-search-friendly linear pass — typical len ~70-100.
        for (const d of dates) {
          const dt = d.getTime();
          if (Math.abs(dt - t) <= window) return true;
          if (dt > t + window) break; // sorted, can't catch up
        }
        return false;
      };

      // Index by gameId for the per-game out/playing partition.
      const logsByGame = new Map<string, typeof logs>();
      for (const l of logs) {
        const arr = logsByGame.get(l.gameId) ?? [];
        arr.push(l);
        logsByGame.set(l.gameId, arr);
      }

      // ═══════════════════════════════════════════════════════════════
      // RIDGE-REGRESSION REWRITE (May 2026 v2)
      //
      // Replaces the per-pair WOWY math with a proper multi-feature
      // regression that controls for confounders. For each (beneficiary,
      // stat), fit:
      //
      //   y_g = β₀ + Σ_t β_t × 1{teammate t is OUT in game g} + ε
      //
      // The coefficient β_t gives the partial effect of teammate t's
      // absence CONTROLLING for the others. A backup whose "out" is
      // highly correlated with a starter's "out" gets their coefficient
      // pulled toward zero by the ridge penalty (because the starter's
      // coef "absorbs" the joint variance).
      //
      // Ridge regularization (λ adaptive to N) handles:
      //   - Near-singular X'X when teammates always sit together
      //   - Sparse columns (teammate rarely out)
      //   - Correlated predictors (the bug source)
      //
      // Recency weighting flows through via per-row weights — each game
      // multiplied by exp(-daysAgo·ln2/RECENCY_HALF_LIFE_DAYS).
      // ═══════════════════════════════════════════════════════════════
      const RECENCY_HALF_LIFE_DAYS = 120;
      const RECENCY_LN2 = Math.log(2);
      const nowMs = asOfMs;

      // Build per-game records: which rotation teammates were OUT, and
      // who-played-what stats. We'll iterate beneficiaries afterward.
      type GameRecord = {
        gameId: string;
        gameDate: Date;
        weight: number;
        outIds: Set<string>;
        playedStats: Map<string, { points: number; rebounds: number; assists: number; threesMade: number; minutes: number }>;
      };
      const gameRecords: GameRecord[] = [];
      for (const [gameId, gameLogs] of logsByGame) {
        const gameDate = dateById.get(gameId);
        if (!gameDate) continue;
        const daysAgo = (nowMs - gameDate.getTime()) / 86_400_000;
        const weight = Math.exp((-daysAgo * RECENCY_LN2) / RECENCY_HALF_LIFE_DAYS);
        const playedIds = new Set<string>();
        const playedStats = new Map<string, { points: number; rebounds: number; assists: number; threesMade: number; minutes: number }>();
        for (const l of gameLogs) {
          if ((l.minutes ?? 0) > 0) {
            playedIds.add(l.playerId);
            playedStats.set(l.playerId, {
              points: l.points,
              rebounds: l.rebounds,
              assists: l.assists,
              threesMade: l.threesMade,
              minutes: l.minutes ?? 0,
            });
          }
        }
        const outIds = new Set<string>();
        for (const [pid] of playerLogDates) {
          if (playedIds.has(pid)) continue;
          if (!rotationPlayerIds.has(pid)) continue;
          if (isActiveOnDate(pid, gameDate)) outIds.add(pid);
        }
        gameRecords.push({ gameId, gameDate, weight, outIds, playedStats });
      }

      // Stable feature index — every rotation player gets a column.
      const featureIds = [...rotationPlayerIds];
      const featureIndex = new Map<string, number>();
      featureIds.forEach((id, i) => featureIndex.set(id, i));
      const P = featureIds.length;
      if (P === 0) {
        result.teamsProcessed++;
        continue;
      }

      // Track per-(beneficiary, teammate) raw out-game count so we can
      // emit the existing TeammateOutEffect.samples field with the same
      // semantic (how many games beneficiary played without teammate).
      // This drives downstream MIN_SAMPLES gates and is also surfaced
      // in factor-detail strings.
      const outGameCount = new Map<string, number>(); // `${benef}::${out}` → n

      // For each beneficiary on this team, fit one regression per stat.
      const rowsToWrite: Array<{
        beneficiaryId: string;
        outTeammateId: string;
        stat: string;
        samples: number;
        withoutMean: number;
        baseline: number;
        shrunkDelta: number;
        computedAt: Date;
      }> = [];

      const MIN_GAMES_FOR_FIT = 25;       // need ≥25 beneficiary games before regression is worthwhile
      const MIN_OUT_FOR_EMIT = 4;          // ≥4 games where teammate was out before we emit a row

      for (const benefId of rotationPlayerIds) {
        // Collect rows for this beneficiary: games they played + features.
        const yByStat: Record<string, number[]> = { points: [], rebounds: [], assists: [], threes: [] };
        const xRows: number[][] = [];
        const wRows: number[] = [];
        for (const g of gameRecords) {
          const stat = g.playedStats.get(benefId);
          if (!stat) continue; // beneficiary didn't play this game
          yByStat.points.push(stat.points);
          yByStat.rebounds.push(stat.rebounds);
          yByStat.assists.push(stat.assists);
          yByStat.threes.push(stat.threesMade);
          const feat = new Array(P).fill(0);
          for (const oid of g.outIds) {
            if (oid === benefId) continue;
            const idx = featureIndex.get(oid);
            if (idx !== undefined) feat[idx] = 1;
          }
          xRows.push(feat);
          wRows.push(g.weight);
          // Track out-counts for sample reporting.
          for (const oid of g.outIds) {
            if (oid === benefId) continue;
            const k = `${benefId}::${oid}`;
            outGameCount.set(k, (outGameCount.get(k) ?? 0) + 1);
          }
        }
        if (xRows.length < MIN_GAMES_FOR_FIT) continue;

        // Apply per-row recency weight by sqrt-scaling features and y
        // (weighted least squares trick: multiply both sides by sqrt(w)
        // and the OLS / ridge solution recovers the WLS estimate).
        // CRITICAL: when fitting with an intercept, the intercept
        // column ALSO has to be sqrt-weighted — otherwise the fitted
        // intercept (used as `baseline`) drifts toward an un-weighted
        // mean while every other column is recency-anchored, biasing
        // every coefficient via `withoutMean = baseline + rawCoef`.
        // We prepend the weighted intercept here and pass
        // includeIntercept=false to ridgeFit so it doesn't add another
        // unweighted `1` column.
        const xWeighted: number[][] = [];
        for (let i = 0; i < xRows.length; i++) {
          const sw = Math.sqrt(wRows[i]);
          const xi = xRows[i];
          // Row layout: [sqrt(w), x1*sqrt(w), x2*sqrt(w), ...]
          const row = new Array(P + 1);
          row[0] = sw;
          for (let j = 0; j < P; j++) row[j + 1] = xi[j] * sw;
          xWeighted.push(row);
        }

        for (const stat of STATS) {
          const yRaw = yByStat[stat];
          // sqrt-weight y to match X transform.
          const y = yRaw.map((v, i) => v * Math.sqrt(wRows[i]));
          // Adaptive ridge λ: roughly proportional to N / (P × signal²).
          // For PPG-scale stats, λ=2 keeps small samples honest; for
          // threes (where signal is < 1), λ=0.4 prevents over-shrinkage.
          const lambda = stat === "threes" ? 0.4 : stat === "points" ? 2.0 : 1.0;
          // includeIntercept=false because we manually pre-augmented X
          // with a properly recency-weighted intercept column above.
          // manualIntercept=true tells ridgeFit to ALSO skip ridge
          // regularization on column 0 — penalizing the intercept
          // would bias `baseline` (and every emitted delta) toward
          // zero. fit.coefs[0] is the intercept; fit.coefs[1..P] are
          // the per-teammate coefficients.
          const fit = ridgeFit(xWeighted, y, lambda, false, true);
          if (!fit) continue;
          // Extract per-teammate coefficient. The intercept is the
          // beneficiary's expected stat in games where NO rotation
          // teammate is out (the "everyone healthy" baseline). With
          // includeIntercept=false, fit.coefs[0] is the intercept and
          // fit.coefs[1..P] are the per-teammate coefficients (since
          // we manually pre-augmented xWeighted with a sqrt(w) column
          // at index 0).
          const baseline = fit.coefs[0];
          const minBaseline = stat === "points" ? 2 : 1;
          if (baseline < minBaseline) continue;
          for (let j = 0; j < P; j++) {
            const outId = featureIds[j];
            if (outId === benefId) continue;
            const sampleCount = outGameCount.get(`${benefId}::${outId}`) ?? 0;
            if (sampleCount < MIN_OUT_FOR_EMIT) continue;
            const rawCoef = fit.coefs[j + 1];
            // Bayesian shrinkage on top of ridge — the ridge penalty
            // already pulled coefs toward zero by sample size, but a
            // teammate with 4-5 out-games still has a noisy individual
            // estimate. SHRINK_K is the same constant the legacy code
            // used so emitted magnitudes are roughly comparable for
            // downstream consumers.
            const shrink = sampleCount / (sampleCount + SHRINK_K);
            let shrunkDelta = rawCoef * shrink;
            // Cap on absolute delta — protects against extreme ridge
            // outputs when X'X is near-singular for a feature.
            const cap = MAX_DELTAS[stat] ?? 5;
            if (Math.abs(shrunkDelta) > cap * 2.5) continue;
            shrunkDelta = Math.max(-cap, Math.min(cap, shrunkDelta));
            // Skip dust deltas (< 0.15 in the relevant unit).
            const minMagnitude = stat === "threes" ? 0.05 : 0.15;
            if (Math.abs(shrunkDelta) < minMagnitude) continue;
            // The legacy `withoutMean` field is "expected stat in games
            // where this teammate is out." Reconstructed from the fit:
            //   withoutMean ≈ intercept + coef_t (only this teammate
            //   marked out). This is exactly the partial-effect we want.
            const withoutMean = baseline + rawCoef;
            rowsToWrite.push({
              beneficiaryId: benefId,
              outTeammateId: outId,
              stat,
              samples: sampleCount,
              withoutMean,
              baseline,
              shrunkDelta,
              computedAt: asOf,
            });
          }
        }
      }
      result.pairsSkipped += Math.max(0, gameRecords.length * P - rowsToWrite.length);

      if (rowsToWrite.length > 0) {
        await prisma.teammateOutEffect.createMany({
          data: rowsToWrite,
          skipDuplicates: true,
        });
        result.pairsWritten += rowsToWrite.length;
      }
      result.teamsProcessed++;
    } catch (e) {
      result.errors.push(`team ${team.id}: ${(e as Error).message}`);
    }
  }
  return result;
}

// Read effects for a single beneficiary (player who's playing tonight).
// Returns a map of outTeammateId → stat → effect, so the projection
// code can quickly look up "for tonight's out injuries, do any of them
// have a calibrated effect on this player?"
export async function loadEffectsForBeneficiary(
  prisma: PrismaClient,
  beneficiaryId: string,
  asOf?: Date,
): Promise<Map<string, Map<string, { delta: number; samples: number }>>> {
  const out = new Map<string, Map<string, { delta: number; samples: number }>>();
  const rows = await prisma.teammateOutEffect.findMany({
    where: {
      beneficiaryId,
      ...(asOf ? { computedAt: { lte: asOf } } : {}),
    },
    select: {
      outTeammateId: true,
      stat: true,
      shrunkDelta: true,
      samples: true,
    },
  });
  for (const r of rows) {
    const inner =
      out.get(r.outTeammateId) ?? new Map<string, { delta: number; samples: number }>();
    inner.set(r.stat, { delta: r.shrunkDelta, samples: r.samples });
    out.set(r.outTeammateId, inner);
  }
  return out;
}
