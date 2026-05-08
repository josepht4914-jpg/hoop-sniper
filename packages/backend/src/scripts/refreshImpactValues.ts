// One-shot: pull BPM from Basketball Reference, recompute every
// player's impactValue, and write back. Idempotent — safe to re-run.
// Schedule weekly in production (BPM doesn't drift much within a
// week mid-season; once per week keeps things fresh during late-
// season role changes / playoff rotation tightening without
// hammering BBR).
//
// Usage: npx tsx src/scripts/refreshImpactValues.ts [seasonYear]
import dotenv from "dotenv";
dotenv.config({ override: true });
import { refreshImpactValuesFromBpm } from "../services/ingest/nbaAdvancedPlayerStats";

(async () => {
  const seasonYear = process.argv[2] ? parseInt(process.argv[2], 10) : undefined;
  console.log(
    `Pulling BPM from Basketball Reference${seasonYear ? ` (season ${seasonYear})` : ""}...`,
  );
  const t0 = Date.now();
  try {
    const r = await refreshImpactValuesFromBpm(
      seasonYear ? { seasonYear } : {},
    );
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`Done in ${dt}s.`);
    console.log(`  rows scraped:    ${r.rowsScraped}`);
    console.log(`  rows matched:    ${r.rowsMatched}`);
    console.log(`  players updated: ${r.playersUpdated}`);
    if (r.unmatchedSample.length > 0) {
      console.log(`  unmatched names (sample): ${r.unmatchedSample.join(", ")}`);
    }
    console.log(`\nTop impactValue updates:`);
    for (const u of r.topUpdates) {
      console.log(
        `  ${u.name.padEnd(28)} BPM ${u.bpm.toFixed(1).padStart(5)} → impactValue ${u.impactValue}`,
      );
    }
  } catch (e) {
    console.error(`Failed: ${(e as Error).message}`);
    process.exit(1);
  }
})();
