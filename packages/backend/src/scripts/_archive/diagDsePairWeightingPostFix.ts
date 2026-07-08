// Post-fix verification: with gamesObserved populated and analyzer
// using avgPossessionsPerGame, what does the dataset-wide inflation
// distribution look like now? Should be ~1.0× across the board for
// pair lookups (position-fallback uses a 25% heuristic so its
// effective scaling is intentionally fixed and won't be at 1.0×).
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const PAIR_MIN_SAMPLES = 15;

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const dse = await p.defenderShooterEffect.findMany({
    where: { samples: { gte: PAIR_MIN_SAMPLES } },
    select: {
      defenderId: true,
      shooterId: true,
      samples: true,
      partialPossessions: true,
      gamesObserved: true,
      shrunkPtsDelta: true,
    },
  });
  console.log(`Eligible DSE pairs: ${dse.length}`);
  let zeroGames = dse.filter((d) => d.gamesObserved === 0).length;
  console.log(`Pairs with gamesObserved=0 (legacy / unfixed): ${zeroGames}`);

  // For each pair, compute the NEW effective scale (avgPossessionsPerGame / 100)
  // vs the OLD (60 / 100). Inflation = old / new.
  const rows: Array<{
    pair: string;
    avgPossPerGame: number;
    oldScale: number;
    newScale: number;
    inflation: number; // old / new — how many times larger the OLD code was
    samples: number;
  }> = [];
  for (const d of dse) {
    if (d.gamesObserved === 0) continue;
    const avgPossPerGame = d.partialPossessions / d.gamesObserved;
    const oldScale = 60 / 100; // old code assumed shooter's full-game poss
    const newScale = avgPossPerGame / 100;
    if (newScale === 0) continue;
    rows.push({
      pair: `${d.defenderId.slice(-6)}→${d.shooterId.slice(-6)}`,
      avgPossPerGame,
      oldScale,
      newScale,
      inflation: oldScale / newScale,
      samples: d.samples,
    });
  }

  console.log(`\n=== Post-fix: how much SMALLER are factors now? ===`);
  console.log(`(inflation = old_scale / new_scale; >1 means OLD overstated by that factor)`);
  const buckets = [
    { label: "≤1× (no change or now smaller)",    lo: 0,    hi: 1.0001 },
    { label: "1.0–1.5× (mild reduction)",          lo: 1.0001, hi: 1.5 },
    { label: "1.5–3× (notable reduction)",         lo: 1.5,  hi: 3.0 },
    { label: "3–6× (major reduction)",             lo: 3.0,  hi: 6.0 },
    { label: "6–12× (severe reduction)",           lo: 6.0,  hi: 12.0 },
    { label: ">12× (was broken; now collapsed)",   lo: 12.0, hi: Infinity },
  ];
  for (const b of buckets) {
    const n = rows.filter((r) => r.inflation > b.lo && r.inflation <= b.hi).length;
    const pct = ((n / rows.length) * 100).toFixed(1);
    const bar = "█".repeat(Math.round(n / Math.max(1, rows.length / 50)));
    console.log(`  ${b.label.padEnd(38)}  ${String(n).padStart(4)} pairs (${pct.padStart(5)}%)  ${bar}`);
  }

  console.log(`\n=== Pairs that USED to fire as factors but no longer will ===`);
  console.log(`(switching residue: applied delta was ≥0.3 PPG under old, <0.3 PPG under new)`);
  let dropoutCount = 0;
  for (const d of dse) {
    if (d.gamesObserved === 0) continue;
    const oldDelta = Math.abs(d.shrunkPtsDelta * (60 / 100));
    const newDelta = Math.abs(d.shrunkPtsDelta * (d.partialPossessions / d.gamesObserved / 100));
    if (oldDelta >= 0.3 && newDelta < 0.3) dropoutCount++;
  }
  console.log(`  ${dropoutCount} pairs would drop below 0.3 PPG emit threshold (== silenced switching residue)`);

  console.log(`\n=== Pairs still firing meaningfully (samples ≥25, new delta ≥0.3 PPG) ===`);
  const strong = dse
    .filter((d) => d.gamesObserved > 0 && d.samples >= 25)
    .map((d) => ({
      defenderId: d.defenderId,
      shooterId: d.shooterId,
      avgPossPerGame: d.partialPossessions / d.gamesObserved,
      newDelta: d.shrunkPtsDelta * (d.partialPossessions / d.gamesObserved / 100),
      shrunkPtsDelta: d.shrunkPtsDelta,
    }))
    .filter((d) => Math.abs(d.newDelta) >= 0.3)
    .sort((a, b) => Math.abs(b.newDelta) - Math.abs(a.newDelta));

  console.log(`  ${strong.length} pairs still meaningful → real sustained matchups remain`);

  // Resolve names for top 10
  const topIds = new Set([...strong.slice(0, 10).flatMap((s) => [s.defenderId, s.shooterId])]);
  const players = await p.player.findMany({
    where: { id: { in: [...topIds] } },
    select: { id: true, lastName: true },
  });
  const nameOf = new Map(players.map((p) => [p.id, p.lastName]));
  console.log(`\n  Top 10 strongest remaining factors:`);
  for (const s of strong.slice(0, 10)) {
    const dn = nameOf.get(s.defenderId) ?? "?";
    const sn = nameOf.get(s.shooterId) ?? "?";
    console.log(
      `    ${dn.padEnd(15)} on ${sn.padEnd(15)}  per-100=${s.shrunkPtsDelta.toFixed(2)}  ` +
      `× ${s.avgPossPerGame.toFixed(1)}/100 = ${s.newDelta.toFixed(2)} PPG`,
    );
  }

  await p.$disconnect();
})();
