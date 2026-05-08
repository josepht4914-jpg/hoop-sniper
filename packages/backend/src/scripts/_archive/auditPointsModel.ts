// One-shot audit: empirical signals for the Player Points sub-model.
// Pulls reconciled rows from PlayerPropPrediction and reports on:
//   - sample sizes overall + per archetype
//   - bias / hit rate
//   - per-(player,factor) tier coverage
//   - calibration scale distributions
//   - factor-fire counts and which factors most often co-fire

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getFactorCorrections } from "../services/analytics/playerPropCalibration";

interface FactorEntry {
  label: string;
  delta: number;
}

(async () => {
  const fs = await import("fs");
  let raw = fs.readFileSync("../../deploy/.azure-state.json", "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const NEON = JSON.parse(raw).databaseUrl;
  const p = new PrismaClient({ datasourceUrl: NEON });

  // ───────── A. Total reconciled points rows + bias ─────────
  const reconciled = await p.playerPropPrediction.findMany({
    where: { stat: "points", actualValue: { not: null }, dnp: false },
    select: {
      playerId: true,
      predictedMid: true,
      predictedLow: true,
      predictedHigh: true,
      baseline: true,
      leaning: true,
      bookLine: true,
      actualValue: true,
      hitOver: true,
      factors: true,
      archetype: true,
    },
  });
  console.log(`\n=== A. Reconciled points rows: ${reconciled.length} ===`);
  if (reconciled.length === 0) {
    console.log("No reconciled rows yet — auditing calibration map only.");
  } else {
    // bias = mean(predictedMid - actual)
    const errs = reconciled.map((r) => (r.predictedMid ?? 0) - (r.actualValue ?? 0));
    const biasMean = errs.reduce((s, e) => s + e, 0) / errs.length;
    const biasAbs = errs.map(Math.abs).reduce((s, e) => s + e, 0) / errs.length;
    const sortedErrs = [...errs].sort((a, b) => a - b);
    const median = sortedErrs[Math.floor(sortedErrs.length / 2)];
    console.log(`mean(pred-actual)   = ${biasMean.toFixed(3)} pts  (positive = model OVER-predicting)`);
    console.log(`median(pred-actual) = ${median.toFixed(3)} pts`);
    console.log(`MAE                 = ${biasAbs.toFixed(3)} pts`);

    // hit rate when leaning over (test against book line if present, else baseline)
    const overRows = reconciled.filter((r) => r.leaning === "over");
    const underRows = reconciled.filter((r) => r.leaning === "under");
    const neutralRows = reconciled.filter((r) => r.leaning === "neutral");
    const hitOver = overRows.filter((r) => {
      const line = r.bookLine ?? r.baseline;
      return (r.actualValue ?? 0) > line;
    }).length;
    const hitUnder = underRows.filter((r) => {
      const line = r.bookLine ?? r.baseline;
      return (r.actualValue ?? 0) < line;
    }).length;
    console.log(`leaning=over   N=${overRows.length}  hit=${overRows.length ? ((hitOver / overRows.length) * 100).toFixed(1) : "n/a"}%`);
    console.log(`leaning=under  N=${underRows.length}  hit=${underRows.length ? ((hitUnder / underRows.length) * 100).toFixed(1) : "n/a"}%`);
    console.log(`leaning=neutral N=${neutralRows.length}`);

    // by archetype
    const byArch = new Map<string, { n: number; over: number; overHit: number; under: number; underHit: number; bias: number; biasN: number }>();
    for (const r of reconciled) {
      const a = r.archetype ?? "(none)";
      const cur = byArch.get(a) ?? { n: 0, over: 0, overHit: 0, under: 0, underHit: 0, bias: 0, biasN: 0 };
      cur.n++;
      cur.bias += (r.predictedMid ?? 0) - (r.actualValue ?? 0);
      cur.biasN++;
      const line = r.bookLine ?? r.baseline;
      if (r.leaning === "over") {
        cur.over++;
        if ((r.actualValue ?? 0) > line) cur.overHit++;
      } else if (r.leaning === "under") {
        cur.under++;
        if ((r.actualValue ?? 0) < line) cur.underHit++;
      }
      byArch.set(a, cur);
    }
    console.log("\n--- by archetype ---");
    const archRows = [...byArch.entries()].sort((a, b) => b[1].n - a[1].n);
    for (const [a, v] of archRows) {
      const overPct = v.over ? ((v.overHit / v.over) * 100).toFixed(1) : "n/a";
      const underPct = v.under ? ((v.underHit / v.under) * 100).toFixed(1) : "n/a";
      const bias = (v.bias / v.biasN).toFixed(2);
      console.log(`  ${a.padEnd(20)} N=${String(v.n).padStart(4)}  bias=${bias.padStart(6)}  over hit=${overPct}% (${v.over})  under hit=${underPct}% (${v.under})`);
    }

    // ───────── B. Factors-per-projection ─────────
    const fcounts: number[] = [];
    const fLabelCounts = new Map<string, number>();
    const factorCofire = new Map<string, Map<string, number>>();
    for (const r of reconciled) {
      const factors = (r.factors as unknown as FactorEntry[] | null) ?? [];
      const distinct = factors.filter((f) => f && Math.abs(f.delta) >= 0.3);
      fcounts.push(distinct.length);
      const labels = new Set<string>();
      for (const f of distinct) labels.add(f.label);
      for (const l of labels) fLabelCounts.set(l, (fLabelCounts.get(l) ?? 0) + 1);
      // cofire pairwise
      const ll = [...labels];
      for (let i = 0; i < ll.length; i++) {
        for (let j = i + 1; j < ll.length; j++) {
          const a = ll[i], b = ll[j];
          const k = a < b ? `${a}||${b}` : `${b}||${a}`;
          if (!factorCofire.has(k)) factorCofire.set(k, new Map());
          // (just count once, no nested map use needed)
        }
      }
    }
    fcounts.sort((a, b) => a - b);
    const fmean = fcounts.reduce((s, v) => s + v, 0) / fcounts.length;
    const fmedian = fcounts[Math.floor(fcounts.length / 2)];
    const f90 = fcounts[Math.floor(fcounts.length * 0.9)];
    const fmax = fcounts[fcounts.length - 1];
    console.log(`\n=== B. Factors per points projection ===`);
    console.log(`mean=${fmean.toFixed(2)} median=${fmedian} p90=${f90} max=${fmax}`);
    console.log(`>8 factors:  ${fcounts.filter((v) => v > 8).length} / ${fcounts.length}`);
    console.log(`>10 factors: ${fcounts.filter((v) => v > 10).length} / ${fcounts.length}`);

    console.log(`\n--- Top 25 factor labels (by fire count) ---`);
    const lbls = [...fLabelCounts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [l, c] of lbls.slice(0, 25)) {
      console.log(`  ${String(c).padStart(5)}  ${l}`);
    }
  }

  // ───────── C. Calibration tiers ─────────
  console.log(`\n=== C. Calibration map ===`);
  const corrections = (await getFactorCorrections(p)) as unknown as Record<
    string,
    { scale: number; samples: number; rawScale: number | null; hitRate: number | null }
  >;
  const allKeys = Object.keys(corrections);
  console.log(`total keys: ${allKeys.length}`);
  const playerKeys = allKeys.filter((k) => k.startsWith("p:") && k.includes("::points::"));
  const archKeys = allKeys.filter((k) => k.startsWith("a:") && k.includes("::points::"));
  const statKeys = allKeys.filter((k) => k.startsWith("points::"));
  const labelKeys = allKeys.filter((k) => k.startsWith("*::"));
  console.log(`points·player tier:    ${playerKeys.length}`);
  console.log(`points·archetype tier: ${archKeys.length}`);
  console.log(`points·stat tier:      ${statKeys.length}`);
  console.log(`label-only fallback:   ${labelKeys.length}`);

  const N_THRESH = 25;
  const playerActive = playerKeys.filter((k) => {
    const v = corrections[k];
    return v.samples >= N_THRESH && Math.abs(v.scale - 1) >= 0.05;
  });
  console.log(`\nplayer-tier ACTIVE (n>=${N_THRESH} AND |scale-1|>=0.05): ${playerActive.length}`);

  // Distribution of scales for the points stat tier (most-used path)
  const statScalesAtCap: { key: string; scale: number; raw: number | null; n: number }[] = [];
  const statScales: number[] = [];
  for (const k of statKeys) {
    const v = corrections[k];
    if (v.samples >= 15) {
      statScales.push(v.scale);
      if (v.scale >= 1.95 || v.scale <= 0.05) {
        statScalesAtCap.push({ key: k, scale: v.scale, raw: v.rawScale, n: v.samples });
      }
    }
  }
  statScales.sort((a, b) => a - b);
  if (statScales.length) {
    console.log(`\npoints·stat tier active: ${statScales.length}`);
    console.log(`  mean scale=${(statScales.reduce((s,v)=>s+v,0)/statScales.length).toFixed(3)}`);
    console.log(`  min=${statScales[0].toFixed(3)} max=${statScales[statScales.length-1].toFixed(3)}`);
    console.log(`  scales pinned at SCALE_MAX (>=1.95) or floor (<=0.05): ${statScalesAtCap.length}`);
    for (const e of statScalesAtCap.slice(0, 20)) {
      console.log(`    ${e.key.padEnd(45)} scale=${e.scale.toFixed(3)} raw=${e.raw == null ? "null" : e.raw.toFixed(2)} n=${e.n}`);
    }
  }

  // Full dump of points·stat tier sorted by samples
  console.log(`\n--- All points·stat-tier scales ---`);
  const ranked = statKeys
    .map((k) => ({ k, ...corrections[k] }))
    .sort((a, b) => b.samples - a.samples);
  for (const r of ranked) {
    console.log(`  n=${String(r.samples).padStart(4)} scale=${r.scale.toFixed(3)} raw=${r.rawScale == null ? "  null" : r.rawScale.toFixed(3).padStart(6)} hr=${r.hitRate == null ? "n/a" : r.hitRate.toFixed(2)}  ${r.k.replace("points::", "")}`);
  }

  // Per-player tier diagnostics (specific stars)
  console.log(`\n--- Per-player tier (top 30 by sample count, points·*) ---`);
  const playerRanked = playerKeys
    .map((k) => ({ k, ...corrections[k] }))
    .sort((a, b) => b.samples - a.samples)
    .slice(0, 30);
  for (const r of playerRanked) {
    console.log(`  n=${String(r.samples).padStart(4)} scale=${r.scale.toFixed(3)} raw=${r.rawScale == null ? "  null" : r.rawScale.toFixed(3).padStart(6)}  ${r.k.replace("p:", "")}`);
  }

  // Specific stars
  const playerLookup = await p.player.findMany({
    where: {
      OR: [
        { lastName: "Jokić" },
        { lastName: "Maxey" },
        { lastName: "Tatum" },
        { lastName: "Edwards" },
      ],
    },
    select: { id: true, firstName: true, lastName: true },
  });
  console.log(`\n--- Star-player factor counts ---`);
  for (const pl of playerLookup) {
    const keys = playerKeys.filter((k) => k.includes(pl.id));
    if (keys.length === 0) continue;
    console.log(`  ${pl.firstName} ${pl.lastName}: ${keys.length} (player,stat,label) buckets`);
    for (const k of keys.slice(0, 10)) {
      const v = corrections[k];
      console.log(`     n=${String(v.samples).padStart(3)} scale=${v.scale.toFixed(3)} raw=${v.rawScale == null ? "null" : v.rawScale.toFixed(2)}  ${k.replace(`p:${pl.id}::`, "")}`);
    }
  }

  await p.$disconnect();
})();
