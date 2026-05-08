// Factor accuracy / calibration visibility — dumps the current
// FactorCorrections map grouped by tier so you can SEE which factors
// the model has empirically learned about, which are still cold-start,
// and which have been shrunk to ≈ 0 (the model decided they don't
// correlate with outcomes).
//
// Usage:
//   npx tsx src/scripts/factorAccuracy.ts          # all factors
//   npx tsx src/scripts/factorAccuracy.ts player   # only per-player tier
//   npx tsx src/scripts/factorAccuracy.ts arch     # only per-archetype tier
//   npx tsx src/scripts/factorAccuracy.ts stat     # only per-stat-global

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getFactorCorrections } from "../services/analytics/playerPropCalibration";

(async () => {
  const filter = (process.argv[2] ?? "").toLowerCase();
  const prisma = new PrismaClient({ log: ["error"] });
  const corrections = await getFactorCorrections(prisma);
  // Resolve player IDs → names so the output is readable
  const playerKeys = Object.keys(corrections).filter((k) => k.startsWith("p:"));
  const playerIdSet = new Set(
    playerKeys
      .map((k) => k.split("::")[0].slice(2))
      .filter((id) => id.length > 5),
  );
  const playerNames = new Map<string, string>();
  if (playerIdSet.size > 0) {
    const players = await prisma.player.findMany({
      where: { id: { in: Array.from(playerIdSet) } },
      select: { id: true, firstName: true, lastName: true },
    });
    for (const p of players) {
      playerNames.set(p.id, `${p.firstName} ${p.lastName}`);
    }
  }

  type Row = {
    tier: "player" | "archetype" | "stat" | "label";
    label: string;
    stat?: string;
    scope: string;
    scale: number;
    samples: number;
    rawScale: number | null;
    hitRate: number | null;
  };
  const rows: Row[] = [];
  for (const [key, value] of Object.entries(corrections)) {
    if (key.startsWith("p:")) {
      const rest = key.slice(2);
      const [pid, stat, ...labelParts] = rest.split("::");
      rows.push({
        tier: "player",
        label: labelParts.join("::"),
        stat,
        scope: playerNames.get(pid) ?? pid.slice(0, 10),
        scale: value.scale,
        samples: value.samples,
        rawScale: value.rawScale,
        hitRate: value.hitRate ?? null,
      });
    } else if (key.startsWith("a:")) {
      const rest = key.slice(2);
      const [arch, stat, ...labelParts] = rest.split("::");
      rows.push({
        tier: "archetype",
        label: labelParts.join("::"),
        stat,
        scope: arch,
        scale: value.scale,
        samples: value.samples,
        rawScale: value.rawScale,
        hitRate: value.hitRate ?? null,
      });
    } else if (key.startsWith("*::")) {
      rows.push({
        tier: "label",
        label: key.slice(3),
        scope: "*",
        scale: value.scale,
        samples: value.samples,
        rawScale: value.rawScale,
        hitRate: value.hitRate ?? null,
      });
    } else {
      // stat::label
      const [stat, ...labelParts] = key.split("::");
      rows.push({
        tier: "stat",
        label: labelParts.join("::"),
        stat,
        scope: stat,
        scale: value.scale,
        samples: value.samples,
        rawScale: value.rawScale,
        hitRate: value.hitRate ?? null,
      });
    }
  }

  // Show the most-trusted (highest sample) buckets per tier
  const filtered = filter
    ? rows.filter(
        (r) =>
          r.tier.startsWith(filter) ||
          (filter === "stat" && r.tier === "stat"),
      )
    : rows;
  const sorted = filtered.sort((a, b) => b.samples - a.samples).slice(0, 50);
  console.log(
    `\nFactor calibration (top 50 by sample size${filter ? `, tier=${filter}` : ""}):`,
  );
  console.log(
    `  ${"tier".padEnd(10)} ${"scope".padEnd(20)} ${"stat".padEnd(10)} ${"label".padEnd(28)} ${"scale".padStart(7)} ${"samples".padStart(8)} ${"raw".padStart(7)} ${"hit%".padStart(6)}`,
  );
  for (const r of sorted) {
    // Flag legend:
    //   · cold-start (no calibration applied)
    //   ✗ de-weighted toward 0 (factor empirically doesn't correlate)
    //   ⇧ scale > 1.2 (model under-shoots; reality is bigger than predicted)
    //   ✓ scale near 1 with directional accuracy ≥ 60% (healthy signal)
    //   ⚠ scale near 1 but directional accuracy < 55% (low-confidence calibration)
    const flag =
      r.scale === 1 && r.samples < 15
        ? "·"
        : r.scale < 0.3
          ? "✗"
          : r.scale > 1.2
            ? "⇧"
            : r.hitRate != null && r.hitRate < 0.55
              ? "⚠"
              : "✓";
    console.log(
      `  ${flag} ${r.tier.padEnd(8)} ${r.scope.slice(0, 20).padEnd(20)} ${(r.stat ?? "—").padEnd(10)} ${r.label.slice(0, 28).padEnd(28)} ${r.scale.toFixed(2).padStart(7)} ${String(r.samples).padStart(8)} ${(r.rawScale != null ? r.rawScale.toFixed(2) : "—").padStart(7)} ${(r.hitRate != null ? (r.hitRate * 100).toFixed(0) + "%" : "—").padStart(6)}`,
    );
  }

  // Summary: counts per tier
  const counts = {
    player: rows.filter((r) => r.tier === "player").length,
    archetype: rows.filter((r) => r.tier === "archetype").length,
    stat: rows.filter((r) => r.tier === "stat").length,
    label: rows.filter((r) => r.tier === "label").length,
  };
  console.log(`\nTier coverage: ${JSON.stringify(counts)}`);
  await prisma.$disconnect();
})();
