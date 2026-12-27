// Source-accuracy tracker. Walks the expert_picks table, joins each
// pick against the player's actual box-score line once the game has
// finished, and stamps `actualValue`, `hit`, `reconciledAt`. Then
// computes per-source hit rates with Bayesian shrinkage so sites
// that have demonstrated a real track record get weighted heavier in
// Best Bets scoring than sites with thin or losing records.
//
// Each consensus tick loads scores and player logs in bounded batches.

import type { PrismaClient } from "@prisma/client";
import { isDatabaseQuotaError } from "../observability/databaseAvailability";

export type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

// Map a stat kind to the column on PlayerGameLog. Kept in lockstep
// with the analytics calibration code's stat-to-column resolver.
function statValueFromLog(
  log: { points: number; rebounds: number; assists: number; threesMade: number },
  stat: string,
): number | null {
  switch (stat) {
    case "points":
      return log.points;
    case "rebounds":
      return log.rebounds;
    case "assists":
      return log.assists;
    case "threes":
      return log.threesMade;
    case "pra":
      return log.points + log.rebounds + log.assists;
    default:
      return null;
  }
}

// Was the expert right? Compares actual outcome to the pick's line +
// side. Returns null when the pick is ungradable (no side, no line,
// DNP, etc.) — those rows reconcile but don't count toward hit rate.
function gradePick(
  side: string | null,
  line: number | null,
  actual: number,
): boolean | null {
  if (!side || line == null || !Number.isFinite(line) || line <= 0 ||
      !Number.isFinite(actual) || actual === line) return null;
  if (side === "over") return actual > line;
  if (side === "under") return actual < line;
  return null;
}

export interface ExpertReconcileResult {
  reconciled: number;
  pendingNoFinal: number;
  ungradable: number; // graded but no hit verdict (DNP, missing line)
  errors: string[];
}

// Bound the number of complete box scores held at once during a backlog.
const GAME_BATCH_SIZE = 200;

async function loadFinalBoxes(prisma: PrismaClient, gameIds: string[]) {
  const games = await prisma.game.findMany({
    where: { id: { in: gameIds } },
    select: { id: true, date: true, homeScore: true, awayScore: true },
  });
  const now = Date.now();
  const finals = games.filter(({ date, homeScore, awayScore }) =>
    +date < now && homeScore != null && awayScore != null &&
    homeScore > 0 && awayScore > 0 && homeScore !== awayScore,
  );
  // Keep teammates too. A missing player and an entirely absent box score
  // have different outcomes after the grace period.
  const logs = finals.length ? await prisma.playerGameLog.findMany({
    where: { gameId: { in: finals.map((game) => game.id) } },
    select: {
      gameId: true,
      playerId: true,
      minutes: true,
      fetchedAt: true,
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
    },
  }) : [];
  const boxes = new Map(finals.map(({ id, date, homeScore, awayScore }) => [
    id, { date, homeScore, awayScore, byPlayer: new Map<string, (typeof logs)[number]>() },
  ]));
  for (const log of logs) {
    boxes.get(log.gameId)!.byPlayer.set(log.playerId, log);
  }
  return boxes;
}

// Walk every unreconciled expert pick whose game has finished, look up
// the player's actuals from PlayerGameLog, and stamp the result.
// Idempotent — safe to run on a schedule. Doesn't touch already-
// reconciled rows.
export async function reconcileExpertPicks(
  prisma: PrismaClient,
): Promise<ExpertReconcileResult> {
  const result: ExpertReconcileResult = {
    reconciled: 0,
    pendingNoFinal: 0,
    ungradable: 0,
    errors: [],
  };
  const unreconciled = await prisma.expertPick.findMany({
    where: { reconciledAt: null, playerId: { not: null } },
    select: {
      id: true,
      gameId: true,
      playerId: true,
      stat: true,
      side: true,
      line: true,
      fetchedAt: true,
    },
  });
  if (unreconciled.length === 0) return result;
  // Group by gameId so we read each game's logs once.
  const byGame = new Map<string, typeof unreconciled>();
  for (const p of unreconciled) {
    const arr = byGame.get(p.gameId) ?? [];
    arr.push(p);
    byGame.set(p.gameId, arr);
  }
  const groups = [...byGame];
  for (let i = 0; i < groups.length; i += GAME_BATCH_SIZE) {
    const batch = groups.slice(i, i + GAME_BATCH_SIZE);
    const boxes = await loadFinalBoxes(prisma, batch.map(([id]) => id));
    for (const [gameId, picks] of batch) {
      const game = boxes.get(gameId);
      if (!game) {
        result.pendingNoFinal += picks.length;
        continue;
      }
      for (const p of picks) {
        if (!p.playerId) continue;
        const log = game.byPlayer.get(p.playerId);
        // No box score yet is not evidence of a DNP. Give late individual
        // player rows the same four-hour grace period as the prop grader.
        if (!log && (!game.byPlayer.size || Date.now() - +game.date < 4 * 3_600_000)) {
          result.pendingNoFinal++;
          continue;
        }
        const actual = log && log.minutes > 0 && p.fetchedAt < game.date
          ? statValueFromLog(log, p.stat) : null;
        const hit = actual == null ? null : gradePick(p.side, p.line, actual);
        try {
          // Conditions belong in the write. The line, starting time or
          // player's box score may have changed since this batch loaded.
          const player = { gameId, playerId: p.playerId };
          const written = await prisma.expertPick.updateMany({
            where: {
              id: p.id, ...player, reconciledAt: null, fetchedAt: p.fetchedAt,
              side: p.side, stat: p.stat, line: p.line,
              game: {
                id: gameId, date: game.date, homeScore: game.homeScore, awayScore: game.awayScore,
                playerGameLogs: log
                  ? { some: { ...player, fetchedAt: log.fetchedAt } }
                  : { some: { gameId }, none: player },
              },
            },
            data: {
              reconciledAt: new Date(),
              actualValue: actual,
              hit,
            },
          });
          if (!written.count) continue;
          if (hit == null) result.ungradable++;
          else {
            result.reconciled++;
            // A later box-score read can fail after this grade commits.
            weightsMemo.delete(prisma);
          }
        } catch (e) {
          if (isDatabaseQuotaError(e)) throw e;
          result.errors.push(`${p.id}: ${(e as Error).message}`);
        }
      }
    }
  }
  return result;
}

