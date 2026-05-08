// Final per-factor audit. Pulls all reconciled rows and classifies each
// distinct factor label as KEEP / GUARDRAIL / PRUNE / MARGINAL / DEFER.
//
// Run from packages/backend:
//   node src/scripts/finalFactorAudit.js
const fs = require("fs");
const path = require("path");

(async () => {
  // Use the @prisma/client that's already installed inside the backend dir.
  const { PrismaClient } = require(path.resolve(
    __dirname,
    "../../node_modules/@prisma/client",
  ));

  const stateFile = path.resolve(__dirname, "../../../../deploy/.azure-state.json");
  let raw = fs.readFileSync(stateFile, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const NEON = JSON.parse(raw).databaseUrl;

  const p = new PrismaClient({ datasourceUrl: NEON });

  const rows = await p.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      actualValue: { not: null },
      // dnp rows are stamped null on hitOver; we keep them out of stats.
      OR: [{ dnp: null }, { dnp: false }],
    },
    select: {
      id: true,
      stat: true,
      baseline: true,
      predictedMid: true,
      bookLine: true,
      leaning: true,
      factors: true,
      actualValue: true,
      hitOver: true,
    },
  });

  console.log(`Reconciled rows: ${rows.length}`);

  // Per-factor accumulators.
  const acc = new Map(); // label -> {n, sumPred, sumAct, sumPred2, sumAct2, sumActMinusPred, residSquared, hits, withBook}

  // Helper to bucket variable labels (Without [Player], Teammate returns: X,
  // Boosted vs X / Suppressed by X) under canonical aggregate keys *plus*
  // keep the per-pair label so we can report individuals with N>=10.
  const canonicalize = (label) => {
    if (/^Without /.test(label)) return ["__AGG__:Without [Player]", label];
    if (/^Teammate returns: /.test(label))
      return ["__AGG__:Teammate returns: [Player]", label];
    if (/^Boosted vs /.test(label)) return ["__AGG__:Boosted vs [Player]", label];
    if (/^Suppressed by /.test(label))
      return ["__AGG__:Suppressed by [Player]", label];
    if (/^Long road trip /.test(label)) return ["__AGG__:Long road trip", label];
    return [label];
  };

  let badJson = 0;
  for (const r of rows) {
    const factorsRaw = r.factors;
    if (!factorsRaw || !Array.isArray(factorsRaw)) {
      badJson++;
      continue;
    }
    const baseline = r.baseline;
    const actual = r.actualValue;
    const actMinusBase = actual - baseline;

    for (const f of factorsRaw) {
      if (!f || typeof f !== "object") continue;
      const lbl = f.label;
      const delta = Number(f.delta);
      if (!lbl || !isFinite(delta)) continue;

      const buckets = canonicalize(lbl);
      for (const k of buckets) {
        let entry = acc.get(k);
        if (!entry) {
          entry = {
            n: 0,
            sumPred: 0,
            sumAct: 0,
            sumPred2: 0,
            sumAct2: 0,
            sumActMinusPred: 0,
            residSquared: 0,
            // hitRate: % of fires where direction(delta) matches sign(actual - baseline)
            sgnHits: 0,
            sgnEvaluable: 0,
            // hitOverHits: % of fires where lean side won the book line — only when bookLine != null
            withBook: 0,
            withBookHits: 0,
            // Per-stat distribution
            stats: new Map(),
          };
          acc.set(k, entry);
        }
        entry.n++;
        entry.sumPred += delta;
        entry.sumAct += actMinusBase;
        entry.sumPred2 += delta * delta;
        entry.sumAct2 += actMinusBase * actMinusBase;
        const resid = actMinusBase - delta;
        entry.sumActMinusPred += resid;
        entry.residSquared += resid * resid;
        entry.stats.set(r.stat, (entry.stats.get(r.stat) || 0) + 1);

        // Direction-match hit rate: factor pulls projection one way; did
        // the actual outcome go that same direction relative to baseline?
        if (delta !== 0 && actMinusBase !== 0) {
          entry.sgnEvaluable++;
          if (Math.sign(delta) === Math.sign(actMinusBase)) entry.sgnHits++;
        }

        // Book-line hit rate (only meaningful when graded)
        if (r.bookLine != null && r.hitOver != null) {
          entry.withBook++;
          // delta>0 means factor pushes toward over.
          const factorLeansOver = delta > 0;
          const won = factorLeansOver ? r.hitOver : !r.hitOver;
          if (won) entry.withBookHits++;
        }
      }
    }
  }

  console.log(`Bad/missing JSON rows: ${badJson}`);
  console.log(`Distinct factor labels (incl agg keys): ${acc.size}`);

  // Compute per-factor metrics + classification.
  const out = [];
  for (const [label, e] of acc.entries()) {
    const meanPred = e.sumPred / e.n;
    const meanAct = e.sumAct / e.n;
    const rawScale = meanPred === 0 ? null : meanAct / meanPred;
    const meanResid = e.sumActMinusPred / e.n;
    // residual std (sample)
    const residVar = Math.max(
      0,
      e.residSquared / e.n - meanResid * meanResid,
    );
    const residStd = Math.sqrt(residVar);
    // SE of mean residual = std/sqrt(n)
    const seMeanAct = residStd / Math.sqrt(Math.max(1, e.n));
    // Wald CI on rawScale: rawScale ± 1.96*seMeanAct/|meanPred|
    let ciLow = null;
    let ciHigh = null;
    if (rawScale != null && Math.abs(meanPred) > 1e-9) {
      const half = (1.96 * seMeanAct) / Math.abs(meanPred);
      ciLow = rawScale - half;
      ciHigh = rawScale + half;
    }
    const sgnHitRate = e.sgnEvaluable > 0 ? e.sgnHits / e.sgnEvaluable : null;
    const bookHitRate = e.withBook > 0 ? e.withBookHits / e.withBook : null;
    // Use book hit-rate if we have ≥30 graded fires, else direction hit-rate
    const hitRate =
      e.withBook >= 30 ? bookHitRate : sgnHitRate != null ? sgnHitRate : bookHitRate;

    let verdict;
    const ciCrossesZero = ciLow != null && ciHigh != null && ciLow < 0 && ciHigh > 0;
    const ciAllNeg = ciHigh != null && ciHigh <= 0;

    if (rawScale == null) {
      verdict = "DEFER"; // can't grade — predicted delta averaged to zero
    } else if (e.n < 30) {
      // Small sample. If signal looks clearly positive and hit rate ≥0.55, GUARDRAIL.
      if (rawScale > 0.5 && (hitRate ?? 0) >= 0.55) verdict = "GUARDRAIL";
      else verdict = "DEFER";
    } else if (rawScale > 0.5 && !ciCrossesZero && (hitRate ?? 0) >= 0.55) {
      verdict = "KEEP";
    } else if (rawScale > 0 && (hitRate ?? 0) >= 0.55 && ciCrossesZero) {
      verdict = "GUARDRAIL";
    } else if (
      e.n >= 30 &&
      ciAllNeg
    ) {
      verdict = "PRUNE";
    } else if (rawScale >= -0.2 && rawScale <= 0.2 && hitRate != null && hitRate >= 0.45 && hitRate <= 0.55) {
      verdict = "MARGINAL";
    } else if (rawScale <= 0 && (hitRate == null || hitRate < 0.5) && e.n >= 30) {
      verdict = "PRUNE";
    } else {
      verdict = "MARGINAL";
    }

    out.push({
      label,
      n: e.n,
      meanPred,
      meanAct,
      rawScale,
      ciLow,
      ciHigh,
      hitRate,
      sgnHitRate,
      bookHitRate,
      withBook: e.withBook,
      residStd,
      verdict,
      stats: [...e.stats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3),
    });
  }

  out.sort((a, b) => b.n - a.n);

  // Output a CSV-ish table to stdout.
  console.log("\n=== Top 60 factors by fire count ===");
  console.log(
    "rank | n | meanPred | meanAct | rawScale | CI(low..high) | hitRate(N=book) | residStd | verdict | label",
  );
  out.slice(0, 60).forEach((r, i) => {
    const fmt = (x) => (x == null ? "n/a" : x.toFixed(3));
    console.log(
      `${(i + 1).toString().padStart(3)} | ${r.n
        .toString()
        .padStart(5)} | ${fmt(r.meanPred).padStart(7)} | ${fmt(r.meanAct).padStart(7)} | ${fmt(
        r.rawScale,
      ).padStart(7)} | ${fmt(r.ciLow).padStart(7)}..${fmt(r.ciHigh).padStart(7)} | ${
        fmt(r.hitRate) + "(" + r.withBook + ")"
      } | ${fmt(r.residStd).padStart(7)} | ${r.verdict.padEnd(10)} | ${r.label}`,
    );
  });

  // Tally verdicts.
  const tally = { KEEP: [], GUARDRAIL: [], PRUNE: [], MARGINAL: [], DEFER: [] };
  for (const r of out) tally[r.verdict].push(r);
  console.log("\n=== Verdict counts ===");
  for (const k of Object.keys(tally)) {
    const totalFires = tally[k].reduce((s, r) => s + r.n, 0);
    console.log(`${k}: ${tally[k].length} factors, ${totalFires} total fires`);
  }

  // PRUNE list with details.
  console.log("\n=== PRUNE candidates (sorted by N desc) ===");
  tally.PRUNE.sort((a, b) => b.n - a.n).forEach((r) => {
    const fmt = (x) => (x == null ? "n/a" : x.toFixed(3));
    console.log(
      `  N=${r.n} rawScale=${fmt(r.rawScale)} CI=${fmt(r.ciLow)}..${fmt(
        r.ciHigh,
      )} hit=${fmt(r.hitRate)}  ${r.label}`,
    );
  });

  // KEEP list.
  console.log("\n=== KEEP list (validated) ===");
  tally.KEEP.sort((a, b) => b.n - a.n).forEach((r) => {
    const fmt = (x) => (x == null ? "n/a" : x.toFixed(3));
    console.log(
      `  N=${r.n} rawScale=${fmt(r.rawScale)} CI=${fmt(r.ciLow)}..${fmt(
        r.ciHigh,
      )} hit=${fmt(r.hitRate)}  ${r.label}`,
    );
  });

  // GUARDRAIL list.
  console.log("\n=== GUARDRAIL list ===");
  tally.GUARDRAIL.sort((a, b) => b.n - a.n).forEach((r) => {
    const fmt = (x) => (x == null ? "n/a" : x.toFixed(3));
    console.log(
      `  N=${r.n} rawScale=${fmt(r.rawScale)} CI=${fmt(r.ciLow)}..${fmt(
        r.ciHigh,
      )} hit=${fmt(r.hitRate)}  ${r.label}`,
    );
  });

  // MARGINAL list.
  console.log("\n=== MARGINAL list (cosmetic) ===");
  tally.MARGINAL.sort((a, b) => b.n - a.n).forEach((r) => {
    const fmt = (x) => (x == null ? "n/a" : x.toFixed(3));
    console.log(
      `  N=${r.n} rawScale=${fmt(r.rawScale)} hit=${fmt(r.hitRate)}  ${r.label}`,
    );
  });

  // DEFER list (truncated to top 40 by N).
  console.log("\n=== DEFER list (top 40) ===");
  tally.DEFER.sort((a, b) => b.n - a.n)
    .slice(0, 40)
    .forEach((r) => {
      const fmt = (x) => (x == null ? "n/a" : x.toFixed(3));
      console.log(
        `  N=${r.n} rawScale=${fmt(r.rawScale)} hit=${fmt(r.hitRate)}  ${r.label}`,
      );
    });

  // Dump full to JSON for follow-up.
  const outPath = path.resolve(__dirname, "../../final_factor_audit.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nWrote full results to ${outPath}`);

  await p.$disconnect();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
