// Backfill / re-stamp the `archetype` column on PlayerPropPrediction.
//
// Two modes:
//   (default)        — only tag rows where archetype IS NULL. Idempotent
//                      one-shot for the original column-add backfill.
//   --restamp-all    — walk EVERY row, re-classify with the current
//                      classifyArchetype() against fresh PlayerStats,
//                      and update only when the new tag DIFFERS from the
//                      stored value. Used to refresh archetypes after an
//                      upstream stat fix changes the classifier inputs
//                      (e.g. Q2's PlayerStats.usagePct fill, which
//                      unlocked Tier-1 archetypes that require usage
//                      gates the previous null/zero data couldn't pass).
//
// Why we re-classify here rather than at predict time: the archetype is
// stamped on each PlayerPropPrediction so the calibration aggregator can
// roll up factor accuracy per archetype historically. When the classifier
// inputs change retroactively (because the underlying PlayerStats data
// got corrected), we need to re-stamp the historical rows so the
// aggregator's archetype buckets reflect the corrected inputs. Otherwise
// every historical alpha-scorer is stuck in `role` and the aggregator
// never accumulates samples in the unlocked tiers.

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { classifyArchetypeSafe } from "../services/analytics/playerArchetype";

(async () => {
  const restampAll = process.argv.includes("--restamp-all");
  const prisma = new PrismaClient({ log: ["error"] });

  // Pre-image distribution (so the operator can compare before/after at
  // a glance in the run output).
  const beforeHist = await prisma.playerPropPrediction.groupBy({
    by: ["archetype"],
    _count: { _all: true },
  });
  console.log(`Mode: ${restampAll ? "RESTAMP-ALL" : "null-only backfill"}`);
  console.log("\nBefore — archetype distribution:");
  for (const h of beforeHist.sort((a, b) => b._count._all - a._count._all)) {
    console.log(`  ${(h.archetype ?? "<null>").padEnd(22)} ${h._count._all}`);
  }

  // Pull target rows. In null-only mode we can filter at the DB; in
  // restamp-all mode we need every row so we can compute the new tag
  // and skip the no-op writes.
  const rows = await prisma.playerPropPrediction.findMany({
    where: restampAll ? {} : { archetype: null },
    select: {
      id: true,
      playerId: true,
      position: true,
      minutesPerGame: true,
      archetype: true,
    },
  });
  console.log(
    `\nFound ${rows.length} candidate rows (${restampAll ? "all" : "archetype IS NULL"}).`,
  );
  if (rows.length === 0) {
    await prisma.$disconnect();
    return;
  }

  // Pull season-scope stats for every distinct player in one batched
  // query — far cheaper than N round-trips.
  const playerIds = Array.from(new Set(rows.map((r) => r.playerId)));
  const seasonStats = await prisma.playerStats.findMany({
    where: { playerId: { in: playerIds }, scope: "season" },
    select: {
      playerId: true,
      usagePct: true,
      minutesPerGame: true,
      threesMadePerGame: true,
      assistsPerGame: true,
    },
  });
  const statsByPlayer = new Map(seasonStats.map((s) => [s.playerId, s]));

  let updated = 0;
  let unchanged = 0;
  const transitions = new Map<string, number>();
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    await Promise.all(
      slice.map(async (row) => {
        const stats = statsByPlayer.get(row.playerId);
        const mpg = row.minutesPerGame || stats?.minutesPerGame || 0;
        const safeMpg = mpg > 0 ? mpg : 1;
        const threesPer36 = ((stats?.threesMadePerGame ?? 0) / safeMpg) * 36;
        const astPer36 = ((stats?.assistsPerGame ?? 0) / safeMpg) * 36;
        const astPct = Math.min(100, astPer36 * 5);
        const newArchetype = classifyArchetypeSafe({
          position: row.position,
          usagePct: stats?.usagePct ?? 0,
          minutesPerGame: mpg,
          threesPer36,
          astPct,
        });
        // Skip writes when the tag would be unchanged — minimizes DB
        // churn and keeps reconciliation timelines clean.
        if (newArchetype === row.archetype) {
          unchanged += 1;
          return;
        }
        await prisma.playerPropPrediction.update({
          where: { id: row.id },
          data: { archetype: newArchetype },
        });
        updated += 1;
        const key = `${row.archetype ?? "<null>"} -> ${newArchetype}`;
        transitions.set(key, (transitions.get(key) ?? 0) + 1);
      }),
    );
    if ((i + CHUNK) % 1000 < CHUNK || i + CHUNK >= rows.length) {
      console.log(
        `  processed ${Math.min(i + CHUNK, rows.length)}/${rows.length}  (updated=${updated}, unchanged=${unchanged})`,
      );
    }
  }

  console.log(`\nDone. updated=${updated}, unchanged=${unchanged}`);
  if (transitions.size > 0) {
    console.log("\nTransitions (old -> new : count):");
    for (const [k, n] of [...transitions.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k.padEnd(48)} ${n}`);
    }
  }

  const afterHist = await prisma.playerPropPrediction.groupBy({
    by: ["archetype"],
    _count: { _all: true },
  });
  console.log("\nAfter — archetype distribution:");
  for (const h of afterHist.sort((a, b) => b._count._all - a._count._all)) {
    console.log(`  ${(h.archetype ?? "<null>").padEnd(22)} ${h._count._all}`);
  }

  await prisma.$disconnect();
})();
