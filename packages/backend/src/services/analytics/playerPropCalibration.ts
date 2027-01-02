// Per-player-prop calibration — turns past projection errors into the
// data we'd need to bias-correct future projections. Mirrors the
// game-level calibration.ts but at the (player, stat) granularity.
//
// Workflow per (game, player, stat):
//   1) analyzeMatchup() runs and emits a StatProjection. Right after,
//      recordPlayerPropPredictions() snapshots the prediction here as
//      a PlayerPropPrediction row, frozen at first write.
//   2) After the game finishes, reconcilePlayerPropPredictions() walks
//      every unreconciled row, matches it against the player's actual
//      box-score line from PlayerGameLog, and stamps actualValue /
//      hitOver / reconciledAt.
//   3) getPlayerPropAccuracySummary() reads reconciled rows and rolls
//      up hit rates by stat, factor, and archetype — surfaced to the
//      admin tab so the operator can see "points hit 54%, rebounds
//      hit 41%, the Heating-up factor delivers, the Tough-matchup
//      factor doesn't."
//
// Data-leakage guarantee: like calibration.ts, a row is written only
// the first time we see it (gameId+playerId+stat is unique). Corrections
// only replace the grade. Inputs remain frozen.

import { PLAYER_PROJECTION_VERSION } from "./projectionVersion";
import type { PrismaClient, Prisma } from "@prisma/client";

const DIAGNOSTIC_WINDOW_MS = 60 * 86_400_000;

export type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

export interface PlayerPropPredictionInput {
  playerId: string;
  stat: StatKind;
  predictedLow: number;
  predictedMid: number;
  predictedHigh: number;
  baseline: number;
  leaning: "over" | "under" | "neutral";
  bookLine: number | null;
  bookLineSource: string | null;
  // rawDelta excludes this factor's calibration scale. Legacy rows only
  // contain the applied delta and use that as the best available input.
  factors: Array<{ label: string; delta: number; rawDelta?: number }>;
  position: string | null;
  minutesPerGame: number;
  // Player archetype tag (one of 9 buckets from playerArchetype.ts).
  // Stamped at predict time so the reconciliation aggregator has a
  // direct lookup without re-classifying. Nullable because cold-start
  // / unknown-position rows can still record without an archetype.
  archetype?: string | null;
}

