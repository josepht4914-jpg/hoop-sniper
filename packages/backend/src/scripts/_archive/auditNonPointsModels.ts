// One-shot diagnostic: audit non-points sub-models for overfitting/underfitting.
// Reports per-stat sample size, bias, MAE, hit rate, factor coverage, and
// scale calibration entries.

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getFactorCorrections } from "../services/analytics/playerPropCalibration";

interface FactorRow {
  label?: string;
  delta?: number;
}

(async () => {
  const fs = await import("fs");
  let raw = fs.readFileSync("../../deploy/.azure-state.json", "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const NEON = JSON.parse(raw).databaseUrl;
  const p = new PrismaClient({ datasourceUrl: NEON });

  const STATS = ["points", "rebounds", "assists", "threes", "pra"] as const;

  // ----- A. Sample sizes / bias / MAE / hit rate -----------------------------
  console.log("\n========== PER-STAT RECONCILED SUMMARY ==========");
  for (const stat of STATS) {
    const rows = await p.playerPropPrediction.findMany({
      where: {
        stat,
        reconciledAt: { not: null },
        actualValue: { not: null },
        dnp: { not: true },
      },
      select: {
        predictedMid: true,
        predictedLow: true,
        predictedHigh: true,
        baseline: true,
        leaning: true,
        bookLine: true,
        actualValue: true,
        hitOver: true,
        factors: true,
      },
    });
    const n = rows.length;
    if (n === 0) {
      console.log(`\n[${stat}] N=0 reconciled rows`);
      continue;
    }
    const residuals = rows.map((r) => r.predictedMid - (r.actualValue ?? 0));
    const meanBias = residuals.reduce((s, v) => s + v, 0) / n;
    const mae = residuals.reduce((s, v) => s + Math.abs(v), 0) / n;
    const variance =
      residuals.reduce((s, v) => s + (v - meanBias) * (v - meanBias), 0) / n;
    const sd = Math.sqrt(variance);

    // Hit rate when leaning != neutral
    const leaned = rows.filter((r) => r.leaning !== "neutral" && r.hitOver != null);
    const hits = leaned.filter((r) => {
      if (r.leaning === "over") return r.hitOver === true;
      if (r.leaning === "under") return r.hitOver === false;
      return false;
    }).length;
    const hitRate = leaned.length > 0 ? hits / leaned.length : null;

    // Coverage of the band
    const inBand = rows.filter(
      (r) =>
        (r.actualValue ?? 0) >= r.predictedLow &&
        (r.actualValue ?? 0) <= r.predictedHigh,
    ).length;
    const bandCov = inBand / n;
    const bandWidth =
      rows.reduce((s, r) => s + (r.predictedHigh - r.predictedLow), 0) / n;

    // Beta slope: actual = a + b * predicted
    const meanPred = rows.reduce((s, r) => s + r.predictedMid, 0) / n;
    const meanAct = rows.reduce((s, r) => s + (r.actualValue ?? 0), 0) / n;
    let num = 0;
    let den = 0;
    for (const r of rows) {
      num += (r.predictedMid - meanPred) * ((r.actualValue ?? 0) - meanAct);
      den += (r.predictedMid - meanPred) * (r.predictedMid - meanPred);
    }
    const beta = den > 0 ? num / den : null;

    console.log(`\n[${stat}] N=${n}`);
    console.log(
      `  meanPred=${meanPred.toFixed(2)} meanAct=${meanAct.toFixed(2)} bias(pred-act)=${meanBias.toFixed(2)} MAE=${mae.toFixed(2)} sd(res)=${sd.toFixed(2)}`,
    );
    console.log(
      `  beta(slope)=${beta != null ? beta.toFixed(3) : "NA"} bandCov=${(bandCov * 100).toFixed(0)}% avgBandWidth=${bandWidth.toFixed(2)}`,
    );
    console.log(
      `  leaning!=neutral: ${leaned.length} rows, hits=${hits}, hitRate=${hitRate != null ? (hitRate * 100).toFixed(1) + "%" : "NA"}`,
    );

    // ---- Factor coverage ------------------------------------------------
    const factorCount: Record<string, number> = {};
    const factorSumDelta: Record<string, number> = {};
    let totalRowsWithFactors = 0;
    for (const r of rows) {
      const facs = (r.factors as FactorRow[] | null) ?? [];
      if (facs.length === 0) continue;
      totalRowsWithFactors++;
      for (const f of facs) {
        if (!f.label) continue;
        // Strip PRA prefix ("Points · ", etc.) to count base label
        const base = f.label.replace(/^(Points|Rebounds|Assists|Threes|PRA) · /, "");
        factorCount[base] = (factorCount[base] ?? 0) + 1;
        factorSumDelta[base] = (factorSumDelta[base] ?? 0) + (f.delta ?? 0);
      }
    }
    console.log(`  rowsWithFactors=${totalRowsWithFactors}`);
    const factorEntries = Object.entries(factorCount).sort((a, b) => b[1] - a[1]);
    if (factorEntries.length > 0) {
      console.log(`  Factor fires (top 25):`);
      for (const [label, count] of factorEntries.slice(0, 25)) {
        const avgDelta = factorSumDelta[label] / count;
        console.log(
          `    ${count.toString().padStart(4)}x  avgDelta=${avgDelta >= 0 ? "+" : ""}${avgDelta.toFixed(3).padStart(7)}  ${label}`,
        );
      }
    }
  }

  // ----- C. Calibration scales by stat --------------------------------------
  console.log("\n\n========== CALIBRATION SCALES BY STAT ==========");
  const corr = await getFactorCorrections(p);
  const flat = corr as unknown as Record<
    string,
    { scale?: number; samples?: number; rawScale?: number | null; hitRate?: number | null }
  >;
  const allKeys = Object.keys(flat);
  console.log(`Total calibration keys: ${allKeys.length}`);

  for (const stat of STATS) {
    // Stat-tier keys are formatted as `stat::FactorLabel`
    const statKeys = allKeys.filter((k) => k.startsWith(`${stat}::`));
    const peggedHigh = statKeys.filter(
      (k) => (flat[k].scale ?? 1) >= 1.95,
    ).length;
    const peggedLow = statKeys.filter((k) => (flat[k].scale ?? 1) <= 0.05).length;
    const totalSamples = statKeys.reduce((s, k) => s + (flat[k].samples ?? 0), 0);
    console.log(
      `\n[${stat}] keys=${statKeys.length} totalSamples=${totalSamples} peggedScale2=${peggedHigh} peggedScale0=${peggedLow}`,
    );
    // Sort by samples desc
    const sorted = statKeys
      .map((k) => ({
        k,
        scale: flat[k].scale ?? 1,
        samples: flat[k].samples ?? 0,
        raw: flat[k].rawScale,
        hit: flat[k].hitRate,
      }))
      .sort((a, b) => b.samples - a.samples);
    for (const e of sorted.slice(0, 18)) {
      console.log(
        `  scale=${e.scale.toFixed(3)} raw=${e.raw == null ? "null" : e.raw.toFixed(3)} hit=${e.hit == null ? "NA" : (e.hit * 100).toFixed(0) + "%"} n=${e.samples.toString().padStart(4)}  ${e.k.replace(`${stat}::`, "")}`,
      );
    }
  }

  // ----- B. PRA sum-vs-component sanity check -------------------------------
  console.log("\n\n========== PRA COMPOSITION SANITY ==========");
  // For each (gameId, playerId) where we have rows for points/reb/ast/pra,
  // compare PRA mid vs sum-of-components, and PRA bandwidth vs sum-of-bandwidths.
  const allPraGames = await p.playerPropPrediction.findMany({
    where: { stat: "pra", reconciledAt: { not: null }, actualValue: { not: null } },
    select: {
      gameId: true,
      playerId: true,
      predictedMid: true,
      predictedLow: true,
      predictedHigh: true,
      actualValue: true,
    },
    take: 600,
  });
  let cmpN = 0;
  let cmpAbsDiff = 0;
  let cmpBandWidth = 0;
  let cmpComponentBandSum = 0;
  let cmpEmpiricalSd = 0;
  const praResiduals: number[] = [];
  for (const pra of allPraGames) {
    const comps = await p.playerPropPrediction.findMany({
      where: {
        gameId: pra.gameId,
        playerId: pra.playerId,
        stat: { in: ["points", "rebounds", "assists"] },
      },
      select: { stat: true, predictedMid: true, predictedLow: true, predictedHigh: true, actualValue: true },
    });
    const pts = comps.find((c) => c.stat === "points");
    const reb = comps.find((c) => c.stat === "rebounds");
    const ast = comps.find((c) => c.stat === "assists");
    if (!pts || !reb || !ast) continue;
    cmpN++;
    const sumMid = pts.predictedMid + reb.predictedMid + ast.predictedMid;
    cmpAbsDiff += Math.abs(pra.predictedMid - sumMid);
    cmpBandWidth += pra.predictedHigh - pra.predictedLow;
    cmpComponentBandSum +=
      (pts.predictedHigh - pts.predictedLow) +
      (reb.predictedHigh - reb.predictedLow) +
      (ast.predictedHigh - ast.predictedLow);
    praResiduals.push(pra.predictedMid - (pra.actualValue ?? 0));
  }
  if (cmpN > 0) {
    console.log(`PRA-component comparison: N=${cmpN}`);
    console.log(`  Avg |PRA.mid - sum(components.mid)| = ${(cmpAbsDiff / cmpN).toFixed(3)}`);
    console.log(`  Avg PRA bandwidth = ${(cmpBandWidth / cmpN).toFixed(2)}`);
    console.log(`  Avg sum(component bandwidths) = ${(cmpComponentBandSum / cmpN).toFixed(2)}`);
    console.log(`  PRA bandwidth / componentBandSum = ${((cmpBandWidth / cmpComponentBandSum) * 100).toFixed(1)}%`);
    // Empirical sd of PRA residuals
    const mu = praResiduals.reduce((s, v) => s + v, 0) / praResiduals.length;
    const v =
      praResiduals.reduce((s, v) => s + (v - mu) * (v - mu), 0) / praResiduals.length;
    console.log(`  Empirical sd(PRA pred - actual) = ${Math.sqrt(v).toFixed(2)}`);
  }

  // ----- D. Threes empirical sigma ------------------------------------------
  console.log("\n\n========== THREES EMPIRICAL SIGMA CHECK ==========");
  const threes = await p.playerPropPrediction.findMany({
    where: { stat: "threes", reconciledAt: { not: null }, actualValue: { not: null }, dnp: { not: true } },
    select: { predictedMid: true, predictedLow: true, predictedHigh: true, baseline: true, actualValue: true },
  });
  if (threes.length > 0) {
    const residuals = threes.map((r) => (r.actualValue ?? 0) - r.predictedMid);
    const mu = residuals.reduce((s, v) => s + v, 0) / residuals.length;
    const v =
      residuals.reduce((s, v) => s + (v - mu) * (v - mu), 0) / residuals.length;
    const empiricalSd = Math.sqrt(v);
    const avgBaseline = threes.reduce((s, r) => s + r.baseline, 0) / threes.length;
    const expectedSd = avgBaseline * 0.55;
    const avgBandHalfWidth =
      threes.reduce((s, r) => s + (r.predictedHigh - r.predictedLow), 0) / (2 * threes.length);
    console.log(`N=${threes.length} avgBaseline=${avgBaseline.toFixed(2)}`);
    console.log(`  empirical sd(actual - pred) = ${empiricalSd.toFixed(3)}`);
    console.log(`  model sigma (baselineSigmaShare 0.55 * baseline) = ${expectedSd.toFixed(3)}`);
    console.log(`  empirical / model sigma = ${(empiricalSd / expectedSd).toFixed(3)}`);
    console.log(`  avg half-bandwidth = ${avgBandHalfWidth.toFixed(3)}`);
  }

  await p.$disconnect();
})();
