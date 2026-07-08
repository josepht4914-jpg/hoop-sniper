// Dataset-wide audit of the matchup-share weighting bug.
//
// For every emit-eligible (defender, shooter) pair in DSE, compare the
// model's effective scale (full-game possessions × sampleDensityScale)
// against the realistic scale (avg actual matchup share per game).
// Output a histogram of the inflation factor so we know how widespread
// the over-weighting is.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

// Mirror matchupAnalyzer.ts:3877–3888
const SAMPLE_DENSITY_FULL = 50;
const SAMPLE_DENSITY_FLOOR = 15;
const PAIR_MIN_SAMPLES = 15;

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // All DSE pairs that would actually be emitted at projection time
  // (samples ≥ PAIR_MIN_SAMPLES).
  const dse = await p.defenderShooterEffect.findMany({
    where: { samples: { gte: PAIR_MIN_SAMPLES } },
    select: {
      defenderId: true,
      shooterId: true,
      samples: true,
      partialPossessions: true,
      shrunkPtsDelta: true,
    },
  });
  console.log(`Eligible DSE pairs (samples ≥ ${PAIR_MIN_SAMPLES}): ${dse.length}`);

  // For each pair, count distinct games where they actually matched up.
  // Bulk-load to avoid N+1.
  const pairGameCounts = await p.playerDefenderMatchup.groupBy({
    by: ["defenderId", "shooterId"],
    _count: { gameId: true },
  });
  const gamesByPair = new Map<string, number>();
  for (const r of pairGameCounts) {
    gamesByPair.set(`${r.defenderId}::${r.shooterId}`, r._count.gameId);
  }

  // Need each shooter's MPG to compute the model's "full game possessions"
  // assumption. Use last-15 mpg from PlayerStats if present, else fall
  // back to a reasonable starter default.
  const shooterIds = [...new Set(dse.map((d) => d.shooterId))];
  const playerStats = await p.player.findMany({
    where: { id: { in: shooterIds } },
    select: { id: true, lastName: true },
  });
  const lastNameById = new Map(playerStats.map((p) => [p.id, p.lastName]));

  // Use a constant "league avg starter possessions" as the comparison
  // baseline rather than per-player mpg lookups (those add noise).
  // 32 mpg × pace 100 / 48 × 0.9 ≈ 60 personal possessions per game.
  const MODEL_ASSUMED_POSSESSIONS = 60;

  // Build the per-pair analysis
  type Row = {
    pair: string;
    samples: number;
    partialPoss: number;
    games: number;
    avgPossPerGame: number;
    modelEffectiveMultiplier: number; // (60/100) × sampleDensityScale
    realisticMultiplier: number; // avgPossPerGame / 100
    inflation: number; // model / realistic
    ptsDelta: number;
  };
  const rows: Row[] = [];
  for (const d of dse) {
    const games = gamesByPair.get(`${d.defenderId}::${d.shooterId}`) ?? 0;
    if (games === 0) continue;
    const avgPossPerGame = d.partialPossessions / games;
    const sampleDensityScale = Math.min(
      1,
      Math.max(SAMPLE_DENSITY_FLOOR / SAMPLE_DENSITY_FULL, d.samples / SAMPLE_DENSITY_FULL),
    );
    const modelEffectiveMultiplier =
      (MODEL_ASSUMED_POSSESSIONS / 100) * sampleDensityScale;
    const realisticMultiplier = avgPossPerGame / 100;
    const inflation =
      realisticMultiplier > 0
        ? modelEffectiveMultiplier / realisticMultiplier
        : Infinity;
    const shooterName = lastNameById.get(d.shooterId) ?? d.shooterId.slice(-6);
    const defenderName = lastNameById.get(d.defenderId) ?? d.defenderId.slice(-6);
    rows.push({
      pair: `${defenderName}→${shooterName}`,
      samples: d.samples,
      partialPoss: d.partialPossessions,
      games,
      avgPossPerGame,
      modelEffectiveMultiplier,
      realisticMultiplier,
      inflation,
      ptsDelta: d.shrunkPtsDelta,
    });
  }

  // Histogram of inflation factors
  console.log(`\n=== Inflation factor distribution (model_scale / realistic_scale) ===`);
  const buckets = [
    { label: "≤1.0× (correct or under)",         lo: 0,    hi: 1.0 },
    { label: "1.0–1.5× (mild over)",             lo: 1.0,  hi: 1.5 },
    { label: "1.5–3× (notable over)",            lo: 1.5,  hi: 3.0 },
    { label: "3–6× (major over)",                lo: 3.0,  hi: 6.0 },
    { label: "6–12× (severe over)",              lo: 6.0,  hi: 12.0 },
    { label: ">12× (broken)",                    lo: 12.0, hi: Infinity },
  ];
  const total = rows.length;
  for (const b of buckets) {
    const n = rows.filter((r) => r.inflation > b.lo && r.inflation <= b.hi).length;
    const pct = total > 0 ? ((n / total) * 100).toFixed(1) : "—";
    const bar = "█".repeat(Math.round(n / Math.max(1, total / 50)));
    console.log(`  ${b.label.padEnd(28)}  ${String(n).padStart(4)} pairs (${pct.padStart(5)}%)  ${bar}`);
  }

  // Highlight: the biggest emit-eligible inflations (samples ≥ 25 to
  // skip noise; we care about the pairs that ACTUALLY fire as factors)
  const emitting = rows.filter((r) => r.samples >= 25);
  console.log(`\n=== Top 15 most-inflated pairs (samples ≥ 25, the ones that actually fire) ===`);
  emitting
    .sort((a, b) => b.inflation - a.inflation)
    .slice(0, 15)
    .forEach((r) => {
      console.log(
        `  ${r.pair.padEnd(28)}  inflation=${r.inflation.toFixed(1)}×  ` +
        `samples=${r.samples.toFixed(0)} across ${r.games} games  ` +
        `(${r.avgPossPerGame.toFixed(1)} poss/game vs assumed ${MODEL_ASSUMED_POSSESSIONS})  ` +
        `applied delta ≈ ${(r.ptsDelta * r.modelEffectiveMultiplier).toFixed(2)} pts → realistic ≈ ${(r.ptsDelta * r.realisticMultiplier).toFixed(2)} pts`,
      );
    });

  // Median + p25/p75 so the user sees "what does an average pair look like"
  const inflations = emitting.map((r) => r.inflation).sort((a, b) => a - b);
  const median = inflations[Math.floor(inflations.length / 2)] ?? 0;
  const p25 = inflations[Math.floor(inflations.length * 0.25)] ?? 0;
  const p75 = inflations[Math.floor(inflations.length * 0.75)] ?? 0;
  console.log(`\n=== Summary stats (samples ≥ 25, n=${emitting.length}) ===`);
  console.log(`  p25 inflation: ${p25.toFixed(1)}×`);
  console.log(`  median inflation: ${median.toFixed(1)}×`);
  console.log(`  p75 inflation: ${p75.toFixed(1)}×`);
  console.log(`  mean inflation: ${(inflations.reduce((a, b) => a + b, 0) / inflations.length).toFixed(1)}×`);

  // Same-position vs cross-position breakdown
  console.log(`\n=== Are cross-position pairs (e.g. wing on big) more inflated? ===`);
  const samePosRows: number[] = [];
  const crossPosRows: number[] = [];
  const allPlayers = await p.player.findMany({
    where: { id: { in: [...shooterIds, ...new Set(dse.map((d) => d.defenderId))] } },
    select: { id: true, position: true },
  });
  const posById = new Map(allPlayers.map((p) => [p.id, (p.position ?? "").toUpperCase()]));
  for (const d of dse) {
    const games = gamesByPair.get(`${d.defenderId}::${d.shooterId}`) ?? 0;
    if (games === 0 || d.samples < 25) continue;
    const avgPossPerGame = d.partialPossessions / games;
    const realisticMultiplier = avgPossPerGame / 100;
    const sampleDensityScale = Math.min(
      1,
      Math.max(SAMPLE_DENSITY_FLOOR / SAMPLE_DENSITY_FULL, d.samples / SAMPLE_DENSITY_FULL),
    );
    const modelMultiplier = (MODEL_ASSUMED_POSSESSIONS / 100) * sampleDensityScale;
    const inflation = modelMultiplier / realisticMultiplier;
    const dpos = posById.get(d.defenderId) ?? "";
    const spos = posById.get(d.shooterId) ?? "";
    const isPureSamePos =
      (dpos.includes("G") && spos.includes("G")) ||
      (dpos === spos);
    if (isPureSamePos) samePosRows.push(inflation);
    else crossPosRows.push(inflation);
  }
  const med = (a: number[]) => (a.length === 0 ? 0 : a.sort((x, y) => x - y)[Math.floor(a.length / 2)]);
  console.log(`  Same-position pairs (n=${samePosRows.length}):  median inflation ${med(samePosRows).toFixed(1)}×`);
  console.log(`  Cross-position pairs (n=${crossPosRows.length}): median inflation ${med(crossPosRows).toFixed(1)}×`);

  await p.$disconnect();
})();