// Snapshot the predictions for one game's worth of player projections.
// Idempotent on (gameId, playerId, stat): re-running analyzeMatchup
// won't overwrite an already-saved prediction, which is exactly the
// guarantee we want — projections are locked at first emit so the
// reconciliation sample stays leak-free even if the projection math
// drifts on a later refresh.
export async function recordPlayerPropPredictions(
  prisma: Prisma.TransactionClient,
  gameId: string,
  predictions: PlayerPropPredictionInput[],
): Promise<{ created: number; skipped: number }> {
  if (predictions.length === 0) return { created: 0, skipped: 0 };
  // CRITICAL — LEAKAGE PREVENTION GUARD.
  // If matchup-analyze runs within 30 minutes of (or after) tipoff,
  // the resulting projections have outcome knowledge baked in via
  // live game data (current score / minutes / live shooting %).
  // Writing those projections as "predictions" pollutes the
  // calibration training set: the model learns "factor X is well-
  // calibrated" from rows where the projection was actually peeking
  // at the box score. Empirically (per V's audit + late-write source
  // probe) ~24% of saved rows came from this path, concentrated on
  // 7 games where the analyze cron fired late. Refuse to write any
  // new predictions for a game whose tipoff has passed (or is
  // imminent). The matchup view will still re-render projections at
  // request time — they just won't be persisted as training data.
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { date: true, homeScore: true, awayScore: true },
  });
  if (!game || game.homeScore != null || game.awayScore != null) {
    return { created: 0, skipped: predictions.length };
  }
  const LEAK_BUFFER_MS = 30 * 60 * 1000;
  const tipoffMinusBuffer = game.date.getTime() - LEAK_BUFFER_MS;
  if (Date.now() >= tipoffMinusBuffer) {
    // eslint-disable-next-line no-console
    console.log(
      `[recordPlayerPropPredictions] gameId=${gameId} tipped at ${game.date.toISOString()} — skipping ${predictions.length} writes (leakage guard)`,
    );
    return { created: 0, skipped: predictions.length };
  }
  // Read existing keys in one query so we can skip already-frozen rows
  // without per-row try/catch overhead. We can't cheaply check
  // reconciledAt vs predictedAt so we treat ANY existing row as locked
  // — same lock-in semantics as recordPrediction in calibration.ts.
  const existing = await prisma.playerPropPrediction.findMany({
    where: { gameId },
    select: { playerId: true, stat: true },
  });
  const existingKeys = new Set(existing.map((r) => `${r.playerId}::${r.stat}`));

  // Defensive OUT-player guard. matchupAnalyzer's `sittingHome` /
  // `sittingAway` filters at the projection-emission step are correct
  // BUT only see the injury data available when analyze ran. If a
  // player gets officially ruled OUT after analyze runs (common case:
  // analyze runs at 05:14 UTC for a 7pm tip, OUT report drops at
  // 19:12 UTC), that stale projection still flows here for the write.
  // We do one final FRESH check against the very latest InjuryReport
  // and skip writes for any player whose latest status is "out" with
  // a recent reportedAt timestamp (last 24h). This won't undo the
  // root cause (need to re-run analyze close to tipoff to also
  // suppress the dead projection from the UI), but it does prevent
  // dead-on-arrival prediction rows from cluttering the calibration
  // training set with synthetic miss data — even though dnp=true
  // already excludes them via `deriveFactorCorrections`, skipping
  // the write entirely is cleaner: no phantom rows in the UI either.
  const distinctPlayerIds = [...new Set(predictions.map((p) => p.playerId))];
  const asOf = new Date();
  const recentInjuryCutoff = new Date(+asOf - 24 * 3600 * 1000);
  const outNow = await prisma.injuryReport.findMany({
    where: {
      playerId: { in: distinctPlayerIds },
      status: "out",
      reportedAt: { gte: recentInjuryCutoff, lte: asOf },
    },
    select: { playerId: true, reportedAt: true },
    orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
  });
  // Build a set of definitively-OUT players: their LATEST report
  // must be `out` (not just any out report — they may have cleared
  // since). One pass: latestPerPlayer holds the freshest reportedAt
  // we saw for each player, all of which are "out" by the query.
  const latestOutPerPlayer = new Map<string, Date>();
  for (const r of outNow) {
    if (!latestOutPerPlayer.has(r.playerId)) {
      latestOutPerPlayer.set(r.playerId, r.reportedAt);
    }
  }
  // Cross-check: for each player with a recent OUT report, fetch
  // their absolute-latest report (any status) to make sure they
  // haven't been cleared back to active in the last 24h. This
  // avoids skipping a player who was OUT yesterday but cleared this
  // morning (rare but real for game-time decisions).
  if (latestOutPerPlayer.size > 0) {
    const freshestAny = await prisma.injuryReport.findMany({
      where: {
        playerId: { in: [...latestOutPerPlayer.keys()] },
        reportedAt: { gte: recentInjuryCutoff, lte: asOf },
      },
      select: { playerId: true, status: true, reportedAt: true },
      orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    });
    const freshestStatusPerPlayer = new Map<string, string>();
    for (const r of freshestAny) {
      if (!freshestStatusPerPlayer.has(r.playerId)) {
        freshestStatusPerPlayer.set(r.playerId, r.status);
      }
    }
    for (const [pid, ] of latestOutPerPlayer) {
      const freshest = freshestStatusPerPlayer.get(pid);
      if (freshest !== "out") latestOutPerPlayer.delete(pid);
    }
  }
  const definitelyOutIds = new Set(latestOutPerPlayer.keys());

  let created = 0;
  let skipped = 0;
  let skippedOut = 0;
  // Strip any remaining suppressed factor labels at write time —
  // belt-and-suspenders defense against legacy code paths or
  // cached templates that still emit them. The May 2026 audit
  // surfaced 72 rows persisted with "Heating up" on points (V4
  // audit suppressed it) and 236 with "Closeout opportunity"
  // (removed entirely). Filter them out before persisting.
  const SUPPRESSED_LABELS_FOR_POINTS = new Set([
    "Heating up",
    "Closeout opportunity",
    "Elimination game",
  ]);
  // Strip BOTH bare and "<sub-stat> · <label>" prefixed forms.
  // PRA props carry sub-stat factors prefixed with "Points · " /
  // "Rebounds · " / "Assists · " (matchupAnalyzer line 9449-9451).
  // Earlier audit (May 2026) only checked bare labels — so PRA
  // props slipped through with "Points · Closeout opportunity"
  // visible in 21 of the top-25 worst-residual rows. Strip the
  // prefix before checking the suppression set.
  const stripStatPrefix = (label: string): string => {
    const m = /^(Points|Rebounds|Assists|Threes)\s*·\s*(.+)$/.exec(label);
    return m ? m[2] : label;
  };
  // Universally-pruned legacy labels (May 2026 audit): factors that
  // were sign-flipped or PRUNE-verdict in the reconciled-row audit
  // and are no longer emitted by current code. Strip on write so
  // any legacy emission path or cached MatchupAnalysis JSON blob
  // can't reintroduce them.
  //
  // History:
  //   - "Closeout opportunity" / "Elimination game": removed
  //     entirely; calibration rawScale -1.15 / -2.13 (sign-flipped)
  //   - "Stronger at home" / "Weaker at home": no longer emitted;
  //     rawScale -2.34 / sign-flipped, n=81/87 PRUNE
  //   - "Stronger on the road": May 2026 #2 audit found n=60 in
  //     worst-residual tail, meanPred +0.39 vs actual -1.16 PPG —
  //     SIGN-FLIPPED. Mirror suppression of the home variant.
  //   - "Limited on heavy-minute nights": n=26, meanPred -0.27 vs
  //     actual +0.03 — sign-flipped on the small sample but
  //     enough impact to warrant write-time strip.
  const SUPPRESSED_LABELS_ALWAYS = new Set([
    "Closeout opportunity",
    "Elimination game",
    "Stronger at home",
    "Weaker at home",
    "Stronger on the road",
    "Limited on heavy-minute nights",
  ]);
  // Stat-conditional suppression — these factors are directionally
  // correct on SOME stats but sign-flipped on others. Audit data:
  //   "Production scales with minutes" (May 2026 #2 audit n=438):
  //     points  -0.76 actual vs +0.37 predicted (sign-flipped)
  //     threes  -0.61 actual vs +0.37 predicted (sign-flipped)
  //     pra     -0.88 actual vs +0.37 predicted (sign-flipped)
  //     rebounds +0.22 actual vs +0.37 predicted (correct dir, KEEP)
  //     assists +0.03 actual vs +0.37 predicted (no signal, KEEP)
  //   "Inconsistency penalty" V1 legacy (n=538):
  //     points  -0.45 actual vs -0.73 predicted (correct dir, KEEP)
  //     rebounds +0.95 actual vs -0.22 predicted (sign-flipped)
  //     assists +0.16 actual vs -0.17 predicted (sign-flipped)
  //     pra     +0.31 actual vs -0.39 predicted (sign-flipped)
  //   "Favorable matchup" (n=108):
  //     points  -0.85 actual vs +0.95 predicted (sign-flipped)
  //     pra     same pattern (sign-flipped)
  //     rebounds/assists/threes: directionally correct (KEEP)
  const SUPPRESSED_LABELS_BY_STAT: Record<string, Set<string>> = {
    points: new Set([
      ...SUPPRESSED_LABELS_FOR_POINTS,
      "Production scales with minutes",
      "Favorable matchup",
    ]),
    threes: new Set(["Production scales with minutes"]),
    rebounds: new Set(["Inconsistency penalty"]),
    assists: new Set(["Inconsistency penalty"]),
    pra: new Set([
      ...SUPPRESSED_LABELS_FOR_POINTS,
      "Production scales with minutes",
      "Favorable matchup",
      "Inconsistency penalty",
    ]),
  };
  const rows: Prisma.PlayerPropPredictionCreateManyInput[] = [];
  for (const p of predictions) {
    const key = `${p.playerId}::${p.stat}`;
    if (existingKeys.has(key)) {
      skipped++;
      continue;
    }
    if (definitelyOutIds.has(p.playerId)) {
      // Player ruled OUT in the last 24h (latest report status="out")
      // — don't write a dead-on-arrival prediction.
      skippedOut++;
      continue;
    }
    // Sanity floor: NBA counting stats can never be negative. The
    // Monte Carlo + factor-stack pipeline can produce negative low
    // bounds on ultra-low-volume threes/rebounds projections (e.g.
    // a player with 0.1 baseline 3PM × −1.2 defender effect gives
    // mid=−0.3). Floor at 0 here so the persisted row is internally
    // valid. Audit (May 2026) found 1 row in the wild with low=−0.1
    // — small but it reflects a missing write-time guard.
    const predLow = Math.max(0, p.predictedLow);
    const predMid = Math.max(predLow, p.predictedMid);
    const predHigh = Math.max(predMid, p.predictedHigh);
    const filteredFactors = Array.isArray(p.factors)
      ? p.factors.filter((f) => {
          const rawLabel = (f as { label?: string }).label ?? "";
          const baseLabel = stripStatPrefix(rawLabel);
          if (SUPPRESSED_LABELS_ALWAYS.has(baseLabel)) return false;
          const statSet = SUPPRESSED_LABELS_BY_STAT[p.stat];
          if (statSet && statSet.has(baseLabel)) return false;
          return true;
        })
      : [];
    rows.push({
      gameId,
      playerId: p.playerId,
      stat: p.stat,
      predictedLow: predLow,
      predictedMid: predMid,
      predictedHigh: predHigh,
      baseline: Math.max(0, p.baseline),
      leaning: p.leaning,
      bookLine: p.bookLine,
      bookLineSource: p.bookLineSource,
      // Preserve the array shape consumed by historical accuracy reports.
      // Empty arrays have no eligible signal for a future fit.
      factors: filteredFactors.map(f => ({ ...f, projectionVersion: PLAYER_PROJECTION_VERSION })),
      position: p.position,
      minutesPerGame: p.minutesPerGame,
      archetype: p.archetype ?? null,
    });
  }
  if (rows.length > 0) {
    if (Date.now() >= tipoffMinusBuffer) return { created: 0, skipped: predictions.length };
    // Publication and snapshots share a transaction. Propagate write
    // failures so the caller cannot announce a rolled-back generation.
    const res = await prisma.playerPropPrediction.createMany({ data: rows, skipDuplicates: true });
    created = res.count;
    skipped += rows.length - res.count;
  }
  if (skippedOut > 0) {
    // eslint-disable-next-line no-console
    console.log(
      `[recordPlayerPropPredictions] gameId=${gameId} skipped ${skippedOut} predictions for ${definitelyOutIds.size} OUT player(s)`,
    );
  }
  return { created, skipped: skipped + skippedOut };
}

export interface ReconcileResult {
  reconciled: number;
  pending: number;
  skipped: number;
}

