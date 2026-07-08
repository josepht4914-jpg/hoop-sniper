// Concrete trace: does the multi → single fallback (Fix #H, since reverted)
// actually double-count threes/assists in a realistic scenario?
//
// I copy the relevant logic from matchupAnalyzer.ts verbatim and run
// it on synthetic inputs that match a real Brunson-vs-PHI shape.
// Expected outcome: with the "fallback only when length===0" gate,
// threes mutation count = 1. With the "fallback when result===0"
// gate, threes mutation count = 2 (double).
import dotenv from "dotenv";
dotenv.config({ override: false });

interface DefenderEffectLookup {
  defenderId: string;
  defenderName: string;
  samples: number;
  ptsDeltaPer100: number;
  threesDeltaPer100: number;
  astDeltaPer100: number;
  source: "pair" | "blend" | "position-fallback";
  avgPossessionsPerGame: number;
  expectedPossessions: number;
  fallbackMpg?: number;
}

interface StatProjection {
  stat: string;
  mid: number;
  low: number;
  high: number;
  baseline: number;
  factors: Array<{ label: string; delta: number; detail?: string }>;
}

const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const lastNameOf = (name: string) => name.split(" ").slice(-1)[0];

// Verbatim from matchupAnalyzer.ts:applyMultiDefenderEffectsToProjections
// Removed `baseline` param dependency — set residualScale=1 for trace
function applyMulti(
  projections: StatProjection[],
  defenders: DefenderEffectLookup[],
): number {
  const DETERRENCE_K = 200;
  const MAX_INFLATION = 2.5;
  const SIGNIFICANT_DELTA = 0.5;
  const ROLLUP_MIN_DELTA = 0.2;

  let appliedPointsDelta = 0;
  for (const sp of projections) {
    if (sp.stat !== "points" && sp.stat !== "threes" && sp.stat !== "assists") continue;
    type Contrib = { name: string; delta: number; per100: number };
    const contribs: Contrib[] = [];
    for (const d of defenders) {
      const per100 =
        sp.stat === "points"
          ? d.ptsDeltaPer100
          : sp.stat === "threes"
            ? d.threesDeltaPer100
            : d.astDeltaPer100;
      const residualScale = 1; // simplified for trace
      const credibility = d.samples / (d.samples + DETERRENCE_K);
      const inflationFactor = 1.0 + credibility * (MAX_INFLATION - 1.0);
      const scale = (d.avgPossessionsPerGame / 100) * inflationFactor * residualScale;
      const delta = per100 * scale;
      const minDust = sp.stat === "points" ? 0.05 : 0.02;
      if (Math.abs(delta) < minDust) continue;
      contribs.push({ name: d.defenderName, delta, per100 });
    }
    if (contribs.length === 0) continue;

    contribs.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    const sigThr = sp.stat === "points" ? SIGNIFICANT_DELTA : 0.15;
    const significant = contribs.filter((c) => Math.abs(c.delta) >= sigThr);
    const minor = contribs.filter((c) => Math.abs(c.delta) < sigThr);

    for (const c of significant) {
      const direction = c.delta < 0 ? "Tough" : "Soft";
      sp.mid = round(sp.mid + c.delta, 1);
      sp.low = round(sp.low + c.delta, 1);
      sp.high = round(sp.high + c.delta, 1);
      sp.factors.push({ label: `${direction} defender: ${lastNameOf(c.name)}`, delta: c.delta });
    }
    if (minor.length > 0) {
      const rollupDelta = minor.reduce((a, c) => a + c.delta, 0);
      if (Math.abs(rollupDelta) >= ROLLUP_MIN_DELTA) {
        sp.mid = round(sp.mid + rollupDelta, 1);
        sp.low = round(sp.low + rollupDelta, 1);
        sp.high = round(sp.high + rollupDelta, 1);
        sp.factors.push({ label: `Other defenders: rollup`, delta: rollupDelta });
      }
    }
    if (sp.stat === "points") {
      const minorDelta = minor.length > 0 ? minor.reduce((a, c) => a + c.delta, 0) : 0;
      const minorEmitted = Math.abs(minorDelta) >= ROLLUP_MIN_DELTA;
      appliedPointsDelta = significant.reduce((a, c) => a + c.delta, 0) + (minorEmitted ? minorDelta : 0);
    }
  }
  return appliedPointsDelta;
}

