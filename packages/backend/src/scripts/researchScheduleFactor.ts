// Empirical check: which schedule-density factor (3-in-4 vs 4-in-6)
// actually correlates with under-performance in Hoop Sniper's reconciled
// data? Goal: validate or contradict the literature's recommendation
// to keep 4-in-6 and drop 3-in-4.
//
// Methodology:
//   1. Pull every reconciled PlayerPropPrediction with actual + factors
//   2. For each row, derive the FACTOR LABELS that fired
//   3. Bucket residual = actual - predictedMid
//   4. Compare residual stats for:
//      a. Rows where ONLY 3-in-4 fired
//      b. Rows where ONLY 4-in-6 fired
//      c. Rows where BOTH fired
//      d. Rows where NEITHER fired (control)
//   5. Compare against B2B (separate signal)
//
// What we're answering:
//   - Do these factors actually predict the suppression they claim?
//   - Is there overlap (rows where both fire) that double-counts?
//   - Which is the cleaner signal in our data?

import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

interface FactorEntry {
  label: string;
  delta: number;
}

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const rows = await p.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      actualValue: { not: null },
      dnp: false, // safe — reconciled rows have dnp set explicitly
      stat: { in: ["points", "pra"] }, // these are where the schedule factors apply
    },
    select: {
      stat: true,
      predictedMid: true,
      actualValue: true,
      factors: true,
      baseline: true,
    },
  });
  console.log(`Reconciled (points + pra) rows: ${rows.length}\n`);

  // Bucketing
  const buckets = {
    only3in4: [] as number[],
    only4in6: [] as number[],
    both: [] as number[],
    onlyB2b: [] as number[],
    none: [] as number[],
    b2bAnd4in6: [] as number[],
  };
  // Also collect the actual predicted-deltas for the factors so we can
  // compute calibration scale = actualResidual / predictedDelta
  const predictedDeltas = {
    "3-in-4": [] as number[],
    "4-in-6": [] as number[],
    "B2B": [] as number[],
  };
  const actualResiduals = {
    "3-in-4": [] as number[],
    "4-in-6": [] as number[],
    "B2B": [] as number[],
  };

  for (const r of rows) {
    if (r.actualValue == null) continue;
    const factors = Array.isArray(r.factors) ? (r.factors as unknown as FactorEntry[]) : [];
    const labels = factors.map((f) => f.label ?? "");
    const has3in4 = labels.some((l) => l.includes("3-in-4"));
    const has4in6 = labels.some((l) => l.includes("4-in-6"));
    const hasB2b = labels.some((l) => l === "Back-to-back" || l.includes("Back-to-back"));
    const resid = r.actualValue - r.predictedMid;

    if (has3in4 && has4in6) buckets.both.push(resid);
    else if (has3in4) buckets.only3in4.push(resid);
    else if (has4in6) buckets.only4in6.push(resid);
    else if (hasB2b) buckets.onlyB2b.push(resid);
    else buckets.none.push(resid);

    if (hasB2b && has4in6) buckets.b2bAnd4in6.push(resid);

    // Per-factor predicted vs actual residual for calibration
    for (const f of factors) {
      const lbl = f.label ?? "";
      if (lbl.includes("3-in-4")) {
        predictedDeltas["3-in-4"].push(f.delta);
        actualResiduals["3-in-4"].push(resid);
      }
      if (lbl.includes("4-in-6")) {
        predictedDeltas["4-in-6"].push(f.delta);
        actualResiduals["4-in-6"].push(resid);
      }
      if (lbl === "Back-to-back") {
        predictedDeltas["B2B"].push(f.delta);
        actualResiduals["B2B"].push(resid);
      }
    }
  }

  function summary(arr: number[]): string {
    if (arr.length === 0) return "n=0";
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const variance =
      arr.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, arr.length - 1);
    const sd = Math.sqrt(variance);
    const se = arr.length > 1 ? sd / Math.sqrt(arr.length) : 0;
    return `n=${arr.length.toString().padStart(4)}  mean=${mean.toFixed(2).padStart(6)}  sd=${sd.toFixed(2).padStart(5)}  se=${se.toFixed(2)}`;
  }

  console.log("=== RESIDUAL BUCKETS (actual − predicted) ===");
  console.log(`  Only 3-in-4 fires        ${summary(buckets.only3in4)}`);
  console.log(`  Only 4-in-6 fires        ${summary(buckets.only4in6)}`);
  console.log(`  Both 3-in-4 + 4-in-6     ${summary(buckets.both)}`);
  console.log(`  Only B2B (no density)    ${summary(buckets.onlyB2b)}`);
  console.log(`  B2B + 4-in-6 stacked     ${summary(buckets.b2bAnd4in6)}`);
  console.log(`  Neither (control)        ${summary(buckets.none)}`);

  console.log("\n=== CALIBRATION SCALE (factor predicted vs actual residual) ===");
  console.log(`We applied delta D for each fire. If actual residual = D, scale = 1 (correctly calibrated).`);
  console.log(`If actual residual ≠ D in same direction, scale = actual/D (often <1 = factor too aggressive).\n`);
  for (const factor of ["3-in-4", "4-in-6", "B2B"] as const) {
    const preds = predictedDeltas[factor];
    const acts = actualResiduals[factor];
    if (preds.length === 0) {
      console.log(`  ${factor.padEnd(8)}  n=0`);
      continue;
    }
    const meanPred = preds.reduce((a, b) => a + b, 0) / preds.length;
    const meanAct = acts.reduce((a, b) => a + b, 0) / acts.length;
    const rawScale = Math.abs(meanPred) > 0.01 ? meanAct / meanPred : NaN;
    console.log(
      `  ${factor.padEnd(8)}  fires=${preds.length.toString().padStart(4)}  predDelta=${meanPred.toFixed(3).padStart(7)}  actResid=${meanAct.toFixed(3).padStart(7)}  rawScale=${rawScale.toFixed(2).padStart(5)}`,
    );
  }

  console.log("\n=== INTERPRETATION ===");
  const oh34 = buckets.only3in4;
  const oh46 = buckets.only4in6;
  const ohBoth = buckets.both;
  const ohNone = buckets.none;
  if (oh34.length > 0 && oh46.length > 0) {
    const m34 = oh34.reduce((a, b) => a + b, 0) / oh34.length;
    const m46 = oh46.reduce((a, b) => a + b, 0) / oh46.length;
    const mNone = ohNone.length > 0 ? ohNone.reduce((a, b) => a + b, 0) / ohNone.length : 0;
    const effect34 = m34 - mNone;
    const effect46 = m46 - mNone;
    console.log(`Effect (vs neither factor):`);
    console.log(`  3-in-4 alone: ${effect34.toFixed(2)} PPG of unexplained residual`);
    console.log(`  4-in-6 alone: ${effect46.toFixed(2)} PPG of unexplained residual`);
    if (ohBoth.length > 0) {
      const mBoth = ohBoth.reduce((a, b) => a + b, 0) / ohBoth.length;
      const effectBoth = mBoth - mNone;
      console.log(`  Both stacked: ${effectBoth.toFixed(2)} PPG`);
      const additive = effect34 + effect46;
      console.log(`  Additive expected if independent: ${additive.toFixed(2)} PPG`);
      const overlap = additive - effectBoth;
      console.log(`  Overlap (positive = double-count): ${overlap.toFixed(2)} PPG`);
    }
  }

  await p.$disconnect();
})();