// Walk every unreconciled prediction whose game has finished, look up
// the player's actual line from PlayerGameLog, and stamp the result.
// Idempotent — safe to run on a schedule. Skips predictions whose game
// has no PlayerGameLog row for that player (DNP / late scratch / log
// not yet ingested) by leaving reconciledAt null until logs catch up.
//
// Treat missing players as DNP only with evidence of a complete box.
// Partial feeds remain pending. Explicit zero-minute logs still count as DNP.
// IMPORTANT: stale-reconcile bug fix.
// We ALSO re-grade predictions whose `reconciledAt` is already set
// when the underlying PlayerGameLog has been updated AFTER the
// original reconcile. This catches the case where the cron tick fires
// while a game is still live — `homeScore` is non-null because the
// score gets updated in-game, but the box score is mid-3rd-quarter.
// The reconciler stamps actualValue=18 PTS, then later logs update to
// the real final 32 PTS, but reconciledAt is set so the original
// where-clause skips the row forever. We saw 22% of last week's
// reconciled rows were stale this way (160/714). The 4-hour buffer
// below makes the live-game path almost-never trigger going forward,
// AND the stale-detection re-grade fixes any that slip through.
export async function reconcilePlayerPropPredictions(
  prisma: PrismaClient,
): Promise<ReconcileResult> {
  // Pass 1: classic — pick up unreconciled rows.
  const unreconciled = await prisma.playerPropPrediction.findMany({
    where: { reconciledAt: null, leaning: { not: "void" }, game: {
      date: { gte: new Date(Date.now() - DIAGNOSTIC_WINDOW_MS), lt: new Date() },
      homeScore: { not: null }, awayScore: { not: null },
    } },
    select: { id: true, gameId: true, playerId: true, stat: true, bookLine: true },
  });
  // Compare the full diagnostic window in Postgres. Updated feed timestamps
  // alone must not transfer every unchanged prop and re-read all its logs.
  // Missing logs still use the original DNP / pending handling below.
  const recentlyReconciled = await prisma.$queryRaw<Array<{
    id: string; gameId: string; playerId: string; stat: string;
    bookLine: number | null; reconciledAt: Date; actualValue: number | null;
    dnp: boolean | null; hitOver: boolean | null;
  }>>`
    SELECT p.id, p.game_id AS "gameId", p.player_id AS "playerId", p.stat,
           p.book_line AS "bookLine", p.reconciled_at AS "reconciledAt", p.actual_value AS "actualValue",
           p.dnp, p.hit_over AS "hitOver"
    FROM player_prop_predictions p
    LEFT JOIN player_game_logs l ON l.game_id = p.game_id AND l.player_id = p.player_id
    CROSS JOIN LATERAL (SELECT CASE p.stat
      WHEN 'points' THEN l.points
      WHEN 'rebounds' THEN l.rebounds
      WHEN 'assists' THEN l.assists
      WHEN 'threes' THEN l.threes_made
      WHEN 'pra' THEN l.points + l.rebounds + l.assists
    END AS value) measured
    WHERE p.leaning <> 'void' AND p.reconciled_at >= ${new Date(Date.now() - DIAGNOSTIC_WINDOW_MS)}
      AND ((p.dnp IS TRUE AND l.minutes > 0)
        OR (p.dnp IS NOT TRUE AND (l.id IS NULL OR (
          l.fetched_at > p.reconciled_at AND (
            l.minutes <= 0 OR p.actual_value IS DISTINCT FROM measured.value OR
            p.hit_over IS DISTINCT FROM CASE
              WHEN p.book_line IS NULL OR measured.value = p.book_line THEN NULL
              ELSE measured.value > p.book_line END
          )
        ))))
  `;
  // Merge: pass-1 rows are always processed; pass-2 rows are only
  // processed if the log evidence shows they're stale. We track which
  // are which because pass-2 has a `reconciledAt` we need to compare.
  const pending: Array<{
    id: string;
    gameId: string;
    playerId: string;
    stat: string;
    bookLine: number | null;
    reconciledAt?: Date | null;
    actualValue?: number | null;
    hitOver?: boolean | null;
    dnp?: boolean | null;
  }> = [
    ...unreconciled.map((r) => ({ ...r, reconciledAt: null, actualValue: null })),
    ...recentlyReconciled,
  ];
  let reconciled = 0;
  // Writes are independent. A later failure must not leave the previous
  // factors cached for hours after an earlier row was already committed.
  const graded = () => {
    correctionCache.delete(prisma);
    pendingTraining.delete(prisma);
    reconciled++;
  };
  let stillPending = 0;
  let skipped = 0;
  // Group by gameId so we read each game's logs once.
  const byGame = new Map<string, typeof pending>();
  for (const p of pending) {
    const arr = byGame.get(p.gameId) ?? [];
    arr.push(p);
    byGame.set(p.gameId, arr);
  }
  // 4-hour buffer past tipoff before a game is "safe to reconcile".
  // NBA games run ~2.5 hours; 4 hours past the gameDate field gives
  // a comfortable margin past final buzzer + box-score finalization
  // before we trust homeScore/awayScore as final-state. Without this,
  // a game tipoff at 7pm with the cron firing at 9pm sees homeScore
  // already populated (live update) but the box scores are still
  // mid-game — that's how we ended up with 22% stale rows.
  const MIN_AGE_MS = 4 * 3600 * 1000;
  const now = Date.now();
  for (const [gameId, rows] of byGame) {
    const game = await prisma.game.findUnique({
      where: { id: gameId },
      select: {
        id: true,
        date: true,
        homeTeamId: true,
        awayTeamId: true,
        homeScore: true,
        awayScore: true,
      },
    });
    if (!game) {
      skipped += rows.length;
      continue;
    }
    if (!(+game.date < now) || game.homeScore == null || game.awayScore == null ||
        game.homeScore <= 0 || game.awayScore <= 0 || game.homeScore === game.awayScore) {
      stillPending += rows.length;
      continue;
    }
    // Defer reconcile until 4h past tipoff so we don't capture
    // mid-game snapshot stats. Already-reconciled rows in this batch
    // (the stale-catchup pass) bypass the buffer — they're being
    // re-graded specifically because the log was updated AFTER the
    // original reconcile, so freshness is already guaranteed.
    const tooYoung = now - game.date.getTime() < MIN_AGE_MS;
    // Pull every log for this game once. fetchedAt is needed so we
    // can decide whether to re-grade already-reconciled rows.
    const logs = await prisma.playerGameLog.findMany({
      where: { gameId },
      select: {
        playerId: true,
        points: true,
        rebounds: true,
        assists: true,
        threesMade: true,
        minutes: true,
        fetchedAt: true,
      },
    });
    if (logs.length === 0) {
      // No logs yet for a finished game — ingestion is lagging. Leave
      // pending so we re-try on the next cron tick.
      stillPending += rows.length;
      continue;
    }
    // Rounded player minutes can be slightly below the regulation total.
    const complete = logs.reduce((n, l) => n + l.minutes, 0) >= 465 &&
      logs.reduce((n, l) => n + l.points, 0) === game.homeScore + game.awayScore;
    const logByPlayer = new Map(logs.map((l) => [l.playerId, l]));
    for (const row of rows) {
      const log = logByPlayer.get(row.playerId);
      const isFreshReconcile = !row.reconciledAt;
      // Stale-catchup pass: skip the row unless the log was updated
      // after the original reconcile timestamp. Otherwise we'd
      // re-write rows that are already correct.
      if (!isFreshReconcile && log && row.reconciledAt) {
        if (log.fetchedAt <= row.reconciledAt && !(row.dnp && log.minutes > 0)) {
          // Log hasn't moved since we graded — nothing to update.
          continue;
        }
      }
      // Fresh-reconcile pass: respect the 4h game-age buffer. If the
      // game just ended, leave it pending and try next tick. The
      // stale-catchup pass ignores this — it's specifically curing
      // already-reconciled rows whose logs have since been updated,
      // and by then the game is necessarily long over.
      if (isFreshReconcile && tooYoung) {
        stillPending++;
        continue;
      }
      if (!log && !complete) {
        stillPending++;
        continue;
      }
      if (!log || !(log.minutes > 0)) {
        await prisma.playerPropPrediction.update({
          where: { id: row.id },
          select: { id: true },
          data: { dnp: true, actualValue: 0, hitOver: null, reconciledAt: new Date() },
        });
        graded();
        continue;
      }
      const actual = actualForStat(row.stat as StatKind, log);
      if (!Number.isFinite(actual)) { skipped++; continue; }
      const hitOver =
        row.bookLine == null || actual === row.bookLine
          ? null
          : actual > row.bookLine;
      // No-op write detection: if the row is already-reconciled and
      // the recomputed (actual, hitOver) match what's in the DB,
      // skip the update to keep idempotency tight (no churn on
      // reconciledAt timestamps).
      if (
        !isFreshReconcile &&
        row.actualValue === actual &&
        // hitOver could be null (push) — only treat as no-op when
        // actualValue matches; flipping the push state is rare.
        !row.dnp && row.hitOver === hitOver
      ) {
        continue;
      }
      await prisma.playerPropPrediction.update({
        where: { id: row.id },
        select: { id: true },
        data: { actualValue: actual, dnp: false, hitOver, reconciledAt: new Date() },
      });
      graded();
    }
  }
  return { reconciled, pending: stillPending, skipped };
}