// ----------------------------------------------------------------------------
// Hit-rate aggregation per source
// ----------------------------------------------------------------------------

export interface SourceAccuracy {
  source: string;
  picks: number; // graded picks (hit != null)
  hits: number;
  rawHitRate: number; // hits / picks
  // Bayesian-shrunk toward 0.5 (coin flip). Below ~30 picks we don't
  // trust the empirical rate much and the value drifts toward 0.5.
  // Above ~150 picks the shrunk rate ≈ raw hit rate.
  shrunkHitRate: number;
  // Multiplier we apply when scoring a pick from this source. >1.0
  // means "weight this source's picks heavier"; <1.0 means "discount."
  // Centered at 1.0 (pure neutral); stretches to roughly [0.5, 1.5]
  // for very-bad / very-good sources. Cold-start sources get 1.0.
  weight: number;
}

// Bayesian shrinkage parameter. With K=30, a source needs ~30 graded
// picks before its rate is trusted at ~50% weight; ~100 picks for
// ~75% weight; ~300 for ~90% weight. Mirrors the same prior we use
// elsewhere in this codebase for sports calibration.
const SHRINK_K = 30;
// Weight scaling: how aggressively we move away from 1.0 for very-good
// or very-bad hit rates. With SLOPE=2.0, a 65%-shrunk hit rate yields
// weight 1.3; a 35% rate yields 0.7.
const WEIGHT_SLOPE = 2.0;
const WEIGHT_MIN = 0.5;
const WEIGHT_MAX = 1.5;

export async function getSourceAccuracy(
  prisma: PrismaClient,
  asOf = new Date(),
): Promise<SourceAccuracy[]> {
  // Filter legacy pushes and DNPs as well as late picks. Keep the aggregate
  // in SQL so each request only transfers two rows at most per source.
  const rows = await prisma.$queryRaw<Array<{ source: string; hit: boolean; _count: number }>>`
    SELECT e.source, e.hit, CAST(COUNT(*) AS INTEGER) AS "_count"
    FROM expert_picks e
    JOIN games g ON g.id = e.game_id
    JOIN player_game_logs l ON l.game_id = e.game_id AND l.player_id = e.player_id
    WHERE e.hit IS NOT NULL AND e.actual_value <> e.line AND e.line > 0
      AND e.side IN ('over', 'under') AND l.minutes > 0
      AND g.home_score > 0 AND g.away_score > 0 AND g.home_score <> g.away_score
      AND e.fetched_at < g.date AND g.date <= e.reconciled_at AND e.reconciled_at < ${asOf}
    GROUP BY e.source, e.hit
  `;
  const agg = new Map<string, { picks: number; hits: number }>();
  for (const r of rows) {
    const cur = agg.get(r.source) ?? { picks: 0, hits: 0 };
    cur.picks += r._count;
    if (r.hit) cur.hits += r._count;
    agg.set(r.source, cur);
  }
  const out: SourceAccuracy[] = [];
  for (const [source, v] of agg) {
    const rawHitRate = v.picks > 0 ? v.hits / v.picks : 0;
    const shrinkWeight = v.picks / (v.picks + SHRINK_K);
    const shrunkHitRate = 0.5 + shrinkWeight * (rawHitRate - 0.5);
    // Map [0..1] hit rate to a multiplier centered on 1.0.
    let weight = 1 + WEIGHT_SLOPE * (shrunkHitRate - 0.5);
    weight = Math.max(WEIGHT_MIN, Math.min(WEIGHT_MAX, weight));
    out.push({
      source,
      picks: v.picks,
      hits: v.hits,
      rawHitRate,
      shrunkHitRate,
      weight,
    });
  }
  // Sort by shrunk hit rate descending for leaderboard display.
  out.sort((a, b) => b.shrunkHitRate - a.shrunkHitRate);
  return out;
}

// Cached lookup: source → weight. Weights only move when picks
// reconcile (once per 20-min scheduler tick at most), so a 5-min memo
// keeps the hot Best Bets path from re-running the aggregation on
// every request while staying fresher than the reconcile cadence.
const WEIGHTS_MEMO_TTL_MS = 5 * 60 * 1000;
const weightsMemo = new WeakMap<PrismaClient, { weights: Record<string, number>; asOf: number }>();

export async function getSourceWeights(
  prisma: PrismaClient,
  asOf = new Date(),
): Promise<Record<string, number>> {
  const cached = weightsMemo.get(prisma);
  if (cached && +asOf >= cached.asOf && +asOf - cached.asOf < WEIGHTS_MEMO_TTL_MS) {
    return cached.weights;
  }
  const acc = await getSourceAccuracy(prisma, asOf);
  const out: Record<string, number> = {};
  for (const a of acc) out[a.source] = a.weight;
  weightsMemo.set(prisma, { weights: out, asOf: +asOf });
  return out;
}
