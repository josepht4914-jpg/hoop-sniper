// Compare two snapshot JSON files (BEFORE vs AFTER) produced by
// snapshotCalibration.ts. Prints a side-by-side delta on the metrics
// the user cares about and flags any metric that got WORSE so we can
// catch regressions from the fix batch.
//
// Usage:
//   npx tsx src/scripts/diffSnapshots.ts /tmp/snap-before.json /tmp/snap-after.json
import { promises as fs } from "fs";

type Snapshot = {
  capturedAt: string;
  totals: {
    n: number;
    predSd: number;
    actSd: number;
    predRange: [number, number];
    actRange: [number, number];
    mae: number;
    signedBias: number;
    perGame: Array<{
      label: string;
      raw: number;
      cal: number;
      actual: number;
      err: number;
      book: number | null;
    }>;
  };
  margins: { mae: number; signedBias: number };
  winProb: { brier: number; n: number };
  pickRate: { hitsAgainstBook: number; n: number };
  playerProps: {
    overall: { n: number; mae: number; hitRate: number };
    perStat: Record<string, { n: number; mae: number; hitRate: number }>;
  };
};

function row(label: string, before: number, after: number, lowerBetter = true): void {
  const delta = after - before;
  const better = lowerBetter ? delta < 0 : delta > 0;
  const direction = delta === 0 ? "" : better ? "✓" : "⚠";
  console.log(
    `  ${label.padEnd(30)} ${before.toFixed(3).padStart(10)} → ${after.toFixed(3).padStart(10)}    Δ=${(delta > 0 ? "+" : "") + delta.toFixed(3)} ${direction}`,
  );
}

(async () => {
  const before = JSON.parse(await fs.readFile(process.argv[2], "utf-8")) as Snapshot;
  const after = JSON.parse(await fs.readFile(process.argv[3], "utf-8")) as Snapshot;

  console.log("=== SNAPSHOT DIFF ===");
  console.log(`before: ${before.capturedAt}`);
  console.log(`after:  ${after.capturedAt}\n`);

  console.log("-- GAME TOTALS --");
  row("predicted SD", before.totals.predSd, after.totals.predSd, false); // higher better
  row("actual SD", before.totals.actSd, after.totals.actSd, false);
  row("MAE", before.totals.mae, after.totals.mae);
  row("signed bias", Math.abs(before.totals.signedBias), Math.abs(after.totals.signedBias));
  console.log(
    `  predicted range:           [${before.totals.predRange[0].toFixed(1)}, ${before.totals.predRange[1].toFixed(1)}] → [${after.totals.predRange[0].toFixed(1)}, ${after.totals.predRange[1].toFixed(1)}]`,
  );
  console.log(
    `  actual range:              [${before.totals.actRange[0]}, ${before.totals.actRange[1]}] → [${after.totals.actRange[0]}, ${after.totals.actRange[1]}]`,
  );

  console.log("\n-- MARGINS --");
  row("MAE", before.margins.mae, after.margins.mae);
  row("|signed bias|", Math.abs(before.margins.signedBias), Math.abs(after.margins.signedBias));

  console.log("\n-- WIN PROB --");
  row("Brier", before.winProb.brier, after.winProb.brier);

  console.log("\n-- ATS PICK RATE --");
  const beforePct =
    before.pickRate.n > 0 ? before.pickRate.hitsAgainstBook / before.pickRate.n : 0;
  const afterPct =
    after.pickRate.n > 0 ? after.pickRate.hitsAgainstBook / after.pickRate.n : 0;
  row("rate", beforePct, afterPct, false);

  console.log("\n-- PLAYER PROPS (overall) --");
  row("MAE", before.playerProps.overall.mae, after.playerProps.overall.mae);
  row("hit rate", before.playerProps.overall.hitRate, after.playerProps.overall.hitRate, false);

  const allStats = new Set([
    ...Object.keys(before.playerProps.perStat),
    ...Object.keys(after.playerProps.perStat),
  ]);
  console.log("\n-- PLAYER PROPS (per stat) --");
  for (const stat of [...allStats].sort()) {
    const b = before.playerProps.perStat[stat];
    const a = after.playerProps.perStat[stat];
    if (!b || !a) continue;
    console.log(`  ${stat}:`);
    row("  MAE", b.mae, a.mae);
    row("  hit rate", b.hitRate, a.hitRate, false);
  }

  // Per-game diff. Match by label.
  const beforeMap = new Map(before.totals.perGame.map((g) => [g.label, g]));
  console.log("\n-- PER-GAME TOTALS DIFF --");
  console.log(
    `  ${"Game".padEnd(13)} ${"actual".padStart(7)}  ${"BEFORE".padStart(8)} ${"AFTER".padStart(8)}  ${"Δerr".padStart(7)}`,
  );
  for (const a of after.totals.perGame) {
    const b = beforeMap.get(a.label);
    if (!b) continue;
    const errBefore = Math.abs(b.cal - b.actual);
    const errAfter = Math.abs(a.cal - a.actual);
    const errDelta = errAfter - errBefore;
    const flag = errDelta > 0.5 ? "⚠" : errDelta < -0.5 ? "✓" : " ";
    console.log(
      `  ${a.label.padEnd(13)} ${String(a.actual).padStart(7)}  ${b.cal.toFixed(1).padStart(8)} ${a.cal.toFixed(1).padStart(8)}  ${(errDelta > 0 ? "+" : "") + errDelta.toFixed(2).padStart(6)} ${flag}`,
    );
  }

  console.log("\n-- WORSE? (regression flags) --");
  const worse: string[] = [];
  if (after.totals.mae > before.totals.mae + 0.1) worse.push(`totals MAE ↑ ${(after.totals.mae - before.totals.mae).toFixed(2)}`);
  if (after.margins.mae > before.margins.mae + 0.1) worse.push(`margins MAE ↑ ${(after.margins.mae - before.margins.mae).toFixed(2)}`);
  if (after.winProb.brier > before.winProb.brier + 0.005) worse.push(`Brier ↑ ${(after.winProb.brier - before.winProb.brier).toFixed(4)}`);
  if (after.playerProps.overall.mae > before.playerProps.overall.mae + 0.05)
    worse.push(`prop MAE ↑ ${(after.playerProps.overall.mae - before.playerProps.overall.mae).toFixed(2)}`);
  if (afterPct < beforePct - 0.02) worse.push(`pick rate ↓ ${((afterPct - beforePct) * 100).toFixed(1)}pp`);
  if (worse.length === 0) console.log("  (none)");
  else for (const w of worse) console.log(`  ⚠ ${w}`);
  console.log("");
})();