// Verbatim from matchupAnalyzer.ts:applyDefenderEffectToProjections (single-defender)
function applySingle(projections: StatProjection[], effect: DefenderEffectLookup | null): number {
  if (!effect) return 0;
  const residualScale = 1;
  const DETERRENCE_K = 200;
  const MAX_INFLATION = 2.5;
  const credibility = effect.samples / (effect.samples + DETERRENCE_K);
  const inflationFactor = 1.0 + credibility * (MAX_INFLATION - 1.0);
  const scale = (effect.avgPossessionsPerGame / 100) * inflationFactor * residualScale;
  const lastName = lastNameOf(effect.defenderName);

  let appliedPointsDelta = 0;
  for (const sp of projections) {
    if (sp.stat !== "points" && sp.stat !== "threes" && sp.stat !== "assists") continue;
    const per100 =
      sp.stat === "points"
        ? effect.ptsDeltaPer100
        : sp.stat === "threes"
          ? effect.threesDeltaPer100
          : effect.astDeltaPer100;
    const delta = per100 * scale;
    const minMagnitude = sp.stat === "points" ? 0.3 : 0.1;
    if (Math.abs(delta) < minMagnitude) continue;
    sp.mid = round(sp.mid + delta, 1);
    sp.low = round(sp.low + delta, 1);
    sp.high = round(sp.high + delta, 1);
    const direction = delta < 0 ? "Tough" : "Soft";
    sp.factors.push({ label: `${direction} defender: ${lastName}`, delta });
    if (sp.stat === "points") appliedPointsDelta = delta;
  }
  return appliedPointsDelta;
}

// =============================================================
// Synthetic scenario: Brunson tonight vs PHI
// =============================================================
//
// Crafted so that:
// - For POINTS: every defender's contrib is small (below the 0.5 PPG
//   significant threshold) AND below the 0.05 PPG dust threshold
//   → applyMulti returns appliedPointsDelta = 0 for points
// - For THREES: Edgecombe's contrib is large enough to be significant
//   → applyMulti pushes a "Soft defender: Edgecombe" factor and
//     mutates sp.mid for threes
//
// In this case, applyMulti returns 0 (from points) but has already
// mutated threes. If the buggy fallback ("if result === 0 then call
// applySingle") then runs, it would double-mutate threes.
const synth = {
  defenders: [
    {
      defenderId: "edgecombe",
      defenderName: "VJ Edgecombe",
      samples: 80,
      ptsDeltaPer100: 0.0,   // points contrib essentially 0
      threesDeltaPer100: -8, // strong threes signal
      astDeltaPer100: 0,
      source: "pair",
      avgPossessionsPerGame: 19,
      expectedPossessions: 60,
    } as DefenderEffectLookup,
    {
      defenderId: "oubre",
      defenderName: "Kelly Oubre Jr.",
      samples: 50,
      ptsDeltaPer100: 0,
      threesDeltaPer100: 0,
      astDeltaPer100: 0,
      source: "pair",
      avgPossessionsPerGame: 18,
      expectedPossessions: 60,
    } as DefenderEffectLookup,
  ],
};

function runScenario(label: string, gateMode: "length-only" | "fallback-on-zero") {
  console.log(`\n=== ${label}  (gate: ${gateMode}) ===`);
  const projections: StatProjection[] = [
    { stat: "points", mid: 26, low: 22, high: 30, baseline: 26, factors: [] },
    { stat: "threes", mid: 3.0, low: 2.0, high: 4.0, baseline: 3.0, factors: [] },
    { stat: "assists", mid: 7.0, low: 5.0, high: 9.0, baseline: 7.0, factors: [] },
  ];
  const initialThreesMid = projections[1].mid;

  // Same effect used for both multi and single fallback (single-defender
  // path picks the "primary" — top by samples — which is Edgecombe).
  const primary = synth.defenders[0];

  let result = 0;
  if (gateMode === "length-only") {
    if (synth.defenders.length > 0) {
      result = applyMulti(projections, synth.defenders);
    } else {
      result = applySingle(projections, primary);
    }
  } else {
    // The buggy fallback gate: also fall through if multi returned 0
    if (synth.defenders.length > 0) {
      result = applyMulti(projections, synth.defenders);
    }
    if (result === 0) {
      result = applySingle(projections, primary);
    }
  }

  console.log(`  applyMulti returned (= points delta): ${result.toFixed(2)}`);
  console.log(`  threes projection: ${initialThreesMid} → ${projections[1].mid}`);
  console.log(`  threes shift = ${(projections[1].mid - initialThreesMid).toFixed(2)}`);
  console.log(`  threes factors: ${projections[1].factors.map((f) => `${f.label} ${f.delta.toFixed(2)}`).join(", ")}`);
  return projections[1].mid - initialThreesMid;
}

const goodShift = runScenario("CURRENT (good): length-only gate", "length-only");
const buggyShift = runScenario("PROPOSED FIX H (BUGGY): fallback when result===0", "fallback-on-zero");

console.log(`\n=== Verdict ===`);
console.log(`  threes shift under length-only gate:  ${goodShift.toFixed(2)} PPG`);
console.log(`  threes shift under fallback-on-zero:  ${buggyShift.toFixed(2)} PPG`);
console.log(`  ratio: ${goodShift !== 0 ? (buggyShift / goodShift).toFixed(2) : "n/a"}×`);
if (Math.abs(buggyShift) > Math.abs(goodShift) * 1.5) {
  console.log(`  → DOUBLE-COUNT CONFIRMED. The buggy gate would have shifted threes by ${(buggyShift / goodShift).toFixed(1)}× more than the correct gate.`);
} else {
  console.log(`  → no double-count observed in this scenario`);
}
