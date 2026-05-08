// One-shot diagnostic: print the calibration scales for any factor
// keys mentioning Cooling/Heating. Used to verify whether the empirical
// 2-3× under-firing is being corrected by the existing per-factor
// calibration loop.

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getFactorCorrections } from "../services/analytics/playerPropCalibration";

(async () => {
  const fs = await import("fs");
  let raw = fs.readFileSync("../../deploy/.azure-state.json", "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const NEON = JSON.parse(raw).databaseUrl;
  const p = new PrismaClient({ datasourceUrl: NEON });
  const c = await getFactorCorrections(p);
  // The correction object is itself the flat factor map (key = ID,
  // value = { scale, samples, rawScale, hitRate }). No "factors"
  // wrapper.
  const factors = c as unknown as Record<
    string,
    { scale?: number; samples?: number; rawScale?: number | null; hitRate?: number | null }
  >;
  if (factors) {
    const keys = Object.keys(factors);
    console.log(`Total factor keys: ${keys.length}`);
    const matches = keys.filter((k) => /cool|heat/i.test(k));
    console.log(`Matching cool/heat: ${matches.length}`);
    for (const k of matches.sort()) {
      console.log(`  ${k} -> ${JSON.stringify(factors[k])}`);
    }
    if (matches.length === 0) {
      console.log("Sample factor keys (first 10):");
      for (const k of keys.slice(0, 10)) {
        console.log(`  ${k} -> ${JSON.stringify(factors[k])}`);
      }
    } else {
      // Detailed dump of every cooling/heating scale entry sorted by sample count.
      console.log("\n=== All Cooling/Heating scale entries by sample count ===");
      const entries = matches.map((k) => {
        const v = factors[k] as { scale?: number; samples?: number; rawScale?: number | null };
        return { k, scale: v.scale ?? 1, samples: v.samples ?? 0, raw: v.rawScale };
      });
      entries.sort((a, b) => b.samples - a.samples);
      for (const e of entries.slice(0, 40)) {
        console.log(
          `  scale=${e.scale.toFixed(3)} raw=${e.raw == null ? "null" : e.raw.toFixed(3)} n=${e.samples}  ${e.k}`,
        );
      }
    }
  } else {
    console.log("Full struct:", JSON.stringify(c, null, 2).slice(0, 2000));
  }
  await p.$disconnect();
})();
