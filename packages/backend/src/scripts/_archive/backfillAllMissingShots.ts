// One-shot full backfill of play-by-play / shot data for every
// finished game that doesn't have shots in the DB.
//
// Why run this: the scheduler tick caps at 25 games per hour to
// avoid hammering NBA.com. With a backlog of ~50-200 missing games
// (cumulative scheduler skips, server downtime, etc), the steady-
// state catch-up takes days. Running this once clears the entire
// backlog in a single ~5-15 min batch.
//
// Safety:
//   - Idempotent: only fetches games where `_count.shots === 0`
//   - Sequential per-game, so no parallel hammer on NBA.com
//   - 250ms delay between requests to stay polite
//
// Usage:
//   npx tsx src/scripts/backfillAllMissingShots.ts
//
//   Optional env:
//     BACKFILL_SINCE=2026-01-01   only games on/after this date
//     BACKFILL_MAX=500             cap iterations (default 1000)
import dotenv from "dotenv";
// override:false so a shell-passed DATABASE_URL (prod Neon) wins over
// the local-dev .env. Without this, running this against prod required
// editing .env first — fragile. Sept 2026: aligned with the rest of
// the script suite.
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { backfillMissingPlayByPlay } from "../services/ingest/nbaPlayByPlay";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  const sinceEnv = process.env.BACKFILL_SINCE;
  const since = sinceEnv ? new Date(sinceEnv) : undefined;
  const maxGames = parseInt(process.env.BACKFILL_MAX ?? "1000", 10) || 1000;

  // Pre-count what we're about to do so the user knows what to expect
  const totalFinished = await p.game.count({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      ...(since ? { date: { gte: since } } : {}),
    },
  });
  const missingGames = await p.game.count({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      shots: { none: {} },
      ...(since ? { date: { gte: since } } : {}),
    },
  });
  console.log(`Finished games in window: ${totalFinished}`);
  console.log(`Games missing shot data:  ${missingGames}`);
  console.log(`Will attempt up to ${Math.min(maxGames, missingGames)} backfills.\n`);
  if (missingGames === 0) {
    console.log("Nothing to do.");
    await p.$disconnect();
    return;
  }

  const t0 = Date.now();
  const result = await backfillMissingPlayByPlay(p, {
    maxGames,
    since,
    logger: {
      info: (...a: unknown[]) => console.log("[info]", ...a),
      warn: (obj: unknown) => {
        const o = obj as { gameId?: string; err?: string };
        console.warn(`[warn] ${o.gameId ?? "?"}: ${o.err ?? obj}`);
      },
    },
  });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`\nBackfill done in ${elapsed}s:`);
  console.log(`  considered:    ${result.gamesConsidered}`);
  console.log(`  ingested:      ${result.gamesIngested}`);
  console.log(`  failed:        ${result.gamesFailed}`);
  console.log(`  shots written: ${result.shotsWritten}`);

  // Also report what's still missing after the run
  const stillMissing = await p.game.count({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      shots: { none: {} },
      ...(since ? { date: { gte: since } } : {}),
    },
  });
  console.log(`\nStill missing after this run: ${stillMissing}`);
  if (stillMissing > 0) {
    console.log(
      "  These are typically older games NBA.com has purged from their PBP endpoint, OR transient 5xx that may succeed on a re-run.",
    );
  }
  await p.$disconnect();
})();
