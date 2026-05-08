// Factor strength audit V2 — fixes the attribution bug from V1.
//
// V1 used `share = factorDelta / totalPredictedDelta`, which gives
// wrong-sign attributions when factors have mixed signs. V2 instead
// uses per-factor leave-one-out estimation:
//
//   For each row where factor F fires:
//     baseline_without_F = predictedMid - delta_F
//     residual_without_F = actualValue - baseline_without_F
//     "If F is correct, residual_without_F ≈ delta_F"
//
// We then compute:
//   mean_predicted_delta = mean(delta_F across rows where F fires)
//   mean_actual_residual = mean(residual_without_F across same rows)
//   rawScale = mean_actual_residual / mean_predicted_delta
//
// Interpretation:
//   rawScale ≈ 1.0  → factor is calibrated correctly
//   rawScale > 1.0  → factor is UNDER-firing (real effect bigger than predicted)
//   rawScale 0..1   → factor is OVER-firing (real effect smaller than predicted)
//   rawScale < 0    → factor is INVERTED (predicting wrong direction)
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: ["error"] });

(async () => {
  console.log("=== Factor strength audit V2 (leave-one-out) ===\n");

  const reconciled = await prisma.playerPropPrediction.findMany({
    where: { actualValue: { not: null }, dnp: { not: true } },
    select: {
      stat: true,
      factors: true,
      predictedMid: true,
      actualValue: true,
    },
    take: 50000,
  });
  console.log(`Reconciled prop predictions: ${reconciled.length}\n`);

  type Bucket = {
    fires: number;
    sumPred: number; // sum of delta_F
    sumActResidualWithoutF: number; // sum of (actual - (predictedMid - delta_F))
    sumResidualSquared: number; // for variance
  };
  const buckets = new Map<string, Bucket>();

  for (const r of reconciled) {
    if (r.predictedMid == null || r.actualValue == null) continue;
    const factors = (r.factors as unknown as Array<{ label?: string; delta?: number }>) ?? [];
    if (!Array.isArray(factors) || factors.length === 0) continue;
    for (const f of factors) {
      if (typeof f.delta !== "number" || !f.label || Math.abs(f.delta) < 0.01) continue;
      const key = `${r.stat}::${f.label}`;
      // Baseline if THIS factor didn't fire = predictedMid - delta_F
      const baselineWithoutF = r.predictedMid - f.delta;
      // Residual that this factor SHOULD have closed = actualValue - baselineWithoutF
      const residualWithoutF = r.actualValue - baselineWithoutF;
      const cur = buckets.get(key) ?? {
        fires: 0,
        sumPred: 0,
        sumActResidualWithoutF: 0,
        sumResidualSquared: 0,
      };
      cur.fires++;
      cur.sumPred += f.delta;
      cur.sumActResidualWithoutF += residualWithoutF;
      cur.sumResidualSquared += residualWithoutF * residualWithoutF;
      buckets.set(key, cur);
    }
  }

  type Row = {
    stat: string;
    label: string;
    fires: number;
    avgPred: number;
    avgAct: number; // average of residual_without_F (what factor SHOULD have predicted)
    rawScale: number;
    shrunkScale: number;
    direction: string;
  };
  const rows: Row[] = [];
  const SHRINK_K = 30;
  for (const [key, b] of buckets) {
    if (b.fires < 10) continue;
    const [stat, label] = key.split("::");
    const avgPred = b.sumPred / b.fires;
    const avgAct = b.sumActResidualWithoutF / b.fires;
    if (Math.abs(avgPred) < 0.05) continue; // factor's predicted delta too small to evaluate
    const rawScale = avgAct / avgPred;
    const shrinkW = b.fires / (b.fires + SHRINK_K);
    const shrunkScale = 1 + shrinkW * (rawScale - 1);
    let direction: string;
    if (rawScale < -0.2) direction = "🔴 INVERTED (predicting wrong direction)";
    else if (rawScale < 0.2) direction = "❌ no signal";
    else if (rawScale < 0.7) direction = "⚠ overweighted";
    else if (rawScale <= 1.3) direction = "✅ calibrated";
    else if (rawScale <= 2.0) direction = "📈 modestly underweighted";
    else direction = "📈📈 strongly underweighted";
    rows.push({ stat, label, fires: b.fires, avgPred, avgAct, rawScale, shrunkScale, direction });
  }
  rows.sort((a, b) => b.fires - a.fires);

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
  const inverted = rows.filter((r) => r.rawScale < -0.2 && r.fires >= 50);
  const underweighted = rows.filter((r) => r.rawScale > 2.0 && r.fires >= 50);
  const overweighted = rows.filter((r) => r.rawScale > 0.2 && r.rawScale < 0.7 && r.fires >= 50);
  const noSignal = rows.filter((r) => Math.abs(r.rawScale) < 0.2 && r.fires >= 50);
  if (inverted.length > 0) {
    console.log(`\n🔴 INVERTED factors (≥50 fires):`);
    for (const r of inverted) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }
  if (noSignal.length > 0) {
    console.log(`\n❌ NO-SIGNAL factors (≥50 fires) — predicted delta isn't moving the needle:`);
    for (const r of noSignal) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }
  if (underweighted.length > 0) {
    console.log(`\n📈 STRONGLY UNDERWEIGHTED factors (≥50 fires):`);
    for (const r of underweighted) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }
  if (overweighted.length > 0) {
    console.log(`\n⚠ OVERWEIGHTED factors (≥50 fires):`);
    for (const r of overweighted) console.log(`  ${r.stat} / ${r.label}: rawScale=${r.rawScale.toFixed(2)} (${r.fires} fires)`);
  }

  await prisma.$disconnect();
})();
