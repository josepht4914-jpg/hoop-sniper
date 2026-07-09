// For the top-N most-sampled OPPOSING-team defender-shooter pairs,
// show what each scaling method emits as the per-game points delta.
// Used to sanity-check the proposed hybrid.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

// Mirror existing constants from analyzer
const SAMPLE_DENSITY_FULL = 50;
const SAMPLE_DENSITY_FLOOR = 15;
const ASSUMED_FULL_POSS = 60; // shooter's typical per-game personal possessions

function oldScale(samples: number): number {
  // Old: (60 / 100) × sampleDensityScale (residualScale=1 for sim)
  const sampleDensityScale = Math.min(
    1,
    Math.max(SAMPLE_DENSITY_FLOOR / SAMPLE_DENSITY_FULL, samples / SAMPLE_DENSITY_FULL),
  );
  return (ASSUMED_FULL_POSS / 100) * sampleDensityScale;
}

function newScale(avgPossPerGame: number): number {
  return avgPossPerGame / 100;
}

function hybridScale(samples: number, avgPossPerGame: number): number {
  if (samples >= 100) {
    return ASSUMED_FULL_POSS / 100; // primary: full-game
  } else if (samples >= 50) {
    const blended = (avgPossPerGame + ASSUMED_FULL_POSS) / 2;
    return blended / 100;
  } else {
    return avgPossPerGame / 100;
  }
}

