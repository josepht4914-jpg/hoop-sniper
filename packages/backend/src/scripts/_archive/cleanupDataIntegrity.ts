// One-shot cleanup for data-integrity issues surfaced by the May 2026
// multi-agent audit. Cleanups are SQL-light and Prisma-driven so we
// can dry-run + commit per group.
//
// What it cleans:
//   1. PlayerPropPrediction rows whose factors JSON contains
//      "Closeout opportunity" / "Elimination game" (factor removed) or
//      "Heating up" on points/PRA stats (asymmetric suppression).
//      Strips the offending entries; keeps the row.
//   2. PlayerPropPrediction rows with negative predicted_low / mid /
//      high values. Floors to 0 (NBA counting stats can never be neg).
//   3. InjuryReport rows with status='active' (custom value invented by
//      ingest, not in the documented enum). Normalizes to 'available'.
//   4. InjuryReport same-player same-day duplicates (e.g., Franz Wagner
//      had 13 conflicting rows on 2026-04-30). Keeps the latest report.
//   5. TeammateOutEffect / OpponentPresenceEffect rows with negative
//      `withoutMean` / `withMean` — these are post-shrinkage adjusted
//      means and small negatives are mathematically possible, but
//      semantically confusing. Floor to 0.
//
// Safety: each cleanup is wrapped in a count-only dry-run first.
// Pass `--apply` to actually execute. Without it, prints the row counts
// that WOULD be touched.
//
// Usage:
//   npx tsx src/scripts/cleanupDataIntegrity.ts          # dry-run
//   npx tsx src/scripts/cleanupDataIntegrity.ts --apply  # commit

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient, Prisma } from "@prisma/client";