function actualForStat(
  stat: StatKind,
  log: { points: number; rebounds: number; assists: number; threesMade: number },
): number {
  switch (stat) {
    case "points": return log.points;
    case "rebounds": return log.rebounds;
    case "assists": return log.assists;
    case "threes": return log.threesMade;
    case "pra": return log.points + log.rebounds + log.assists;
  }
}

// ----------------------------------------------------------------------------
// Accuracy summary for the admin tab.
// ----------------------------------------------------------------------------

export interface StatAccuracy {
  stat: StatKind;
  // Graded directional picks only. Pushes and neutral calls still
  // count toward the continuous prediction error metrics.
  picksWithLine: number;
  hitRate: number; // 0..1
  // Bias = mean(predicted - actual). Positive means projections run
  // hot relative to reality; subtract this from future projections.
  bias: number;
  // Mean absolute error — how much the projection misses by on average.
  mae: number;
  // How many DNPs / how many we couldn't grade (no bookLine captured).
  dnpCount: number;
  noLineCount: number;
}

export interface FactorAccuracy {
  // The factor label (e.g. "Heating up", "Tough matchup", "Minutes lift").
  label: string;
  // How many reconciled picks had this factor with non-trivial delta.
  fires: number;
  // Of those, how often the actual outcome moved in the predicted
  // direction (vs baseline). Equivalent to "factor was right-signed".
  hitRate: number;
  // Mean predicted delta from this factor.
  avgPredictedDelta: number;
  // Mean ACTUAL delta from baseline on the picks where this factor
  // fired. If avgActualDelta tracks avgPredictedDelta, the factor's
  // weight is calibrated; if avgActualDelta is much smaller (or
  // wrong-signed), the factor is over-weighted (or noise).
  avgActualDelta: number;
}

export interface PlayerPropAccuracySummary {
  totalReconciled: number;
  totalDnp: number;
  totalNoLine: number;
  byStat: StatAccuracy[];
  byFactor: FactorAccuracy[];
  // How fresh the data is.
  oldestReconciledAt: string | null;
  newestReconciledAt: string | null;
}

// Pure shape consumed by the summary aggregator. Mirrors the rows
// `getPlayerPropAccuracySummary` reads from PlayerPropPrediction.
// Exported so unit tests can exercise the aggregation logic without
// hitting a database. `playerId` and `archetype` are used by
// `deriveFactorCorrections` for the per-player and per-archetype
// calibration tiers; nullable for cold-start rows that pre-date those
// columns.
export interface ReconciledPropRow {
  // Diagnostic training selects this. Older ungrouped callers supply one row per observation.
  gameId?: string;
  stat: string;
  predictedMid: number;
  // Optional for callers with older snapshots that lack a stored lean.
  leaning?: string | null;
  baseline: number;
  bookLine: number | null;
  factors: unknown;
  actualValue: number | null;
  dnp: boolean | null;
  hitOver: boolean | null;
  reconciledAt: Date | null;
  playerId?: string | null;
  archetype?: string | null;
}

// The direction is part of the locked forecast. A small nonzero distance
// from the line can still be an explicit abstention. Only older snapshots
// without any direction use the midpoint as a fallback.
export function recordedPropLean(
  recorded: unknown, mid: number, line: number,
): PlayerPropPredictionInput["leaning"] {
  if (!Number.isFinite(mid) || !Number.isFinite(line) || mid === line) return "neutral";
  if (recorded === "over" || recorded === "under") return recorded;
  if (recorded != null) return "neutral";
  return mid > line ? "over" : mid < line ? "under" : "neutral";
}

export async function getPlayerPropAccuracySummary(
  prisma: PrismaClient,
  options: { lookbackDays?: number } = {},
): Promise<PlayerPropAccuracySummary> {
  const lookbackDays = options.lookbackDays ?? 60;
  const sinceWindow = new Date(Date.now() - lookbackDays * 86_400_000);
  // The historical accuracy report spans model versions. Its date cutoff
  // is independent of the current-version factor diagnostic below.
  const since = sinceWindow > DISPLAY_RESET_DATE ? sinceWindow : DISPLAY_RESET_DATE;
  const rows = await prisma.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null }, leaning: { not: "void" },
      predictedAt: { gte: since },
    },
    select: {
      stat: true,
      predictedMid: true,
      leaning: true,
      baseline: true,
      bookLine: true,
      factors: true,
      actualValue: true,
      dnp: true,
      hitOver: true,
      reconciledAt: true,
      predictedAt: true,
      game: { select: { date: true } },
    },
  });
  // Same no-leak filter as getFactorCorrections — the admin tab's
  // W/L tiles should reflect the model's true pre-game performance,
  // not artificially-tight numbers from rows that touched the
  // outcome (matchup-analyze ran late / mid-game refresh). Without
  // this filter the displayed accuracy is biased OPTIMISTIC by
  // ~24% of the population (200/834 in latest window).
  const LEAK_BUFFER_MS = 30 * 60 * 1000;
  const cleanRows = rows.filter(
    (r) =>
      r.predictedAt &&
      r.game.date &&
      r.predictedAt.getTime() < r.game.date.getTime() - LEAK_BUFFER_MS,
  );
  return summarizeReconciledRows(cleanRows);
}

