// Empirical shrinkage backtest for defender-factor deltas.
//
// For every reconciled PlayerPropPrediction (points stat) over the last
// 90 days that emitted a defender factor, compute:
//
//   no_def_projection = predictedMid - defender_factor_delta
//   residual          = actualValue   - no_def_projection
//
// `residual` is what actually happened RELATIVE to "what we would have
// predicted without the defender factor". The defender claimed `delta`.
// The empirical realization rate is residual / claimed_delta. If we
// consistently see realization ≈ 0.4 across many predictions, defender
// effects should be shrunk to 40% of their current size.
//
// We compute it via a robust regression-like fit:
//   sum(residual × claimed_delta) / sum(claimed_delta²)
// which is the OLS slope of residual on delta with intercept zero.
// This gives more weight to large-claimed-delta predictions, which is
// what we want — a 0.1 PPG factor's realization is mostly noise.
//
// Output: the empirical scale + tier breakdowns + dnp/sample diagnostics.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

interface Factor {
  label?: string;
  delta?: number;
}

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // Broader window + all projected stats. Defender factors fire on
  // points/threes/assists, so widening the stat filter triples the
  // sample base. Drop the 90-day cap — we'll use everything reconciled
  // since the prediction snapshotting started.
  const rows = await p.playerPropPrediction.findMany({
    where: {
      stat: { in: ["points", "threes", "assists"] },
      reconciledAt: { not: null },
      actualValue: { not: null },
      dnp: false,
    },
    select: {
      id: true,
      stat: true,
      predictedMid: true,
      actualValue: true,
      factors: true,
      bookLine: true,
      player: { select: { lastName: true } },
    },
  });
  console.log(`Reconciled (points|threes|assists) predictions: ${rows.length}`);
  // By stat
  const byStat = new Map<string, number>();
  for (const r of rows) byStat.set(r.stat, (byStat.get(r.stat) ?? 0) + 1);
  for (const [s, c] of byStat) console.log(`  ${s}: ${c}`);

  // Parse defender factors out of each row's factors JSON. Some rows
  // have multiple defender factors (blend pairs); sum their deltas.
  type Sample = {
    id: string;
    predictedMid: number;
    actualValue: number;
    defenderDelta: number;
    residual: number; // actualValue − no_def_projection
    playerName: string;
  };
  const samples: Sample[] = [];
  let withDefenderFactor = 0;
  let withoutDefenderFactor = 0;
  for (const r of rows) {
    if (r.actualValue == null) continue;
    const factorsArr: Factor[] = Array.isArray(r.factors)
      ? (r.factors as unknown as Factor[])
      : [];
    let defDelta = 0;
    for (const f of factorsArr) {
      if (
        typeof f.label === "string" &&
        (f.label.startsWith("Tough defender") || f.label.startsWith("Soft defender")) &&
        typeof f.delta === "number"
      ) {
        defDelta += f.delta;
      }
    }
    if (Math.abs(defDelta) < 0.01) {
      withoutDefenderFactor++;
      continue;
    }
    withDefenderFactor++;
    const noDefProjection = r.predictedMid - defDelta;
    const residual = r.actualValue - noDefProjection;
    samples.push({
      id: r.id,
      predictedMid: r.predictedMid,
      actualValue: r.actualValue,
      defenderDelta: defDelta,
      residual,
      playerName: r.player.lastName,
    });
  }
  console.log(`  with defender factor:    ${withDefenderFactor}`);
  console.log(`  without defender factor: ${withoutDefenderFactor}`);

  if (samples.length < 50) {
    console.log(`\n⚠ Only ${samples.length} samples — not enough to fit a stable shrinkage. Need ≥50.`);
    console.log(`(reconciliation pipeline silent for ~36h; this gets richer once it's restored.)`);
    return;
  }

  // OLS through-origin: slope = Σ(x·y) / Σ(x²)
  let sumXY = 0;
  let sumXX = 0;
  for (const s of samples) {
    sumXY += s.defenderDelta * s.residual;
    sumXX += s.defenderDelta * s.defenderDelta;
  }
  const slope = sumXX > 0 ? sumXY / sumXX : 0;
  // R² = 1 - SS_res / SS_tot (around zero, since we're fitting through origin)
  let ssRes = 0;
  let ssTot = 0;
  for (const s of samples) {
    const predicted = slope * s.defenderDelta;
    ssRes += (s.residual - predicted) ** 2;
    ssTot += s.residual ** 2;
  }
  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;

  console.log(`\n=== Empirical realization slope ===`);
  console.log(`  slope (residual on claimed_delta): ${slope.toFixed(3)}`);
  console.log(`  R² (through origin):                ${r2.toFixed(3)}`);
  console.log(`  → defender deltas should be shrunk to ${(slope * 100).toFixed(0)}% of current size`);
  console.log(`  → SHRINKAGE_COEFFICIENT = ${slope.toFixed(2)}`);

  // Tier breakdown — does the slope hold across small vs large claimed deltas?
  console.log(`\n=== By claimed-delta magnitude bucket ===`);
  const buckets = [
    { lo: 0.3,  hi: 1.0,  label: "small (0.3-1.0)" },
    { lo: 1.0,  hi: 2.0,  label: "medium (1.0-2.0)" },
    { lo: 2.0,  hi: 4.0,  label: "large (2.0-4.0)" },
    { lo: 4.0,  hi: 999,  label: "huge (≥4.0)" },
  ];
  for (const b of buckets) {
    const inBucket = samples.filter(
      (s) => Math.abs(s.defenderDelta) >= b.lo && Math.abs(s.defenderDelta) < b.hi,
    );
    if (inBucket.length === 0) {
      console.log(`  ${b.label.padEnd(20)}  n=0`);
      continue;
    }
    let sxy = 0, sxx = 0;
    for (const s of inBucket) {
      sxy += s.defenderDelta * s.residual;
      sxx += s.defenderDelta * s.defenderDelta;
    }
    const bucketSlope = sxx > 0 ? sxy / sxx : 0;
    const meanResidual = inBucket.reduce((a, s) => a + s.residual, 0) / inBucket.length;
    const meanDelta = inBucket.reduce((a, s) => a + s.defenderDelta, 0) / inBucket.length;
    console.log(
      `  ${b.label.padEnd(20)}  n=${inBucket.length.toString().padStart(4)}  ` +
      `bucket-slope=${bucketSlope.toFixed(2)}  ` +
      `meanClaimed=${meanDelta.toFixed(2)}  meanActual=${meanResidual.toFixed(2)}`,
    );
  }

  // Sign sanity — are the largest claimed-delta predictions even in the
  // right direction empirically?
  console.log(`\n=== Sign-correctness for top-magnitude claims ===`);
  const sorted = [...samples].sort((a, b) => Math.abs(b.defenderDelta) - Math.abs(a.defenderDelta));
  let signCorrect = 0;
  let signWrong = 0;
  for (const s of sorted.slice(0, Math.min(50, sorted.length))) {
    const predDir = Math.sign(s.defenderDelta);
    const realDir = Math.sign(s.residual);
    if (predDir === realDir) signCorrect++;
    else if (realDir !== 0) signWrong++;
  }
  console.log(`  top-50 predictions: ${signCorrect} correct sign, ${signWrong} wrong sign`);
  console.log(`  → ${((signCorrect / Math.max(1, signCorrect + signWrong)) * 100).toFixed(0)}% directionally right`);

  // 10 worst over-predictions (claimed -3 PPG, actually shooter scored ABOVE no-def baseline)
  console.log(`\n=== 10 worst defender-delta over-predictions ===`);
  const overPredictions = samples
    .filter((s) => s.defenderDelta < 0 && s.residual > 0)  // claimed suppression but shooter outperformed
    .sort((a, b) => (b.residual - b.defenderDelta) - (a.residual - a.defenderDelta));
  for (const s of overPredictions.slice(0, 10)) {
    console.log(
      `  ${s.playerName.padEnd(15)}  claimed Δ=${s.defenderDelta.toFixed(2)}  actual residual=${s.residual.toFixed(2)}  pred=${s.predictedMid.toFixed(1)} actual=${s.actualValue.toFixed(0)}`,
    );
  }

  await p.$disconnect();
})();