const APPLY = process.argv.includes("--apply");

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log(`\n=== cleanup ${APPLY ? "APPLY MODE" : "DRY RUN"} ===\n`);

  // ---- 1. Strip deprecated factor labels from PlayerPropPrediction ----
  console.log("[1] Strip deprecated factor labels");
  const allPredictions = await p.playerPropPrediction.findMany({
    where: {
      factors: { not: Prisma.JsonNull },
    },
    select: { id: true, stat: true, factors: true },
  });
  const SUPPRESSED_ALL = new Set(["Closeout opportunity", "Elimination game"]);
  const SUPPRESSED_ON_POINTS = new Set(["Heating up"]);
  // Sub-stat prefix used in PRA props ("Points · Closeout opportunity"
  // etc.). Earlier audit only matched bare labels — found in the May
  // 2026 residual analysis 21 of 25 worst-residual rows still carried
  // prefixed deprecated labels. Strip prefix before checking the set.
  const stripStatPrefix = (label: string): string => {
    const m = /^(Points|Rebounds|Assists|Threes)\s*·\s*(.+)$/.exec(label);
    return m ? m[2] : label;
  };
  let touched1 = 0;
  let stripped1 = 0;
  const updates1: Array<{ id: string; factors: Prisma.InputJsonValue }> = [];
  for (const r of allPredictions) {
    if (!Array.isArray(r.factors)) continue;
    const factors = r.factors as Array<{ label?: string }>;
    const filtered = factors.filter((f) => {
      const rawLabel = f?.label ?? "";
      const baseLabel = stripStatPrefix(rawLabel);
      if (SUPPRESSED_ALL.has(baseLabel)) return false;
      if ((r.stat === "points" || r.stat === "pra") && SUPPRESSED_ON_POINTS.has(baseLabel)) return false;
      return true;
    });
    if (filtered.length !== factors.length) {
      touched1++;
      stripped1 += factors.length - filtered.length;
      updates1.push({ id: r.id, factors: filtered as unknown as Prisma.InputJsonValue });
    }
  }
  console.log(`    ${touched1} rows would have ${stripped1} factor entries stripped`);
  if (APPLY && updates1.length > 0) {
    for (const u of updates1) {
      await p.playerPropPrediction.update({
        where: { id: u.id },
        data: { factors: u.factors },
      });
    }
    console.log(`    APPLIED.`);
  }

  // ---- 2. Floor negative predicted values ----
  console.log("\n[2] Floor negative predicted_low / mid / high");
  const negs = await p.playerPropPrediction.findMany({
    where: {
      OR: [
        { predictedLow: { lt: 0 } },
        { predictedMid: { lt: 0 } },
        { predictedHigh: { lt: 0 } },
      ],
    },
    select: { id: true, predictedLow: true, predictedMid: true, predictedHigh: true, stat: true },
  });
  console.log(`    ${negs.length} rows have negative predicted values`);
  if (APPLY && negs.length > 0) {
    for (const r of negs) {
      const lo = Math.max(0, r.predictedLow);
      const mid = Math.max(lo, r.predictedMid);
      const hi = Math.max(mid, r.predictedHigh);
      await p.playerPropPrediction.update({
        where: { id: r.id },
        data: { predictedLow: lo, predictedMid: mid, predictedHigh: hi },
      });
    }
    console.log(`    APPLIED.`);
  }

  // ---- 3. Normalize injury 'active' status ----
  console.log("\n[3] Normalize InjuryReport status='active' → 'available'");
  const activeRows = await p.injuryReport.count({ where: { status: "active" } });
  console.log(`    ${activeRows} rows have status='active'`);
  if (APPLY && activeRows > 0) {
    const u = await p.injuryReport.updateMany({
      where: { status: "active" },
      data: { status: "available" },
    });
    console.log(`    APPLIED. ${u.count} rows normalized.`);
  }

  // ---- 4. Dedupe same-player same-day InjuryReport rows ----
  console.log("\n[4] Dedupe same-player same-day InjuryReport (keep latest)");
  // Find player_ids with >1 row on the same calendar day
  const dups = (await p.$queryRaw<Array<{ player_id: string; day: Date; cnt: bigint }>>`
    SELECT player_id, DATE(reported_at) as day, COUNT(*) as cnt
    FROM injury_reports
    GROUP BY player_id, DATE(reported_at)
    HAVING COUNT(*) > 1
  `).map((r) => ({ playerId: r.player_id, day: r.day, count: Number(r.cnt) }));
  console.log(`    ${dups.length} (player, day) combos with >1 row`);
  let toDelete = 0;
  if (dups.length > 0) {
    for (const d of dups) {
      const dayStart = new Date(d.day);
      dayStart.setUTCHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const rows = await p.injuryReport.findMany({
        where: {
          playerId: d.playerId,
          reportedAt: { gte: dayStart, lt: dayEnd },
        },
        orderBy: { reportedAt: "desc" },
      });
      // Keep first (most recent), delete the rest
      const ids = rows.slice(1).map((r) => r.id);
      toDelete += ids.length;
      if (APPLY && ids.length > 0) {
        await p.injuryReport.deleteMany({ where: { id: { in: ids } } });
      }
    }
  }
  console.log(`    ${toDelete} duplicate rows ${APPLY ? "DELETED" : "would be deleted"}`);

  // ---- 5. Floor negative adjusted means in TeammateOut / OpponentPresence ----
  console.log("\n[5] Floor negative withoutMean / withMean (post-shrinkage adjusted means)");
  const negToe = await p.teammateOutEffect.findMany({
    where: { withoutMean: { lt: 0 } },
    select: { id: true, withoutMean: true },
  });
  const negOpe = await p.opponentPresenceEffect.findMany({
    where: { withMean: { lt: 0 } },
    select: { id: true, withMean: true },
  });
  console.log(`    TeammateOutEffect: ${negToe.length} rows with negative withoutMean`);
  console.log(`    OpponentPresenceEffect: ${negOpe.length} rows with negative withMean`);
  if (APPLY) {
    if (negToe.length > 0) {
      await p.teammateOutEffect.updateMany({
        where: { id: { in: negToe.map((r) => r.id) } },
        data: { withoutMean: 0 },
      });
    }
    if (negOpe.length > 0) {
      await p.opponentPresenceEffect.updateMany({
        where: { id: { in: negOpe.map((r) => r.id) } },
        data: { withMean: 0 },
      });
    }
    console.log(`    APPLIED.`);
  }

  // ---- 6. Force MatchupAnalysis re-cache where stale vs PPP ----
  console.log("\n[6] Invalidate stale MatchupAnalysis blobs (predicted_at > generated_at)");
  const staleMa = (await p.$queryRaw<Array<{ game_id: string }>>`
    SELECT DISTINCT ma.game_id
    FROM matchup_analyses ma
    JOIN player_prop_predictions ppp ON ppp.game_id = ma.game_id
    WHERE ppp.predicted_at > ma.generated_at
  `).map((r) => r.game_id);
  console.log(`    ${staleMa.length} MatchupAnalysis rows are stale vs PPP`);
  if (APPLY && staleMa.length > 0) {
    const u = await p.matchupAnalysis.deleteMany({
      where: { gameId: { in: staleMa } },
    });
    console.log(`    APPLIED. ${u.count} MatchupAnalysis rows deleted (will regenerate on next read).`);
  }

  console.log("\n=== cleanup done ===");
  if (!APPLY) {
    console.log("Dry-run only. Re-run with --apply to commit.");
  }
  await p.$disconnect();
})();
