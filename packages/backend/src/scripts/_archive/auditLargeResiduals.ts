// Where is the model MOST wrong? Look at the largest residuals
// (|actual - predictedMid| > 5) and group by stat + by factor labels
// to find systematic biases. If a particular factor consistently
// fires on rows where actual < predicted, the factor's calibration
// is likely too aggressive (or another factor it interacts with is).
//
// Output: top biased factors. Each row prints fires (n), avg residual
// when factor fires, avg residual when factor doesn't fire — in the
// SAME stat. Big difference = factor is biasing predictions.
//
// Also: bucketed residual histogram — confirms whether the model is
// roughly unbiased overall (mean residual ≈ 0) but wrong individually.

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient({ log: ["error"] });

interface FactorBucket {
  fires: number;
  withResidSum: number;
  withResidSqSum: number;
  withoutResidSum: number;
  withoutCount: number;
  withoutResidSqSum: number;
}

(async () => {
  const rows = await p.playerPropPrediction.findMany({
    where: { reconciledAt: { not: null }, dnp: { not: true } },
    select: {
      stat: true,
      predictedMid: true,
      actualValue: true,
      factors: true,
      playerId: true,
      gameId: true,
    },
  });
  console.log(`Reconciled rows: ${rows.length}`);

  // Per-stat residual histogram
  console.log("\n========== Per-stat residual stats ==========");
  for (const stat of ["points", "rebounds", "assists", "threes", "pra"]) {
    const subset = rows.filter((r) => r.stat === stat && r.actualValue != null);
    if (subset.length === 0) continue;
    const residuals = subset.map((r) => r.actualValue! - r.predictedMid);
    const mean = residuals.reduce((a, b) => a + b, 0) / residuals.length;
    const meanAbs = residuals.reduce((a, b) => a + Math.abs(b), 0) / residuals.length;
    const sd = Math.sqrt(
      residuals.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, residuals.length - 1),
    );
    const big = residuals.filter((r) => Math.abs(r) > 5).length;
    const veryBig = residuals.filter((r) => Math.abs(r) > 10).length;
    console.log(
      `  ${stat.padEnd(10)}: n=${subset.length}  meanResid=${mean.toFixed(2)}  meanAbsResid=${meanAbs.toFixed(2)}  sd=${sd.toFixed(2)}  |r|>5: ${big}  |r|>10: ${veryBig}`,
    );
  }

  // ---- Per-factor bias check ----
  // For every factor label that fires, compute residual when factor
  // fires vs when factor doesn't fire (within same stat).
  const buckets = new Map<string, Map<string, FactorBucket>>(); // stat → label → bucket
  for (const r of rows) {
    if (r.actualValue == null) continue;
    const resid = r.actualValue - r.predictedMid;
    const factors = Array.isArray(r.factors) ? (r.factors as Array<{ label?: string }>) : [];
    const labelsHere = new Set(factors.map((f) => f?.label ?? "").filter(Boolean));

    if (!buckets.has(r.stat)) buckets.set(r.stat, new Map());
    const byLabel = buckets.get(r.stat)!;

    // For every label that fires in ANY row of this stat, we'd need
    // to count it. So we'll do a two-pass approach:
    // Pass 1: collect all labels seen in this stat
    // Pass 2: compute fire-vs-no-fire residuals
    // Single pass: bump for every label seen here as "withResid", and
    // we'll separately count totals later.
    for (const label of labelsHere) {
      if (!byLabel.has(label)) {
        byLabel.set(label, {
          fires: 0,
          withResidSum: 0,
          withResidSqSum: 0,
          withoutResidSum: 0,
          withoutCount: 0,
          withoutResidSqSum: 0,
        });
      }
      const b = byLabel.get(label)!;
      b.fires++;
      b.withResidSum += resid;
      b.withResidSqSum += resid * resid;
    }
  }

  // Pass 2: for each stat × label, compute "without" by re-iterating.
  for (const [stat, byLabel] of buckets) {
    const statRows = rows.filter((r) => r.stat === stat && r.actualValue != null);
    for (const [label, bucket] of byLabel) {
      for (const r of statRows) {
        const factors = Array.isArray(r.factors) ? (r.factors as Array<{ label?: string }>) : [];
        const fires = factors.some((f) => f?.label === label);
        if (!fires) {
          const resid = r.actualValue! - r.predictedMid;
          bucket.withoutCount++;
          bucket.withoutResidSum += resid;
          bucket.withoutResidSqSum += resid * resid;
        }
      }
    }
  }

  // Report: rank by abs(meanResid_with - meanResid_without) where fires >= 5.
  console.log("\n========== Per-factor bias (fires ≥ 5) ==========");
  console.log("(big diff between with/without residuals = factor calibration is off)");
  const all: Array<{
    stat: string;
    label: string;
    fires: number;
    meanWith: number;
    meanWithout: number;
    diff: number;
  }> = [];
  for (const [stat, byLabel] of buckets) {
    for (const [label, b] of byLabel) {
      if (b.fires < 5) continue;
      const meanWith = b.withResidSum / b.fires;
      const meanWithout = b.withoutCount > 0 ? b.withoutResidSum / b.withoutCount : 0;
      all.push({ stat, label, fires: b.fires, meanWith, meanWithout, diff: meanWith - meanWithout });
    }
  }
  all.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  console.log(
    `${"stat".padEnd(10)} ${"label".padEnd(40)} ${"fires".padStart(5)} ${"with".padStart(7)} ${"without".padStart(8)} ${"diff".padStart(7)}`,
  );
  for (const r of all.slice(0, 25)) {
    console.log(
      `${r.stat.padEnd(10)} ${r.label.slice(0, 39).padEnd(40)} ${String(r.fires).padStart(5)} ${r.meanWith.toFixed(2).padStart(7)} ${r.meanWithout.toFixed(2).padStart(8)} ${r.diff.toFixed(2).padStart(7)}`,
    );
  }

  // ---- Look at the absolute worst rows individually ----
  console.log("\n========== Top 15 worst-predicted rows ==========");
  const enriched = rows
    .filter((r) => r.actualValue != null)
    .map((r) => ({
      ...r,
      residual: r.actualValue! - r.predictedMid,
    }))
    .sort((a, b) => Math.abs(b.residual) - Math.abs(a.residual))
    .slice(0, 15);
  for (const r of enriched) {
    const factors = Array.isArray(r.factors) ? (r.factors as Array<{ label?: string }>) : [];
    const labels = factors.map((f) => f?.label ?? "").join(", ").slice(0, 100);
    console.log(
      `  ${r.stat.padEnd(8)} pred=${r.predictedMid.toFixed(1).padStart(5)} actual=${r.actualValue!.toFixed(1).padStart(5)} resid=${r.residual.toFixed(1).padStart(6)}  factors: ${labels}`,
    );
  }

  await p.$disconnect();
})();
