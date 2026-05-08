// Walk through PropEdge as a professional NBA analyst would.
//
// What this surfaces:
//   1. NONSENSICAL DEFENDER MATCHUPS — DefenderShooterEffect fires on
//      star players with thin samples, off-position defenders, or
//      defenders who barely played the game.
//   2. OVER-EXAGGERATED POINT-LOSS factors — single factors that drop
//      the projection by >5 PPG (anything that big should be rare).
//   3. TOTAL OVER/UNDER ACCURACY — actual vs predicted game total,
//      bucketed to identify systematic misses.
//   4. SYSTEMATIC PER-FACTOR BIAS in points and PRA — where the
//      direction is wrong or the magnitude is consistently off.
//
// Usage:
//   npx tsx src/scripts/analystWalkthrough.ts

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient({ log: ["error"] });

interface FactorEntry {
  label: string;
  delta: number;
  detail?: string;
}

(async () => {
  console.log("=".repeat(80));
  console.log("PROFESSIONAL ANALYST WALK-THROUGH — PropEdge");
  console.log("=".repeat(80));

  // ────────────────────────────────────────────────────────────────
  // 1. NONSENSICAL DEFENDER MATCHUPS
  //    DefenderShooterEffect should fire on a real defender, with
  //    enough samples (n>=5 ideally), and the defender should be in
  //    a defensive role (not sub-3-min cameo).
  // ────────────────────────────────────────────────────────────────
  console.log("\n\n[1] DEFENDER MATCHUP SANITY CHECKS");
  console.log("-".repeat(80));
  // We want to find DSE rows where:
  //   (a) The SHOOTER is a star (high minutes-per-game from PlayerStats)
  //   (b) The defender-shooter pair has VERY thin samples (partialPossessions < 5)
  //   (c) But the shrunkPtsDelta is still large enough to fire as a factor
  // That's the worst possible case — small sample fabricating a big effect.
  // Pull the most thin-sample rows with non-trivial deltas.
  const dseRows = await p.defenderShooterEffect.findMany({
    where: {
      partialPossessions: { gt: 1, lt: 5 }, // thin-sample band
      OR: [
        { shrunkPtsDelta: { gt: 1.5 } },
        { shrunkPtsDelta: { lt: -1.5 } },
      ],
    },
    take: 30,
    orderBy: { partialPossessions: "asc" },
    include: {
      defender: { select: { firstName: true, lastName: true, position: true, stats: { select: { minutesPerGame: true }, take: 1, orderBy: { fetchedAt: "desc" } } } },
      shooter: { select: { firstName: true, lastName: true, position: true, stats: { select: { minutesPerGame: true }, take: 1, orderBy: { fetchedAt: "desc" } } } },
    },
  });
  console.log(`\nThin-sample DSE rows (partialPoss < 5) with sizable shrunkPtsDelta (|d|>1.5):`);
  console.log(`These represent "1-2 random possessions fabricated a measurable defender effect."`);
  let weirdCount = 0;
  for (const r of dseRows) {
    weirdCount++;
    if (weirdCount > 12) break;
    const defMpg = r.defender.stats[0]?.minutesPerGame ?? 0;
    const shMpg = r.shooter.stats[0]?.minutesPerGame ?? 0;
    const def = `${r.defender.firstName} ${r.defender.lastName} (${r.defender.position ?? "?"}, ${defMpg.toFixed(0)} MPG)`;
    const sh = `${r.shooter.firstName} ${r.shooter.lastName} (${r.shooter.position ?? "?"}, ${shMpg.toFixed(0)} MPG)`;
    console.log(
      `  ${sh.padEnd(40)} vs ${def.padEnd(40)} | poss=${r.partialPossessions.toFixed(1).padStart(4)} | shrunkDelta=${r.shrunkPtsDelta.toFixed(2).padStart(6)}`,
    );
  }
  if (weirdCount === 0) console.log("  (none — DSE shrinkage is doing its job)");

  // Cross-check: DSE rows where defender plays low minutes (likely
  // not a real defensive matchup) but our model is using their effect
  // on a star shooter.
  const lowMpgDefenders = dseRows
    .filter((r) => (r.defender.stats[0]?.minutesPerGame ?? 0) < 15 && (r.shooter.stats[0]?.minutesPerGame ?? 0) >= 28)
    .slice(0, 10);
  console.log(`\nLow-MPG defenders (<15 MPG) appearing on star shooters (≥28 MPG):`);
  for (const r of lowMpgDefenders) {
    const defMpg = r.defender.stats[0]?.minutesPerGame ?? 0;
    const shMpg = r.shooter.stats[0]?.minutesPerGame ?? 0;
    const def = `${r.defender.firstName} ${r.defender.lastName} (${r.defender.position ?? "?"}, ${defMpg.toFixed(0)} MPG)`;
    const sh = `${r.shooter.firstName} ${r.shooter.lastName} (${r.shooter.position ?? "?"}, ${shMpg.toFixed(0)} MPG)`;
    console.log(
      `  ${sh.padEnd(40)} vs ${def.padEnd(40)} | poss=${r.partialPossessions.toFixed(1).padStart(4)} | shrunkDelta=${r.shrunkPtsDelta.toFixed(2).padStart(6)}`,
    );
  }
  if (lowMpgDefenders.length === 0) console.log("  (none of the thin-sample DSE rows have low-MPG defenders)");

  // ────────────────────────────────────────────────────────────────
  // 2. OVER-EXAGGERATED POINT-LOSS FACTORS
  //    Walk all points predictions in the last 14 days and find single
  //    factors with |delta| > 5 PPG. Those should be RARE and tied to
  //    structural events (player out, return ramp, etc.) — not random
  //    "Cooling off" or "Inconsistency" hits.
  // ────────────────────────────────────────────────────────────────
  console.log("\n\n[2] EXAGGERATED POINT-LOSS FACTORS (single |delta| > 5 PPG)");
  console.log("-".repeat(80));
  const recentPoints = await p.playerPropPrediction.findMany({
    where: {
      stat: "points",
      predictedAt: { gte: new Date(Date.now() - 14 * 86_400_000) },
      factors: { not: { equals: null } },
    },
    select: {
      id: true,
      predictedMid: true,
      baseline: true,
      factors: true,
      player: { select: { firstName: true, lastName: true } },
    },
    take: 500,
  });
  type BigDeltaRec = {
    label: string;
    delta: number;
    baseline: number;
    pred: number;
    player: string;
  };
  const bigDeltas: BigDeltaRec[] = [];
  for (const r of recentPoints) {
    const factors = Array.isArray(r.factors) ? (r.factors as unknown as FactorEntry[]) : [];
    for (const f of factors) {
      if (typeof f.delta !== "number") continue;
      if (Math.abs(f.delta) >= 5) {
        bigDeltas.push({
          label: f.label,
          delta: f.delta,
          baseline: r.baseline,
          pred: r.predictedMid,
          player: `${r.player.firstName} ${r.player.lastName}`,
        });
      }
    }
  }
  // Bucket by label, count and report.
  const labelStats = new Map<string, { count: number; deltas: number[]; examples: BigDeltaRec[] }>();
  for (const b of bigDeltas) {
    if (!labelStats.has(b.label)) labelStats.set(b.label, { count: 0, deltas: [], examples: [] });
    const s = labelStats.get(b.label)!;
    s.count++;
    s.deltas.push(b.delta);
    if (s.examples.length < 3) s.examples.push(b);
  }
  const sortedLabels = [...labelStats.entries()].sort((a, b) => b[1].count - a[1].count);
  console.log(`\nLabels firing with |delta| ≥ 5 PPG on points (recent 14d, top 12):`);
  console.log(`${"label".padEnd(45)} ${"count".padStart(5)} ${"avg".padStart(7)} ${"max".padStart(7)}`);
  for (const [label, s] of sortedLabels.slice(0, 12)) {
    const avg = s.deltas.reduce((a, b) => a + b, 0) / s.deltas.length;
    const max = s.deltas.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
    console.log(
      `  ${label.slice(0, 44).padEnd(45)} ${s.count.toString().padStart(5)} ${avg.toFixed(2).padStart(7)} ${max.toFixed(2).padStart(7)}`,
    );
  }
  console.log(`\nFew worst-individual examples (single factor moving projection a lot):`);
  bigDeltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  for (const b of bigDeltas.slice(0, 8)) {
    console.log(
      `  ${b.player.padEnd(28)} pred=${b.pred.toFixed(1).padStart(5)} base=${b.baseline.toFixed(1).padStart(5)} | "${b.label}" delta=${b.delta.toFixed(2)}`,
    );
  }
  if (bigDeltas.length === 0) console.log("  (none — single-factor magnitudes are reasonable)");

  // ────────────────────────────────────────────────────────────────
  // 3. TOTAL OVER/UNDER ACCURACY
  //    Compute per-game predicted total (sum of player predictedMid
  //    for both teams' top contributors) vs actual total, look at
  //    residuals. Are we systematically too high? Too low?
  // ────────────────────────────────────────────────────────────────
  console.log("\n\n[3] GAME TOTAL OVER/UNDER ACCURACY");
  console.log("-".repeat(80));
  const finishedGames = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 30 * 86_400_000) },
    },
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    take: 100,
    orderBy: { date: "desc" },
  });
  console.log(`Reconciled finished games (last 30d): ${finishedGames.length}`);

  type GameResid = {
    gameId: string;
    label: string;
    actual: number;
    predicted: number;
    resid: number;
  };
  const gameResids: GameResid[] = [];
  for (const g of finishedGames) {
    // Sum the predictedMid of all points predictions for this game,
    // weighted by leaning toward the actual (not perfect proxy for
    // game total — but the systematic direction is what we care about).
    const props = await p.playerPropPrediction.findMany({
      where: { gameId: g.id, stat: "points", reconciledAt: { not: null }, dnp: false },
      select: { predictedMid: true, actualValue: true },
    });
    if (props.length < 8) continue; // need both teams represented
    const predTotal = props.reduce((a, b) => a + b.predictedMid, 0);
    const actualTotal = (g.homeScore ?? 0) + (g.awayScore ?? 0);
    // Pred total of just the players we have props for is a partial
    // sum; the absolute number is meaningless. What's meaningful is
    // whether OUR predicted points sum scales linearly with the actual
    // game total — a systematic high/low bias would show in the
    // residual of (sum of predicted) vs (proportional team scoring).
    // Better: compute mean predicted per player and compare to actual
    // mean per player.
    const meanPred = predTotal / props.length;
    const meanActual = props.reduce((a, b) => a + (b.actualValue ?? 0), 0) / props.length;
    const resid = meanActual - meanPred;
    gameResids.push({
      gameId: g.id,
      label: `${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation} (${g.date.toISOString().slice(0, 10)})`,
      actual: actualTotal,
      predicted: meanPred * (props.length === 0 ? 1 : 0) + 0, // placeholder
      resid,
    });
    void resid;
  }
  // Sort by abs residual
  gameResids.sort((a, b) => Math.abs(b.resid) - Math.abs(a.resid));
  console.log(`\nWorst per-player-mean predicted-vs-actual on points (top 10):`);
  console.log(`${"game".padEnd(35)} ${"actual_total".padStart(13)} ${"meanResid_PPG".padStart(15)}`);
  for (const g of gameResids.slice(0, 10)) {
    console.log(
      `  ${g.label.padEnd(35)} ${g.actual.toString().padStart(13)} ${g.resid.toFixed(2).padStart(15)}`,
    );
  }
  if (gameResids.length > 0) {
    const meanResid =
      gameResids.reduce((a, b) => a + b.resid, 0) / gameResids.length;
    const meanAbsResid =
      gameResids.reduce((a, b) => a + Math.abs(b.resid), 0) / gameResids.length;
    console.log(
      `\nOVERALL: meanResid=${meanResid.toFixed(2)} PPG (${meanResid > 0 ? "model UNDER-predicts" : "model OVER-predicts"})`,
    );
    console.log(`         meanAbsResid=${meanAbsResid.toFixed(2)} PPG`);
  }

  // ────────────────────────────────────────────────────────────────
  // 4. PER-FACTOR DIRECTIONAL BIAS (re-run with fresh data)
  //    If a factor consistently fires on rows where actual > predicted,
  //    its calibration scale is too aggressive (we're suppressing too
  //    much) or it's going the wrong way.
  // ────────────────────────────────────────────────────────────────
  console.log("\n\n[4] PER-FACTOR DIRECTIONAL BIAS (top 15 by misalignment)");
  console.log("-".repeat(80));
  const reconciledRows = await p.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      dnp: { not: true },
      actualValue: { not: null },
    },
    select: { stat: true, predictedMid: true, actualValue: true, factors: true },
  });
  type Bucket = { fires: number; sumResid: number };
  const byLabel = new Map<string, Bucket>();
  for (const r of reconciledRows) {
    if (r.actualValue == null) continue;
    const resid = r.actualValue - r.predictedMid;
    const labels = new Set(
      Array.isArray(r.factors)
        ? (r.factors as unknown as FactorEntry[])
            .map((f) => (f?.label ?? "").replace(/^(Points|Rebounds|Assists|Threes)\s*·\s*/i, ""))
            .filter(Boolean)
        : [],
    );
    for (const l of labels) {
      const cur = byLabel.get(l) ?? { fires: 0, sumResid: 0 };
      cur.fires++;
      cur.sumResid += resid;
      byLabel.set(l, cur);
    }
  }
  const ranked = [...byLabel.entries()]
    .filter(([, b]) => b.fires >= 8)
    .map(([l, b]) => ({ label: l, fires: b.fires, meanResid: b.sumResid / b.fires }))
    .sort((a, b) => Math.abs(b.meanResid) - Math.abs(a.meanResid));
  console.log(`\n${"label".padEnd(45)} ${"fires".padStart(6)} ${"meanResid".padStart(11)}`);
  for (const r of ranked.slice(0, 15)) {
    const arrow = r.meanResid > 0 ? "↑ over-suppressed" : "↓ over-boosted";
    console.log(
      `  ${r.label.slice(0, 44).padEnd(45)} ${r.fires.toString().padStart(6)} ${r.meanResid.toFixed(2).padStart(11)}  ${arrow}`,
    );
  }

  await p.$disconnect();
})();