// V2 — agent-recommended formula:
// scale = directShare × inflationFactor (capturing deterrence on non-
// direct possessions). Continuous Bayesian credibility weighting on
// the inflation factor so there are no cliff effects.
function credibilityScale(samples: number, avgPossPerGame: number): number {
  const directShare = avgPossPerGame / 100;
  const DETERRENCE_K = 200; // community consensus pair-stability prior
  const MAX_INFLATION = 2.5; // upper bound for elite primary defender
  const credibility = samples / (samples + DETERRENCE_K);
  const inflationFactor = 1.0 + credibility * (MAX_INFLATION - 1.0);
  return directShare * inflationFactor;
}

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Top 50 by samples, opposing-team only
  const dse = await p.defenderShooterEffect.findMany({
    orderBy: { samples: "desc" },
    take: 200, // pull more, filter to opposing
    select: {
      defenderId: true,
      shooterId: true,
      samples: true,
      partialPossessions: true,
      gamesObserved: true,
      shrunkPtsDelta: true,
      defender: { select: { lastName: true, teamId: true } },
      shooter: { select: { lastName: true, teamId: true } },
    },
  });
  const opposing = dse.filter(
    (d) =>
      d.defender.teamId &&
      d.shooter.teamId &&
      d.defender.teamId !== d.shooter.teamId,
  );
  console.log(`Top opposing pairs (filtered from ${dse.length} → ${opposing.length}, current rosters)\n`);

  console.log(
    `${"Pair".padEnd(35)}  ${"samples".padStart(7)}  ${"poss/g".padStart(7)}  ${"per100".padStart(7)}  ${"OLD".padStart(7)}  ${"NEW".padStart(7)}  ${"HYB1".padStart(7)}  ${"CRED".padStart(7)}  ${"infl".padStart(5)}`,
  );
  console.log("-".repeat(115));
  for (const r of opposing.slice(0, 30)) {
    const avgPoss = r.gamesObserved > 0 ? r.partialPossessions / r.gamesObserved : 0;
    const oldDelta = r.shrunkPtsDelta * oldScale(r.samples);
    const newDelta = r.shrunkPtsDelta * newScale(avgPoss);
    const hybDelta = r.shrunkPtsDelta * hybridScale(r.samples, avgPoss);
    const credDelta = r.shrunkPtsDelta * credibilityScale(r.samples, avgPoss);
    const cred = r.samples / (r.samples + 200);
    const infl = 1.0 + cred * 1.5;
    const pair = `${r.defender.lastName}→${r.shooter.lastName}`.slice(0, 33);
    console.log(
      `  ${pair.padEnd(33)}  ${r.samples.toFixed(0).padStart(7)}  ${avgPoss.toFixed(1).padStart(7)}  ${r.shrunkPtsDelta.toFixed(2).padStart(7)}  ${oldDelta.toFixed(2).padStart(7)}  ${newDelta.toFixed(2).padStart(7)}  ${hybDelta.toFixed(2).padStart(7)}  ${credDelta.toFixed(2).padStart(7)}  ${infl.toFixed(2).padStart(5)}`,
    );
  }

  // Distribution: how many emit > 0.3 PPG under each method?
  console.log(`\n=== How many pairs emit at all (≥ 0.3 PPG threshold)? ===`);
  let oldEmit = 0, newEmit = 0, hybEmit = 0;
  for (const r of opposing) {
    const avgPoss = r.gamesObserved > 0 ? r.partialPossessions / r.gamesObserved : 0;
    if (Math.abs(r.shrunkPtsDelta * oldScale(r.samples)) >= 0.3) oldEmit++;
    if (Math.abs(r.shrunkPtsDelta * newScale(avgPoss)) >= 0.3) newEmit++;
    if (Math.abs(r.shrunkPtsDelta * hybridScale(r.samples, avgPoss)) >= 0.3) hybEmit++;
  }
  console.log(`  OLD method:    ${oldEmit} of ${opposing.length} pairs (${((oldEmit / opposing.length) * 100).toFixed(0)}%)`);
  console.log(`  MY FIX:        ${newEmit} of ${opposing.length} pairs (${((newEmit / opposing.length) * 100).toFixed(0)}%)`);
  console.log(`  HYBRID:        ${hybEmit} of ${opposing.length} pairs (${((hybEmit / opposing.length) * 100).toFixed(0)}%)`);

  // Distribution of magnitudes (top end) under each method
  console.log(`\n=== Top-magnitude per-game deltas (max abs across all opposing pairs) ===`);
  let maxOld = 0, maxNew = 0, maxHyb = 0;
  let max5Old: number[] = [], max5New: number[] = [], max5Hyb: number[] = [];
  for (const r of opposing) {
    const avgPoss = r.gamesObserved > 0 ? r.partialPossessions / r.gamesObserved : 0;
    const o = Math.abs(r.shrunkPtsDelta * oldScale(r.samples));
    const n = Math.abs(r.shrunkPtsDelta * newScale(avgPoss));
    const h = Math.abs(r.shrunkPtsDelta * hybridScale(r.samples, avgPoss));
    maxOld = Math.max(maxOld, o);
    maxNew = Math.max(maxNew, n);
    maxHyb = Math.max(maxHyb, h);
    max5Old.push(o); max5New.push(n); max5Hyb.push(h);
  }
  max5Old.sort((a, b) => b - a); max5New.sort((a, b) => b - a); max5Hyb.sort((a, b) => b - a);
  console.log(`  OLD: max=${maxOld.toFixed(2)} PPG  top5 = [${max5Old.slice(0, 5).map((x) => x.toFixed(1)).join(", ")}]`);
  console.log(`  NEW: max=${maxNew.toFixed(2)} PPG  top5 = [${max5New.slice(0, 5).map((x) => x.toFixed(1)).join(", ")}]`);
  console.log(`  HYB: max=${maxHyb.toFixed(2)} PPG  top5 = [${max5Hyb.slice(0, 5).map((x) => x.toFixed(1)).join(", ")}]`);

  // Tier breakdown
  console.log(`\n=== Tier breakdown (current opposing pairs) ===`);
  const primary = opposing.filter((r) => r.samples >= 100).length;
  const secondary = opposing.filter((r) => r.samples >= 50 && r.samples < 100).length;
  const thin = opposing.filter((r) => r.samples < 50).length;
  console.log(`  PRIMARY   (samples ≥ 100): ${primary} pairs  → use full-game scaling`);
  console.log(`  SECONDARY (50-100):        ${secondary} pairs  → use blended scaling`);
  console.log(`  THIN      (< 50):          ${thin} pairs  → use direct-share scaling`);

  await p.$disconnect();
})();