// Pure aggregation function. Given a list of reconciled rows,
// produces the rolled-up accuracy view. Extracted from
// `getPlayerPropAccuracySummary` so unit tests can validate the
// rollup logic without touching the database.
export function summarizeReconciledRows(rows: ReconciledPropRow[]): PlayerPropAccuracySummary {
  const byStatAgg = new Map<
    StatKind,
    { observations: number; picks: number; hits: number; biasSum: number; absSum: number; dnp: number; noLine: number }
  >();
  for (const stat of ["points", "rebounds", "assists", "threes", "pra"] as const) {
    byStatAgg.set(stat, { observations: 0, picks: 0, hits: 0, biasSum: 0, absSum: 0, dnp: 0, noLine: 0 });
  }

  // Factor aggregator: each factor label collects its fires + how
  // often the actual moved in the predicted direction relative to
  // baseline + the predicted/actual delta means.
  const byFactor = new Map<
    string,
    {
      fires: number;
      hits: number;
      predDeltaSum: number;
      actDeltaSum: number;
    }
  >();

  let totalReconciled = 0;
  let totalDnp = 0;
  let totalNoLine = 0;
  let oldest: Date | null = null;
  let newest: Date | null = null;

  for (const r of rows) {
    if (r.reconciledAt) {
      if (!oldest || r.reconciledAt < oldest) oldest = r.reconciledAt;
      if (!newest || r.reconciledAt > newest) newest = r.reconciledAt;
    }
    const agg = byStatAgg.get(r.stat as StatKind);
    if (!agg) continue;
    if (r.dnp) {
      totalDnp++;
      agg.dnp++;
      continue;
    }
    if (r.actualValue == null || !Number.isFinite(r.actualValue) || !Number.isFinite(r.predictedMid)) continue;
    totalReconciled++;
    agg.observations++;
    const err = r.predictedMid - r.actualValue;
    agg.biasSum += err;
    agg.absSum += Math.abs(err);
    if (r.bookLine == null) {
      agg.noLine++;
      totalNoLine++;
    } else if (r.hitOver != null && r.actualValue !== r.bookLine) {
      // Grade the call frozen at prediction time. Inferring a side from
      // every mid would count abstentions as picks (ties as "under").
      const lean = recordedPropLean(r.leaning, r.predictedMid, r.bookLine);
      if (lean === "over" || lean === "under") {
        agg.picks++;
        if ((lean === "over") === r.hitOver) agg.hits++;
      }
    }

    // Walk factors. factors is JSON array of {label, delta}.
    if (Array.isArray(r.factors) && Number.isFinite(r.baseline)) {
      const actualDelta = r.actualValue - r.baseline;
      for (const f of r.factors) {
        if (
          !f ||
          typeof f !== "object" ||
          typeof (f as { label?: unknown }).label !== "string" ||
          typeof (f as { delta?: unknown }).delta !== "number"
        ) {
          continue;
        }
        const ff = f as { label: string; delta: number };
        if (!Number.isFinite(ff.delta) || Math.abs(ff.delta) < 0.3) continue;
        const cur = byFactor.get(ff.label) ?? {
          fires: 0,
          hits: 0,
          predDeltaSum: 0,
          actDeltaSum: 0,
        };
        cur.fires++;
        cur.predDeltaSum += ff.delta;
        cur.actDeltaSum += actualDelta;
        // "Hit" = actual moved in same direction as the factor predicted.
        if ((ff.delta > 0 && actualDelta > 0) || (ff.delta < 0 && actualDelta < 0)) {
          cur.hits++;
        }
        byFactor.set(ff.label, cur);
      }
    }
  }

  const byStat: StatAccuracy[] = [];
  for (const [stat, agg] of byStatAgg) {
    if (agg.observations === 0 && agg.dnp === 0) continue;
    const denomForBias = Math.max(1, agg.observations);
    byStat.push({
      stat,
      picksWithLine: agg.picks,
      hitRate: agg.picks > 0 ? agg.hits / agg.picks : 0,
      bias: round(agg.biasSum / denomForBias, 2),
      mae: round(agg.absSum / denomForBias, 2),
      dnpCount: agg.dnp,
      noLineCount: agg.noLine,
    });
  }

  const byFactorList: FactorAccuracy[] = Array.from(byFactor.entries())
    .map(([label, v]) => ({
      label,
      fires: v.fires,
      hitRate: v.fires > 0 ? v.hits / v.fires : 0,
      avgPredictedDelta: round(v.predDeltaSum / Math.max(1, v.fires), 2),
      avgActualDelta: round(v.actDeltaSum / Math.max(1, v.fires), 2),
    }))
    .sort((a, b) => b.fires - a.fires);

  return {
    totalReconciled,
    totalDnp,
    totalNoLine,
    byStat,
    byFactor: byFactorList,
    oldestReconciledAt: oldest ? oldest.toISOString() : null,
    newestReconciledAt: newest ? newest.toISOString() : null,
  };
}

function round(n: number, decimals: number): number {
  const m = 10 ** decimals;
  return Math.round(n * m) / m;
}

// ----------------------------------------------------------------------------
// Per-factor corrections — turns the reconciled-row history into a
// scaling factor for each projection signal ("Heating up", "Tough
// matchup", "Minutes lift", etc.). Applied multiplicatively to each
// factor's delta at projection time:
//
//   correctedDelta = predictedDelta × scale
//
// Why scale rather than offset: factors are themselves additive
// adjustments to a baseline, so the natural correction is to dial
// each one up or down by how much it overshoots/undershoots the
// observed reality. A factor that's perfectly calibrated has
// scale ≈ 1; an over-eager factor settles at scale < 1; an
// anti-predictive factor (consistently wrong-signed) drops toward
// 0 or negative.
//
// Bayesian shrinkage: with few reconciled fires, the raw ratio
// of sign-aligned targets to absolute raw deltas is noisy. We shrink
// toward the prior of "no correction" (scale = 1) until we have
// enough samples to trust the data:
//
//   shrinkWeight = N / (N + SHRINK_K)    where SHRINK_K = 30
//   scale = 1 + shrinkWeight × (rawScale − 1)
//
// At N = 15 fires: weight 0.33, so we trust 33% of the empirical
// signal. At N = 100: weight 0.77. At N = 500: weight 0.94. The
// rate of approach matches FiveThirtyEight-style empirical Bayes
// for sports calibration.
//
// Two guardrails on top of shrinkage:
//   1) MIN_FIRES gate. Below it, scale is forced to 1 (identity).
//      Was 5 — too low, fitting 5–14 picks of noise routinely
//      produced wild-looking calibrations like "Closeout × −0.25
//      from 8 picks" where the calibrator inverted the sign of a
//      raw factor based on a sample too small to support the
//      inference. Raised to 15: enough fires to start trusting the
//      direction at least, paired with shrinkage on the magnitude.
//   2) SCALE_MIN floor at 0 (was −0.25). The calibrator should be
//      able to *zero out* a factor that's anti-predictive, but
//      *flipping* its sign is almost always small-sample noise — a
//      properly anti-predictive factor would also have its base
//      direction wrong (which is a code-level fix, not a calibration
//      one). Floor at 0 preserves the shrink-toward-zero behavior
//      without letting noise push scale into "this factor predicts
//      the opposite of what it claims" territory.
// ----------------------------------------------------------------------------

export interface FactorCorrection {
  scale: number; // multiplicative — apply to the factor's delta
  samples: number; // number of distinct games contributing to the scale
  rawScale: number | null; // pre-shrinkage ratio (for diagnostics)
  // Directional accuracy — fraction of fires where the factor's
  // predicted-delta sign matched the actual-outcome sign. < 0.5 means
  // the factor flips signs more often than not (noise); ≥ 0.55 means
  // genuine directional correlation. Used by the anti-overfitting
  // gate inside `deriveFactorCorrections`. Null on cold-start /
  // sub-MIN_FIRES buckets.
  hitRate?: number | null;
}

export type FactorCorrections = Record<string, FactorCorrection>;

