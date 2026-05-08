// Empirical strength of each existing player-prop factor: based on
// reconciled PlayerPropPrediction rows, which factors actually
// correlate with the predicted direction? Surfaces over- and
// under-weighted factors so we know where to strengthen / shrink.
//
// Method: for each (stat, factor_label) bucket, sum the predicted
// deltas and the actual residual contribution, compute empirical
// scale = sum(actual_residual) / sum(predicted_delta), and report.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient, Prisma } from "@prisma/client";

const prisma = new PrismaClient({ log: ["error"] });

interface FactorStat {
  fires: number;
  predSum: number; // sum of predicted deltas (signed)
  actSum: number; // sum of actual residuals when this factor fired
  absActSum: number; // for sanity check
}

(async () => {
  console.log("=== Factor strength audit ===\n");

  const reconciled = await prisma.playerPropPrediction.findMany({
    where: {
      actualValue: { not: null },
      dnp: { not: true },
    },
    select: {
      stat: true,
      factors: true,
      predictedMid: true,
      actualValue: true,
    },
    take: 50000,
  });
  console.log(`Reconciled prop predictions: ${reconciled.length}\n`);
  if (reconciled.length === 0) {
    console.log("No reconciled rows — nothing to audit.");
    await prisma.$disconnect();
    return;
  }

  // Aggregate by (stat, factor_label)
  const buckets = new Map<string, FactorStat>();
  for (const r of reconciled) {
    if (r.predictedMid == null || r.actualValue == null) continue;
    const factors = (r.factors as unknown as Array<{ label?: string; delta?: number }>) ?? [];
    if (!Array.isArray(factors) || factors.length === 0) continue;
    const totalPredictedDelta = factors.reduce((s, f) => s + (typeof f.delta === "number" ? f.delta : 0), 0);
    const actualResidual = r.actualValue - r.predictedMid;
    // Distribute actual residual proportionally to each factor's predicted delta
    // (so factors with bigger predicted impact get more of the responsibility)
    if (Math.abs(totalPredictedDelta) < 0.01) continue;
    for (const f of factors) {
      if (typeof f.delta !== "number" || !f.label) continue;
      const key = `${r.stat}::${f.label}`;
      const cur = buckets.get(key) ?? { fires: 0, predSum: 0, actSum: 0, absActSum: 0 };
      cur.fires++;
      cur.predSum += f.delta;
      // Distribute actual proportionally
      const share = f.delta / totalPredictedDelta;
      cur.actSum += actualResidual * share;
      cur.absActSum += Math.abs(actualResidual * share);
      buckets.set(key, cur);
    }
  }

  // Compute empirical scale per bucket (with shrinkage for thin samples)
  const SHRINK_K = 30;
  type Row = {
    stat: string;
    label: string;
    fires: number;
    avgPred: number;
    avgAct: number;
    rawScale: number;
    shrunkScale: number;
    direction: string;
  };
  const rows: Row[] = [];
  for (const [key, b] of buckets) {
    if (b.fires < 10) continue;
    const [stat, label] = key.split("::");
    const avgPred = b.predSum / b.fires;
    const avgAct = b.actSum / b.fires;
    const rawScale = avgPred !== 0 ? avgAct / avgPred : 0;
    const shrinkW = b.fires / (b.fires + SHRINK_K);
    const shrunkScale = 1 + shrinkW * (rawScale - 1);
    let direction = "✅ working";
    if (Math.abs(rawScale) < 0.2) direction = "❌ no signal";
    else if (rawScale < 0) direction = "🔴 INVERTED (predicting wrong direction)";
    else if (rawScale < 0.5) direction = "⚠ overweighted";
    else if (rawScale > 1.5) direction = "📈 underweighted";
    rows.push({
      stat,
      label,
      fires: b.fires,
      avgPred,
      avgAct,
      rawScale,
      shrunkScale,
      direction,
    });
  }
  rows.sort((a, b) => b.fires - a.fires);
  // Output: most-firing factors first
  console.log(
    `${"stat".padEnd(10)} ${"label".padEnd(40)} ${"fires".padStart(6)} ${"avgPred".padStart(8)} ${"avgAct".padStart(8)} ${"rawScale".padStart(9)} ${"shrunk".padStart(7)}  status`,
  );
  for (const r of rows.slice(0, 50)) {
    console.log(
      `${r.stat.padEnd(10)} ${r.label.padEnd(40).slice(0, 40)} ${String(r.fires).padStart(6)} ${r.avgPred.toFixed(2).padStart(8)} ${r.avgAct.toFixed(2).padStart(8)} ${r.rawScale.toFixed(2).padStart(9)} ${r.shrunkScale.toFixed(2).padStart(7)}  ${r.direction}`,
    );
  }

  // Highlights
  console.log("\n=== Highlights ===");
  const inverted = rows.filter((r) => r.rawScale < 0 && r.fires >= 50);
  const underweighted = rows.filter((r) => r.rawScale > 1.5 && r.fires >= 50);
  const overweighted = rows.filter((r) => r.rawScale > 0 && r.rawScale < 0.5 && r.fires >= 50);
  if (inverted.length > 0) {
    console.log(`\n🔴 INVERTED factors (predicting wrong direction, ≥50 fires):`);
    for (const r of inverted) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }
  if (underweighted.length > 0) {
    console.log(`\n📈 UNDERWEIGHTED factors (rawScale > 1.5, ≥50 fires):`);
    for (const r of underweighted) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }
  if (overweighted.length > 0) {
    console.log(`\n⚠ OVERWEIGHTED factors (rawScale < 0.5, ≥50 fires):`);
    for (const r of overweighted) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }
  console.log("\nNote: shrunkScale = (1 + (fires/(fires+30)) × (rawScale-1)). Calibration loop already applies this.");

  await prisma.$disconnect();
})();
