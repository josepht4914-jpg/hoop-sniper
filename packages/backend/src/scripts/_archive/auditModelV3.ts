// Comprehensive model audit V3 — combines:
//   1. Per-factor strength (V2 leave-one-out, by stat)
//   2. Factor-pair correlation — find redundant factors
//   3. Game-level audit — margin & total prediction accuracy
//   4. Per-stat breakdown — which factors work for which stats
//
// Run: npx tsx src/scripts/auditModelV3.ts
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: ["error"] });

interface FactorStat {
  fires: number;
  sumPred: number;
  sumActResidualWithoutF: number;
}

(async () => {
  console.log("══════════════════════════════════════════════");
  console.log("  COMPREHENSIVE MODEL AUDIT V3");
  console.log("══════════════════════════════════════════════\n");

  // ─── PART 1: Per-factor strength (V2 leave-one-out) ─────────────
  console.log("PART 1: Factor strength (leave-one-out attribution)\n");
  const reconciled = await prisma.playerPropPrediction.findMany({
    where: { actualValue: { not: null }, dnp: { not: true } },
    select: { stat: true, factors: true, predictedMid: true, actualValue: true, gameId: true, playerId: true },
    take: 50000,
  });
  console.log(`Reconciled prop predictions: ${reconciled.length}`);

  const buckets = new Map<string, FactorStat>();
  for (const r of reconciled) {
    if (r.predictedMid == null || r.actualValue == null) continue;
    const factors = (r.factors as unknown as Array<{ label?: string; delta?: number }>) ?? [];
    if (!Array.isArray(factors) || factors.length === 0) continue;
    for (const f of factors) {
      if (typeof f.delta !== "number" || !f.label || Math.abs(f.delta) < 0.01) continue;
      const key = `${r.stat}::${f.label}`;
      const baselineWithoutF = r.predictedMid - f.delta;
      const residualWithoutF = r.actualValue - baselineWithoutF;
      const cur = buckets.get(key) ?? { fires: 0, sumPred: 0, sumActResidualWithoutF: 0 };
      cur.fires++;
      cur.sumPred += f.delta;
      cur.sumActResidualWithoutF += residualWithoutF;
      buckets.set(key, cur);
    }
  }
  const factorRows: Array<{
    stat: string; label: string; fires: number;
    avgPred: number; avgAct: number; rawScale: number; status: string;
  }> = [];
  for (const [key, b] of buckets) {
    if (b.fires < 30) continue;
    const [stat, label] = key.split("::");
    const avgPred = b.sumPred / b.fires;
    const avgAct = b.sumActResidualWithoutF / b.fires;
    if (Math.abs(avgPred) < 0.05) continue;
    const rawScale = avgAct / avgPred;
    let status = "✅ working";
    if (rawScale < -0.2) status = "🔴 INVERTED";
    else if (rawScale < 0.2) status = "❌ no signal";
    else if (rawScale < 0.6) status = "⚠ over";
    else if (rawScale > 2.5) status = "📈 strong-under";
    else if (rawScale > 1.4) status = "📈 under";
    factorRows.push({ stat, label, fires: b.fires, avgPred, avgAct, rawScale, status });
  }
  factorRows.sort((a, b) => b.fires - a.fires);

  // Group by status to make patterns obvious
  const groups: Record<string, typeof factorRows> = {
    "🔴 INVERTED": [],
    "❌ no signal": [],
    "⚠ over": [],
    "✅ working": [],
    "📈 under": [],
    "📈 strong-under": [],
  };
  for (const r of factorRows) groups[r.status].push(r);
  for (const [group, rows] of Object.entries(groups)) {
    if (rows.length === 0) continue;
    console.log(`\n${group} (${rows.length} factor-stat combos):`);
    for (const r of rows.slice(0, 8)) {
      console.log(
        `  ${r.stat.padEnd(8)} ${r.label.padEnd(38).slice(0, 38)} fires=${String(r.fires).padStart(4)} scale=${r.rawScale.toFixed(2).padStart(7)}`,
      );
    }
    if (rows.length > 8) console.log(`  …and ${rows.length - 8} more`);
  }

  // ─── PART 2: Factor-pair correlations (redundancy) ──────────────
  console.log("\n\nPART 2: Factor-pair co-firing patterns (redundancy detection)\n");
  // For each (factor_a, factor_b) pair, count co-fires in same prediction
  const factorByLabel = new Map<string, number>(); // total fires
  const cofires = new Map<string, number>(); // "labelA||labelB" → count
  for (const r of reconciled) {
    const factors = (r.factors as unknown as Array<{ label?: string; delta?: number }>) ?? [];
    if (!Array.isArray(factors)) continue;
    const labels = new Set(
      factors
        .filter((f) => typeof f.delta === "number" && Math.abs(f.delta) >= 0.2 && f.label)
        .map((f) => `${r.stat}::${f.label}`),
    );
    for (const label of labels) {
      factorByLabel.set(label, (factorByLabel.get(label) ?? 0) + 1);
    }
    const arr = [...labels].sort();
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const k = `${arr[i]}||${arr[j]}`;
        cofires.set(k, (cofires.get(k) ?? 0) + 1);
      }
    }
  }
  // Compute Jaccard similarity for each pair
  const pairs: Array<{ a: string; b: string; co: number; jaccard: number }> = [];
  for (const [k, co] of cofires) {
    const [a, b] = k.split("||");
    const aFires = factorByLabel.get(a) ?? 0;
    const bFires = factorByLabel.get(b) ?? 0;
    if (aFires < 30 || bFires < 30) continue;
    const jaccard = co / (aFires + bFires - co);
    if (jaccard >= 0.5) pairs.push({ a, b, co, jaccard });
  }
  pairs.sort((x, y) => y.jaccard - x.jaccard);
  console.log("Highly-redundant factor pairs (Jaccard ≥ 0.5):\n");
  if (pairs.length === 0) {
    console.log("  No high-redundancy pairs found — factors are mostly orthogonal.");
  } else {
    for (const p of pairs.slice(0, 15)) {
      console.log(`  Jaccard=${p.jaccard.toFixed(2)}  cofires=${p.co}`);
      console.log(`    ${p.a}`);
      console.log(`    ${p.b}\n`);
    }
  }

  // ─── PART 3: Game-level audit (margin & total) ──────────────────
  console.log("\nPART 3: Game-level prediction accuracy (MatchupPrediction reconciliation)\n");
  const games = await prisma.matchupPrediction.findMany({
    where: { reconciledAt: { not: null } },
    select: {
      predictedTotal: true,
      calibratedTotal: true,
      predictedHomeMargin: true,
      calibratedHomeMargin: true,
      predictedHomeWinProb: true,
      bookTotal: true,
      bookSpreadHome: true,
      game: { select: { homeScore: true, awayScore: true } },
    },
    take: 50000,
  });
  console.log(`Reconciled game predictions: ${games.length}\n`);

  function mae(arr: number[]): number {
    return arr.reduce((s, x) => s + Math.abs(x), 0) / Math.max(1, arr.length);
  }
  function rmse(arr: number[]): number {
    return Math.sqrt(arr.reduce((s, x) => s + x * x, 0) / Math.max(1, arr.length));
  }
  function meanBias(arr: number[]): number {
    return arr.reduce((s, x) => s + x, 0) / Math.max(1, arr.length);
  }

  const totalErrorsRaw: number[] = [];
  const totalErrorsCal: number[] = [];
  const marginErrorsRaw: number[] = [];
  const marginErrorsCal: number[] = [];
  const winProbBrier: number[] = [];
  const totalEdgeVsBook: number[] = [];
  const marginEdgeVsBook: number[] = [];

  for (const g of games) {
    const actualTotal = (g.game.homeScore ?? 0) + (g.game.awayScore ?? 0);
    const actualMargin = (g.game.homeScore ?? 0) - (g.game.awayScore ?? 0);
    if (actualTotal === 0) continue;
    totalErrorsRaw.push(g.predictedTotal - actualTotal);
    totalErrorsCal.push((g.calibratedTotal ?? g.predictedTotal) - actualTotal);
    marginErrorsRaw.push(g.predictedHomeMargin - actualMargin);
    marginErrorsCal.push((g.calibratedHomeMargin ?? g.predictedHomeMargin) - actualMargin);
    const homeWon = actualMargin > 0 ? 1 : 0;
    winProbBrier.push((g.predictedHomeWinProb - homeWon) ** 2);
    if (g.bookTotal != null) {
      totalEdgeVsBook.push((g.calibratedTotal ?? g.predictedTotal) - g.bookTotal);
    }
    if (g.bookSpreadHome != null) {
      marginEdgeVsBook.push((g.calibratedHomeMargin ?? g.predictedHomeMargin) - -g.bookSpreadHome);
    }
  }
  console.log(`Total predictions:`);
  console.log(`  RAW   bias=${meanBias(totalErrorsRaw).toFixed(2)}  MAE=${mae(totalErrorsRaw).toFixed(2)}  RMSE=${rmse(totalErrorsRaw).toFixed(2)}`);
  console.log(`  CAL   bias=${meanBias(totalErrorsCal).toFixed(2)}  MAE=${mae(totalErrorsCal).toFixed(2)}  RMSE=${rmse(totalErrorsCal).toFixed(2)}`);
  console.log(`Margin predictions:`);
  console.log(`  RAW   bias=${meanBias(marginErrorsRaw).toFixed(2)}  MAE=${mae(marginErrorsRaw).toFixed(2)}  RMSE=${rmse(marginErrorsRaw).toFixed(2)}`);
  console.log(`  CAL   bias=${meanBias(marginErrorsCal).toFixed(2)}  MAE=${mae(marginErrorsCal).toFixed(2)}  RMSE=${rmse(marginErrorsCal).toFixed(2)}`);
  console.log(`Win-prob Brier score: ${meanBias(winProbBrier).toFixed(4)} (lower better; 0.25 = coin flip; 0.20 = decent)`);
  if (totalEdgeVsBook.length > 0) {
    console.log(`\nEdge vs book (model − line):`);
    console.log(`  Total avg edge: ${meanBias(totalEdgeVsBook).toFixed(2)} (n=${totalEdgeVsBook.length})`);
    console.log(`  Margin avg edge: ${meanBias(marginEdgeVsBook).toFixed(2)} (n=${marginEdgeVsBook.length})`);
    console.log(`  (Persistent non-zero bias indicates calibration drift)`);
  }

  // ─── PART 4: Per-stat factor performance summary ──────────────────
  console.log("\n\nPART 4: Per-stat factor count summary\n");
  const statStats = new Map<string, { factors: number; working: number; inverted: number; nosignal: number }>();
  for (const r of factorRows) {
    const cur = statStats.get(r.stat) ?? { factors: 0, working: 0, inverted: 0, nosignal: 0 };
    cur.factors++;
    if (r.status.includes("working") || r.status.includes("under")) cur.working++;
    else if (r.status.includes("INVERTED")) cur.inverted++;
    else if (r.status.includes("no signal")) cur.nosignal++;
    statStats.set(r.stat, cur);
  }
  console.log(`${"stat".padEnd(10)} ${"total".padStart(7)} ${"working".padStart(8)} ${"inverted".padStart(9)} ${"no-sig".padStart(7)}`);
  for (const [stat, s] of statStats) {
    console.log(
      `${stat.padEnd(10)} ${String(s.factors).padStart(7)} ${String(s.working).padStart(8)} ${String(s.inverted).padStart(9)} ${String(s.nosignal).padStart(7)}`,
    );
  }

  console.log("\n══════════════════════════════════════════════");
  console.log("  END AUDIT");
  console.log("══════════════════════════════════════════════");
  await prisma.$disconnect();
})();
