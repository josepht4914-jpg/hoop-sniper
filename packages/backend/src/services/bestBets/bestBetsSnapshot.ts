// Daily best-bets snapshot service.
//
// Why: /api/games/best-bets used to call computeBestBets() fresh on
// every request. Upstream inputs (matchupAnalysis.playerProjections,
// expert_picks scrapes every 20min, book-line ingest) mutate during
// the day, so two requests minutes apart could show DIFFERENT picks.
// Visible bug for users: refresh the page and "Tonight's best bets"
// changes. The user reported missing OKC/Lakers picks they'd seen
// earlier in the day.
//
// Now: one row per Central-time calendar day in daily_best_bet_snapshots.
// Read path checks for today's row first; falls through to live compute
// (and writes the result) only when missing. The 2pm CT email scheduler
// is the authoritative writer — it overwrites whatever the morning
// fallback wrote with the 2pm-fresh compute (more current data,
// including any injury news that landed before tip).
//
// Defensive: if the table doesn't exist yet (schema not pushed), we
// fall through to live compute and surface `schemaMissing: true` on
// the result so the route can flag it to the admin without crashing
// the public page.

import type { PrismaClient } from "@prisma/client";
import {
  computeBestBets,
  type BestBetsResult,
} from "./computeBestBets";
import { isMissingTableError } from "../util/schemaErrors";

type SnapshotSource = "scheduler" | "route-fallback" | "admin-recompute";

export interface SnapshotResult {
  result: BestBetsResult;
  source: SnapshotSource;
  // True when this came from the snapshot table (the user request
  // didn't pay the cost of a recompute). False when we live-computed
  // because no snapshot existed for today OR the table is missing.
  cached: boolean;
  // True when daily_best_bet_snapshots doesn't exist yet (schema not
  // pushed). Caller surfaces this to the admin without blowing up the
  // public page — same pattern as c85cb96 commit's defensive admin.
  schemaMissing?: boolean;
  slateDate: string;
}

interface Logger {
  info?: (...a: unknown[]) => void;
  warn?: (...a: unknown[]) => void;
  error?: (...a: unknown[]) => void;
}

// Central-time YYYY-MM-DD for the given Date. Matches the same key
// the bestBetsEmail scheduler uses, so the scheduler's write and the
// route's read agree on which day this is.
export function slateDateCT(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

// Read today's snapshot if present; otherwise compute + write + return.
// This is the route-side path. Schedulers should call writeSnapshot()
// directly with source="scheduler" to make their authoritative write
// observable in the DB.
export async function getOrComputeSnapshot(
  prisma: PrismaClient,
  opts: { logger?: Logger; now?: Date } = {},
): Promise<SnapshotResult> {
  const slateDate = slateDateCT(opts.now ?? new Date());

  try {
    const existing = await prisma.dailyBestBetSnapshot.findUnique({
      where: { slateDate },
      select: { payload: true, source: true },
    });
    if (existing) {
      return {
        result: existing.payload as unknown as BestBetsResult,
        source: existing.source as SnapshotSource,
        cached: true,
        slateDate,
      };
    }
  } catch (err) {
    if (isMissingTableError(err)) {
      // Schema not pushed. Compute live, don't try to persist, surface
      // the diagnostic on the result so admin UI can flag it.
      opts.logger?.warn?.({
        bestBetsSnapshot: "schema-missing",
        hint: "run `npx prisma db push --skip-generate` to create daily_best_bet_snapshots",
      });
      const live = await computeBestBets(prisma);
      return {
        result: live,
        source: "route-fallback",
        cached: false,
        schemaMissing: true,
        slateDate,
      };
    }
    throw err;
  }

  // No snapshot for today yet. Live-compute and write so the next
  // request reads from the snapshot. Pre-2pm-CT this is the route's
  // best-effort; the 2pm scheduler will overwrite with fresher data.
  const live = await computeBestBets(prisma);
  try {
    await prisma.dailyBestBetSnapshot.upsert({
      where: { slateDate },
      update: {
        payload: live as unknown as object,
        source: "route-fallback",
        computedAt: new Date(),
        pickCount: live.data.length,
        gameBetCount: live.gameBets.length,
      },
      create: {
        slateDate,
        payload: live as unknown as object,
        source: "route-fallback",
        pickCount: live.data.length,
        gameBetCount: live.gameBets.length,
      },
    });
    opts.logger?.info?.({
      bestBetsSnapshot: "wrote-fallback",
      slateDate,
      pickCount: live.data.length,
      gameBetCount: live.gameBets.length,
    });
  } catch (writeErr) {
    // Write failure shouldn't deny the user their picks. Log and
    // continue with live data.
    opts.logger?.error?.({
      bestBetsSnapshot: "write-failed",
      err: (writeErr as Error).message,
    });
  }
  return {
    result: live,
    source: "route-fallback",
    cached: false,
    slateDate,
  };
}

// Authoritative write path used by the 2pm CT scheduler (and the
// admin recompute endpoint). Always overwrites today's row — the
// 2pm-fresh compute is more current than whatever the morning fallback
// wrote against pre-noon NBA data.
export async function writeSnapshot(
  prisma: PrismaClient,
  source: SnapshotSource,
  opts: { logger?: Logger; now?: Date } = {},
): Promise<{ result: BestBetsResult; slateDate: string; schemaMissing?: boolean }> {
  const slateDate = slateDateCT(opts.now ?? new Date());
  const result = await computeBestBets(prisma);
  try {
    await prisma.dailyBestBetSnapshot.upsert({
      where: { slateDate },
      update: {
        payload: result as unknown as object,
        source,
        computedAt: new Date(),
        pickCount: result.data.length,
        gameBetCount: result.gameBets.length,
      },
      create: {
        slateDate,
        payload: result as unknown as object,
        source,
        pickCount: result.data.length,
        gameBetCount: result.gameBets.length,
      },
    });
    opts.logger?.info?.({
      bestBetsSnapshot: "wrote",
      slateDate,
      source,
      pickCount: result.data.length,
      gameBetCount: result.gameBets.length,
    });
    return { result, slateDate };
  } catch (err) {
    if (isMissingTableError(err)) {
      opts.logger?.warn?.({
        bestBetsSnapshot: "schema-missing-on-write",
        source,
        hint: "run `npx prisma db push --skip-generate`",
      });
      return { result, slateDate, schemaMissing: true };
    }
    throw err;
  }
}
