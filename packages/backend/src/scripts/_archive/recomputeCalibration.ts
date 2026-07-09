// Force calibration recompute now (don't wait for the next scheduler
// tick). Run this immediately after a calibration-architecture change
// like the SCALE_MAX bump so the new bounds take effect on tonight's
// slate.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { getFactorCorrections } from "../services/analytics/playerPropCalibration";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("Forcing factor calibration recompute…");
  const t0 = Date.now();
  const corrections = await getFactorCorrections(p);
  console.log(
    `Done in ${((Date.now() - t0) / 1000).toFixed(1)}s. ${Object.keys(corrections).length} factor entries computed.`,
  );
  // Print top-impact corrections so user can see what changed
  const sorted = Object.entries(corrections)
    .filter(([, v]) => v.samples >= 30)
    .map(([k, v]) => ({ key: k, scale: v.scale, samples: v.samples }))
    .sort((a, b) => Math.abs(b.scale - 1) - Math.abs(a.scale - 1));
  console.log("\nTop-impact corrections (sorted by |scale-1|):");
  for (const r of sorted.slice(0, 20)) {
    console.log(`  ${r.key.padEnd(50)}  scale=${r.scale.toFixed(2)}  n=${r.samples}`);
  }
  await p.$disconnect();
})();