// Hyperparameters. Tunable but stable defaults: the shrinkage
// constant matches typical empirical-Bayes calibration in sports
// modeling, the clamp keeps a single noisy factor from inverting
// the projection direction even when the reconciled data is sparse.
//
// FOUR-tier calibration architecture:
//   tier 1 — per-(player, stat, label):  K=15, MIN_FIRES=20  (most-specific)
//   tier 2 — per-(archetype, stat, label): K=20, MIN_FIRES=15
//   tier 3 — per-(stat, label):           K=30, MIN_FIRES=15  (current default)
//   tier 4 — per-(label) global:          K=40, MIN_FIRES=15  (broadest fallback)
//
// resolveCorrection walks tier 1 → 4 and uses the most-specific tier
// that has enough fires. Smaller K on more-specific tiers means the
// empirical ratio dominates faster within smaller samples — which is
// what we want, because per-player buckets that DO have 20+ fires are
// almost always real signal (Jokić's "Heating up" is a meaningful
// pattern; the noise floor at 20 samples is well below his typical
// 4-PPG factor swing).
const SHRINK_K_PLAYER = 15;
const SHRINK_K_ARCHETYPE = 20;
const SHRINK_K_STAT = 30; // unchanged from the previous global value
const SHRINK_K_LABEL = 40;
// Bumped from 20 to 25 as an extra anti-overfitting hedge on the
// most-specific (smallest-bucket) tier. Per-player calibration is
// most prone to spurious correlations because the bucket size is
// tiny relative to the factor universe; requiring a larger minimum
// sample makes the directional-correlation gate's hit-rate estimate
// itself more reliable (50/25 = 2% precision on hitRate vs 50/20 =
// 2.5%, and at the 0.55 cutoff that 0.5pp matters).
const MIN_FIRES_PLAYER = 25;
const MIN_FIRES_OTHER = 15;
const SCALE_MIN = 0; // never invert a factor's sign — shrink to 0 instead
// SCALE_MAX walked back 3.0 → 2.0 (May 2026 audit). The 3.0 cap was
// originally raised from 1.5 to give under-firing composites room to
// scale up. But in combination with the recency-weighting fix (above)
// and the directional-gate tightening (≥0.55 floor), 3.0 is overkill:
// a factor with 100+ weighted fires AND 75%+ hit rate AND 4× empirical
// rawScale gets the full 3.0 amplification on top of its raw delta —
// stacks to multi-PPG single-factor swings on top of an already
// delta-heavy projection. 2.0 keeps useful headroom while bounding
// the worst case. Per-player tier additionally clamps to 1.5 below.
const SCALE_MAX = 2.0;
// Per-player tier ceiling. Per-player buckets are smallest-sample
// (often 25-40 weighted fires) and most prone to overfitting on a
// single hot or cold stretch; cap their amplification more strictly.
const SCALE_MAX_PLAYER = 1.5;

// Compose calibration keys. Hierarchical from most-specific to broadest:
//   PLAYER_KEY     = "<playerId>::<stat>::<label>"
//   ARCHETYPE_KEY  = "<archetype>::<stat>::<label>"
//   STAT_AWARE_KEY = "<stat>::<label>"            (current default)
//   FALLBACK_KEY   = "*::<label>"                 (broadest)
//
// All four namespaces live in the same FactorCorrections map keyed by
// the prefixed string. resolveCorrection walks the tiers in priority
// order at projection time. Stat names are short tokens (points /
// rebounds / etc.) so they can't collide with cuid-shaped player IDs.
const PLAYER_KEY = (playerId: string, stat: string, label: string): string =>
  `p:${playerId}::${stat}::${label}`;
const ARCHETYPE_KEY = (archetype: string, stat: string, label: string): string =>
  `a:${archetype}::${stat}::${label}`;
const STAT_AWARE_KEY = (stat: string, label: string): string => `${stat}::${label}`;
const FALLBACK_KEY = (label: string): string => `*::${label}`;

// Dynamic labels and stat prefixes must resolve to the same key in
// training and inference, including duplicate terms within one snapshot.
function normalizeFactorLabel(label: string): string {
  return label
    .replace(/\s*\(\d+\s+(?:of|back|out|in)\s+[\d.]+\)/i, "")
    .replace(/\s*\(game\s+\d+\s+back\)/i, "")
    .replace(/^(Points|Rebounds|Assists|Threes)\s*·\s*/i, "")
    .trim();
}

// Group terms before counting observations. A forecast can contain two
// variants of one signal or two effects that cancel each other.
function eligibleFactors(factors: unknown[]) {
  const grouped = new Map<string, { applied: number; raw: number }>();
  for (const f of factors) {
    if (!f || typeof f !== "object") continue;
    const { label, delta, rawDelta = delta } = f as Partial<PlayerPropPredictionInput["factors"][number]>;
    if (typeof label !== "string" || delta == null || rawDelta == null ||
        !Number.isFinite(delta) || !Number.isFinite(rawDelta)) continue;
    const key = normalizeFactorLabel(label);
    if (!key) continue;
    const term = grouped.get(key) ?? { applied: 0, raw: 0 };
    term.applied += delta;
    term.raw += rawDelta;
    grouped.set(key, term);
  }
  let totalMagnitude = 0;
  for (const [key, term] of grouped) {
    // Calibration scales are nonnegative. A zero or reversed input
    // cannot support a ratio estimate for this observation.
    if (!Number.isFinite(term.applied) || !Number.isFinite(term.raw) ||
        Math.abs(term.applied) < 0.3 || Math.sign(term.raw) !== Math.sign(term.applied)) {
      grouped.delete(key);
    } else {
      totalMagnitude += Math.abs(term.applied);
    }
  }
  return { grouped, totalMagnitude };
}

