// Season-wide backfill for PlayerGameLog. Walks the 2025-26 NBA
// season in 10-day chunks so each NBA.com leaguegamelog request
// stays under their effective timeout (the endpoint reliably 408s on
// 30+ day windows). Each chunk retries up to 3 times before moving
// on. Idempotent — re-running just upserts existing rows so it's
// safe to run repeatedly until coverage reaches 100%.
//
// The underlying ingestPlayerGameLogs already loops over season types
// ("Regular Season", "PlayIn", "Playoffs"), so playoff games are
// included automatically — we just need the date range.
//
// Run: npx tsx src/scripts/backfillSeasonGameLogs.ts [seasonStart=2025-10-21]

import prisma from "../db";
import { ingestPlayerGameLogs } from "../services/ingest/nbaPlayerGameLogs";

const CHUNK_DAYS = 10;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 4_000;

async function main(): Promise<void> {
  // 2025-26 NBA regular season tipped 2025-10-21. Pull the season
  // start from argv if the user wants a different window (e.g. to
  // backfill just 2024-25). End date is "now" so playoff games we
  // already have through the end of April are included.
  const seasonStartArg = process.argv[2] ?? "2025-10-01";
  const seasonStart = new Date(`${seasonStartArg}T00:00:00Z`);
  if (!Number.isFinite(seasonStart.getTime())) {
    console.error(`Bad seasonStart: ${seasonStartArg}`);
    process.exit(1);
  }
  const seasonEnd = new Date();

  console.log(
    `Backfilling player game logs from ${seasonStart.toISOString().slice(0, 10)} to ${seasonEnd.toISOString().slice(0, 10)}`,
  );
  console.log(`Chunk size: ${CHUNK_DAYS} days, max retries per chunk: ${MAX_RETRIES}`);

  const chunkMs = CHUNK_DAYS * 86_400_000;
  let cursor = seasonStart.getTime();
  let totalRows = 0;
  let failedChunks = 0;
  let chunkIndex = 0;
  while (cursor < seasonEnd.getTime()) {
    chunkIndex++;
    const chunkFrom = new Date(cursor);
    const chunkTo = new Date(Math.min(cursor + chunkMs - 86_400_000, seasonEnd.getTime()));

    let success = false;
    let lastErrors: string[] = [];
    let chunkRows = 0;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await ingestPlayerGameLogs({
          dateFrom: chunkFrom,
          dateTo: chunkTo,
        });
        chunkRows = res.rowsWritten;
        lastErrors = res.errors;
        // Fix (May 2026 review): the prior `chunkRows > 0 || errors.length
        // === 0` gate let a chunk that fetched ALL Regular-Season rows
        // but lost the Playoffs bucket to a transient 503 declare itself
        // "success" — playoffs were silently dropped and never retried.
        // New gate: a chunk is success only when EVERY seasonType either
        // returned rows OR returned a 4xx (deterministic, not retriable).
        // Any seasonType with `failed: true` (transient timeout/5xx/parse)
        // forces a retry of the whole chunk.
        const buckets = res.buckets ?? {};
        const transientFailures = Object.entries(buckets).filter(([, b]) => b.failed);
        if (transientFailures.length === 0) {
          success = true;
          break;
        }
        if (attempt < MAX_RETRIES) {
          const reasons = transientFailures.map(([k, b]) => `${k}:${b.reason ?? "?"}`).join(",");
          console.log(`  attempt ${attempt} had transient bucket failures [${reasons}], retrying after ${RETRY_DELAY_MS}ms`);
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
          continue;
        }
        if (chunkRows > 0 || res.errors.length === 0) {
          success = true;
          break;
        }
        if (attempt < MAX_RETRIES) {
          console.log(`  attempt ${attempt} returned 0 rows with errors, retrying after ${RETRY_DELAY_MS}ms`);
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        }
      } catch (err) {
        lastErrors = [(err as Error).message];
        if (attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        }
      }
    }
    const fromStr = chunkFrom.toISOString().slice(0, 10);
    const toStr = chunkTo.toISOString().slice(0, 10);
    if (success) {
      totalRows += chunkRows;
      console.log(
        `  [${String(chunkIndex).padStart(2, "0")}] ${fromStr} → ${toStr}: ${chunkRows} rows${lastErrors.length ? ` (warnings: ${lastErrors.length})` : ""}`,
      );
    } else {
      failedChunks++;
      console.warn(
        `  [${String(chunkIndex).padStart(2, "0")}] ${fromStr} → ${toStr}: FAILED after ${MAX_RETRIES} attempts (${lastErrors.join("; ")})`,
      );
    }

    cursor += chunkMs;
    // Brief pause between chunks so we're not hammering NBA.com.
    await new Promise((r) => setTimeout(r, 1_000));
  }

  console.log(`\nDone. Total rows written: ${totalRows}. Failed chunks: ${failedChunks}.`);

  // Final coverage check.
  const total = await prisma.playerGameLog.count();
  const withExtended = await prisma.playerGameLog.count({ where: { steals: { not: null } } });
  console.log(`Coverage: ${withExtended}/${total} (${((withExtended / total) * 100).toFixed(1)}%) have extended box-score fields.`);
}

main()
  .catch((e) => {
    console.error("Backfill failed:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