// Pure aggregation function. Given reconciled rows, produces the
// correction map. Aggregates at FOUR scopes simultaneously so the
// projection-time resolver can pick the most-specific tier with
// enough samples:
//   1. per-(player, stat, label)  — sparse, only top stars qualify
//   2. per-(archetype, stat, label) — middle ground
//   3. per-(stat, label)          — broad default
//   4. per-(label)                — broadest fallback for cold-start factors
//
// All four namespaces live in the same returned FactorCorrections
// object, distinguished by key prefix (see PLAYER_KEY/ARCHETYPE_KEY/
// STAT_AWARE_KEY/FALLBACK_KEY). Each tier uses its own SHRINK_K so
// the most-specific tier converges fastest within smaller samples.
export function deriveFactorCorrections(
  rows: ReconciledPropRow[],
  asOfMs = Date.now(),
): FactorCorrections {
  // The directional gate counts observations where the raw factor
  // and its allocated target agree on direction.
  // Recency weighting on the calibration aggregator. Rationale: a row
  // reconciled 60 days ago was anchored on a baseline that may reflect
  // a different performance regime than today (the same regime-mismatch
  // class of bug we just fixed in scenarioBaseline.ts). Weighting old
  // rows lower means the calibration scale tracks current upstream-
  // factor behavior. 21-day half-life: aggressive enough that month-
  // old rows contribute ~37% and 60-day-old rows contribute ~13%.
  // We track BOTH raw `fires` (for the MIN_FIRES gate, ensuring we
  // don't fit a scale on 5 weighted-down rows) AND weighted sums
  // (used in the shrinkage / hitRate / mean math).
  const CAL_HALF_LIFE_DAYS = 21;
  const CAL_LN2 = Math.log(2);
  type Bucket = {
    fires: number;            // raw count — used for MIN_FIRES gate + display
    weightedFires: number;    // weighted count — used as effective sample size
    predSum: number;          // weighted sum of absolute raw deltas
    actSum: number;           // weighted sum of sign-aligned targets
    correctSigns: number;     // weighted sum of same-sign indicators
  };
  // Players from the same game share pace, opponents and game script.
  // Aggregate within each fixture before applying the minimum sample size,
  // decay and shrinkage. One crowded box score cannot qualify a new scale.
  type ByGame = Map<string | number, Bucket>;
  const playerScoped = new Map<string, ByGame>();
  const archetypeScoped = new Map<string, ByGame>();
  const statAware = new Map<string, ByGame>();
  const labelOnly = new Map<string, ByGame>();
  let nullReconciledLogged = false;
  for (const [index, r] of rows.entries()) {
    const fixture = r.gameId ?? index;
    // PRA is a derived sum. Training the pooled fallback on PRA as well
    // as its components repeats the same observations with a different
    // target. Only component factors receive calibration at inference.
    if (r.stat === "pra" || r.dnp || r.actualValue == null) continue;
    if (!Array.isArray(r.factors)) continue;
    if (!Number.isFinite(r.baseline) || !Number.isFinite(r.actualValue) ||
        !Number.isFinite(r.predictedMid)) continue;
    const residual = r.actualValue - r.predictedMid;
    if (!Number.isFinite(residual)) continue;
    // Per-row recency weight. Use reconciledAt as the staleness anchor.
    // Fix 1.2 (May 2026 audit): formerly fell back to weight=1.0 on null
    // reconciledAt, which let any row that bypassed the upstream
    // `not: null` filter (line 1053) silently pin scale at full weight.
    // Skip null-timestamp rows entirely AND log once per recompute so
    // schema drift surfaces. The upstream query still filters nulls; this
    // is defense-in-depth for future callers that may not.
    if (!r.reconciledAt) {
      if (!nullReconciledLogged) {
        // eslint-disable-next-line no-console
        console.warn(
          "[playerPropCalibration] dropping rows with null reconciledAt; check upstream filter",
        );
        nullReconciledLogged = true;
      }
      continue;
    }
    const age = asOfMs - r.reconciledAt.getTime();
    if (!Number.isFinite(age) || age < 0) continue;
    const days = age / 86_400_000;
    const wRow = Math.exp((-days * CAL_LN2) / CAL_HALF_LIFE_DAYS);
    const { grouped, totalMagnitude } = eligibleFactors(r.factors);
    if (!(totalMagnitude > 0) || !Number.isFinite(totalMagnitude)) continue;
    for (const [calibrationLabel, { applied, raw }] of grouped) {
      // Allocate one signed miss across eligible contributors. The frozen
      // midpoint also includes adjustments absent from the factor list.
      // An exact forecast keeps each contribution, even with mixed signs.
      const target = applied + (Math.abs(applied) / totalMagnitude) * residual;
      if (!Number.isFinite(target)) continue;
      // Align before pooling so positive and negative occurrences of one
      // label reinforce the same scale instead of canceling in the mean.
      const alignedTarget = Math.sign(raw) * target;
      const bump = (m: Map<string, ByGame>, key: string) => {
        const games = m.get(key) ?? new Map<string | number, Bucket>();
        const cur = games.get(fixture) ?? {
          fires: 0,
          weightedFires: 0,
          predSum: 0,
          actSum: 0,
          correctSigns: 0,
        };
        cur.fires++;
        cur.weightedFires += wRow;
        cur.predSum += Math.abs(raw) * wRow;
        cur.actSum += alignedTarget * wRow;
        if (alignedTarget > 0) cur.correctSigns += wRow;
        games.set(fixture, cur);
        m.set(key, games);
      };
      if (r.playerId) bump(playerScoped, PLAYER_KEY(r.playerId, r.stat, calibrationLabel));
      if (r.archetype) bump(archetypeScoped, ARCHETYPE_KEY(r.archetype, r.stat, calibrationLabel));
      bump(statAware, STAT_AWARE_KEY(r.stat, calibrationLabel));
      bump(labelOnly, FALLBACK_KEY(calibrationLabel));
    }
  }

  const out: FactorCorrections = {};
  const finalize = (
    key: string,
    games: ByGame,
    shrinkK: number,
    minFires: number,
  ) => {
    const samples = games.size;
    if (samples < minFires) {
      out[key] = { scale: 1, samples, rawScale: null, hitRate: null };
      return;
    }
    // Retain each target's recency weight, averaging all four contributions
    // within a game so that its total weight is at most one.
    const v = { weightedFires: 0, predSum: 0, actSum: 0, correctSigns: 0 };
    for (const g of games.values()) {
      v.weightedFires += g.weightedFires / g.fires;
      v.predSum += g.predSum / g.fires;
      v.actSum += g.actSum / g.fires;
      v.correctSigns += g.correctSigns / g.fires;
    }
    const wf = Math.max(0.001, v.weightedFires);
    const avgPred = v.predSum / wf;
    if (avgPred < 0.05 || !Number.isFinite(avgPred) || !Number.isFinite(v.actSum)) {
      out[key] = { scale: 1, samples, rawScale: null, hitRate: null };
      return;
    }
    // DIRECTIONAL CORRELATION GATE — if the factor's predicted-delta
    // direction doesn't track actual-outcome direction better than a
    // coin flip, the empirical scale is meaningless.
    //
    // Fix 5.1 (May 2026 audit): the prior gate was a hard ramp 0.55 →
    // 0.75 that ignored sample size. At MIN_FIRES=15, the 95% CI on a
    // hitRate point estimate is ±0.13 — wider than the 0.20pp ramp
    // itself, so the gate was effectively coin-flipping which factors
    // crossed the threshold. The fix: a sample-size-dependent lower
    // cutoff at `0.5 + z·SE(p̂,n)` with z=0.5 (gentle ~38% one-sided
    // CI). For large n the SE collapses and the gate behaves like the
    // old hard 0.55. For small n it requires more evidence to fire.
    // z=0.5 was chosen over Wilson z=1.0 in the Chesterton review
    // because z=1.0 would have neutered ~30-50% of currently-applied
    // calibration scales overnight; z=0.5 is the gentler version.
    const hitRate = v.correctSigns / wf;
    const seHit = Math.sqrt(Math.max(0, hitRate * (1 - hitRate)) / Math.max(1, wf));
    const lowerCutoff = 0.5 + 0.5 * seHit;
    const directionalWeight = Math.max(0, Math.min(1, (hitRate - lowerCutoff) * 5));
    const avgAct = v.actSum / wf;
    const rawScale = avgAct / avgPred;
    // Shrinkage uses the weighted effective sample size, not raw count.
    // A bucket of 25 raw fires that are mostly old (weighted-fires=8)
    // gets correctly down-weighted toward scale=1.
    const shrinkWeight = wf / (wf + shrinkK);
    // The combined weight is shrinkage × directional-correlation. A
    // factor with low fires (shrinkWeight < 1) AND/OR low directional
    // accuracy stays near scale=1; only factors with both conditions
    // satisfied move toward the empirical rawScale.
    const trustWeight = shrinkWeight * directionalWeight;
    let scale = 1 + trustWeight * (rawScale - 1);
    // Per-player tier uses the tighter SCALE_MAX_PLAYER cap; other
    // tiers use the regular SCALE_MAX. Detect tier by key prefix
    // (PLAYER_KEY uses "p:" — see PLAYER_KEY function definition).
    const tierMax = key.startsWith("p:") ? SCALE_MAX_PLAYER : SCALE_MAX;
    scale = Math.max(SCALE_MIN, Math.min(tierMax, scale));
    out[key] = { scale, samples, rawScale, hitRate };
  };
  for (const [k, v] of playerScoped) finalize(k, v, SHRINK_K_PLAYER, MIN_FIRES_PLAYER);
  for (const [k, v] of archetypeScoped) finalize(k, v, SHRINK_K_ARCHETYPE, MIN_FIRES_OTHER);
  for (const [k, v] of statAware) finalize(k, v, SHRINK_K_STAT, MIN_FIRES_OTHER);
  for (const [k, v] of labelOnly) finalize(k, v, SHRINK_K_LABEL, MIN_FIRES_OTHER);
  return out;
}

// Hierarchical resolution: walk the calibration tiers from most-
// specific to broadest. Each tier requires its own MIN_FIRES gate so
// we don't apply a noisy per-player scale fitted on 6 fires. The
// per-player tier additionally requires a meaningful empirical
// signal (|scale-1| ≥ 0.05) to reduce false-precision lock-in on
// players whose factor performance happens to track league average.
// Hard-zero list. Factors REMOVED at the source level (matchupAnalyzer
// Factor 7 — "Closeout opportunity" / "Elimination game") for which we
// also force the projection-time correction scale to 0 as defense in
// depth. If a stale build, a historical row, or any other path manages
// to slip these labels into a stored factor list, this short-circuit
// guarantees the delta gets zeroed before the projection mid is rebuilt
// in applyFactorCorrectionsToProjection. Empirical V3 audit confirmed
// both factors were inverted (rawScale −3 to −6 over 60-75 fires each)
// — see matchupAnalyzer.ts:6381 for the removal rationale.
const HARD_ZERO_LABELS = new Set<string>([
  "Closeout opportunity",
  "Elimination game",
]);

export function resolveCorrection(
  stat: string,
  label: string,
  corrections: FactorCorrections | null | undefined,
  playerId?: string | null,
  archetype?: string | null,
): FactorCorrection | null {
  // Hard-zero override BEFORE any tier lookup — these labels should not
  // contribute to projections regardless of what the calibration map
  // contains. Returning a real FactorCorrection (not null) so that
  // applyFactorCorrectionsToProjection in matchupAnalyzer multiplies the
  // delta by 0 instead of falling through to the "no correction → keep
  // raw delta" path.
  if (HARD_ZERO_LABELS.has(label)) {
    return { scale: 0, samples: 0, rawScale: null, hitRate: null };
  }
  if (!corrections) return null;
  const normalizedLabel = normalizeFactorLabel(label);
  // Tier 1: per-player
  if (playerId) {
    const pk = PLAYER_KEY(playerId, stat, normalizedLabel);
    const playerScoped = corrections[pk];
    if (
      playerScoped &&
      playerScoped.samples >= MIN_FIRES_PLAYER &&
      Math.abs(playerScoped.scale - 1) >= 0.05
    ) {
      return playerScoped;
    }
  }
  // Tier 2: per-archetype
  if (archetype) {
    const ak = ARCHETYPE_KEY(archetype, stat, normalizedLabel);
    const archetypeScoped = corrections[ak];
    if (archetypeScoped && archetypeScoped.samples >= MIN_FIRES_OTHER) {
      return archetypeScoped;
    }
  }
  // Tier 3: stat-aware (current behavior)
  const sk = STAT_AWARE_KEY(stat, normalizedLabel);
  const statScoped = corrections[sk];
  if (statScoped && statScoped.samples >= MIN_FIRES_OTHER) return statScoped;
  // Tier 4: label-only fallback
  const lk = FALLBACK_KEY(normalizedLabel);
  const labelScoped = corrections[lk];
  if (labelScoped) return labelScoped;
  return statScoped ?? null;
}

// Reuse one 60-day read across repeated diagnostic requests. Local
// grades invalidate the cache immediately. Six hours bounds the delay for
// updates from another process and rolling-window changes. Historical
// cutoffs always compute independently and cannot populate this cache.
let correctionCache = new WeakMap<PrismaClient, { corrections: FactorCorrections; fetchedAt: number }>();
let pendingTraining = new WeakMap<PrismaClient, Promise<FactorCorrections>>();
const CORRECTIONS_TTL_MS = 6 * 60 * 60 * 1000;

// Historical reporting cutoff only. The version-specific diagnostic fit
// has its own rolling window, unchanged by display settings.
const DISPLAY_RESET_DATE = new Date("2026-05-05T00:00:00Z");

// Diagnostic only. Do not feed these selected multipliers into the
// analyzer without independent, chronological validation.
export async function getFactorCorrections(
  prisma: PrismaClient,
  tipoff?: Date,
): Promise<FactorCorrections> {
  const now = Date.now();
  const cutoff = Math.min(now, tipoff?.getTime() ?? now);
  // A historical matchup must neither read nor populate today's cache.
  const live = cutoff === now;
  const cachedCorrections = correctionCache.get(prisma);
  if (live && cachedCorrections && now >= cachedCorrections.fetchedAt &&
      now - cachedCorrections.fetchedAt < CORRECTIONS_TTL_MS) {
    return cachedCorrections.corrections;
  }
  if (!live) return trainCorrections(prisma, cutoff);
  const pendingCorrections = pendingTraining.get(prisma);
  if (pendingCorrections) return pendingCorrections;
  const task = trainCorrections(prisma, cutoff);
  pendingTraining.set(prisma, task);
  try {
    const corrections = await task;
    if (pendingTraining.get(prisma) === task) correctionCache.set(prisma, { corrections, fetchedAt: now });
    return corrections;
  } finally {
    if (pendingTraining.get(prisma) === task) pendingTraining.delete(prisma);
  }
}

async function trainCorrections(prisma: PrismaClient, cutoff: number): Promise<FactorCorrections> {
  // Diagnostic fits use only factors from the current model version.
  // Grouping older or partially stamped rows into this cohort would confound
  // model changes with observed performance.
  const since = new Date(cutoff - DIAGNOSTIC_WINDOW_MS);
  const rows = await prisma.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null, gte: since, lt: new Date(cutoff) },
      // These records never contribute to deriveFactorCorrections.
      // Avoid transferring large, redundant PRA factor arrays.
      stat: { not: "pra" }, leaning: { not: "void" },
      actualValue: { not: null },
      OR: [{ dnp: false }, { dnp: null }],
    },
    select: {
      gameId: true,
      stat: true,
      predictedMid: true,
      baseline: true,
      bookLine: true,
      factors: true,
      actualValue: true,
      dnp: true,
      hitOver: true,
      reconciledAt: true,
      // playerId + archetype are the new tier-1 / tier-2 keys for
      // hierarchical calibration; included so derive can build all
      // four scopes from one query.
      playerId: true,
      archetype: true,
      // CRITICAL — needed for the no-leak filter below. A row whose
      // predictedAt is within 30 min of (or after) the game start
      // had outcome knowledge baked into it (the matchup-analyze
      // cron triggered late OR a manual refresh hit during/after the
      // game). Such rows artificially fit the actuals and would
      // bias calibration scales toward "factor was already correct"
      // when really the factor effect was being read post-hoc from
      // the box score. We exclude them at the training query to
      // protect ALL future factor scale learning.
      predictedAt: true,
      game: { select: { date: true } },
    },
  });
  // Apply the no-leak filter. Rows where predictedAt is within 30
  // minutes before tipoff OR any time after the game started are
  // dropped. Empirically this removes ~24% of the candidate pool
  // (200/834 rows in the latest window) — concentrated in 7 specific
  // games where matchup-analyze ran late. The remaining 76% is the
  // true pre-game prediction sample the calibration loop should
  // actually learn from.
  const LEAK_BUFFER_MS = 30 * 60 * 1000;
  const cleanRows = rows.filter(
    (r) =>
      r.stat !== "pra" &&
      Array.isArray(r.factors) && r.factors.length > 0 &&
      r.factors.every(f => f && typeof f === "object" && !Array.isArray(f) &&
        f.projectionVersion === PLAYER_PROJECTION_VERSION) &&
      r.reconciledAt && r.reconciledAt.getTime() < cutoff &&
      r.predictedAt &&
      r.game.date && r.game.date < r.reconciledAt &&
      r.predictedAt.getTime() < r.game.date.getTime() - LEAK_BUFFER_MS,
  );
  const corrections = deriveFactorCorrections(cleanRows, cutoff);
  // eslint-disable-next-line no-console
  console.log(
    `[getFactorCorrections] trained on ${cleanRows.length} clean rows (excluded ${rows.length - cleanRows.length} ineligible)`,
  );
  return corrections;
}

// Test helper — exposed so jest can clear cache between tests.
// Not part of the public API.
export function _resetFactorCorrectionsCache(): void {
  correctionCache = new WeakMap();
  pendingTraining = new WeakMap();
}

// Apply a correction to a single factor delta. If no correction
// exists for the label (cold start, factor never fired before), the
// delta passes through unchanged.
export function applyFactorCorrection(
  label: string,
  delta: number,
  corrections: FactorCorrections | null | undefined,
): { delta: number; scale: number; samples: number } {
  const c = corrections?.[label];
  if (!c) return { delta, scale: 1, samples: 0 };
  return { delta: delta * c.scale, scale: c.scale, samples: c.samples };
}
