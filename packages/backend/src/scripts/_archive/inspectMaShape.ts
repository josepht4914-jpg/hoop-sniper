// Debug what shape modelProjection.playerProjections has
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const ma = await p.matchupAnalysis.findFirst({
    orderBy: { generatedAt: "desc" },
    select: { generatedAt: true, modelProjection: true, playerProjections: true, gameId: true },
  });
  if (!ma) { console.log("no ma"); return; }
  console.log("Generated:", ma.generatedAt.toISOString());
  console.log("\n--- modelProjection structure ---");
  const mp = ma.modelProjection as Record<string, unknown> | null;
  if (mp) {
    console.log("Top-level keys:", Object.keys(mp));
    const pp = (mp as { playerProjections?: unknown[] }).playerProjections;
    if (Array.isArray(pp) && pp.length > 0) {
      const sample = pp[0] as Record<string, unknown>;
      console.log("\nFirst playerProjection keys:", Object.keys(sample));
      const props = (sample as { props?: unknown[] }).props;
      if (Array.isArray(props) && props.length > 0) {
        const firstProp = props[0] as Record<string, unknown>;
        console.log("\nFirst prop keys:", Object.keys(firstProp));
        const factors = (firstProp as { factors?: unknown[] }).factors;
        console.log("\nFirst prop has", Array.isArray(factors) ? factors.length : 0, "factors");
        if (Array.isArray(factors) && factors.length > 0) {
          console.log("Sample factor labels:");
          for (const f of factors.slice(0, 8)) {
            const fo = f as { label?: string; delta?: number };
            console.log(`  ${fo.label} ${(fo.delta ?? 0).toFixed(2)}`);
          }
        }
      }
    }
  }
  console.log("\n--- playerProjections structure ---");
  const lpp = ma.playerProjections as unknown[];
  if (Array.isArray(lpp) && lpp.length > 0) {
    const sample = lpp[0] as Record<string, unknown>;
    console.log("First playerProjection keys:", Object.keys(sample));
    const projections = sample.projections as unknown[] | undefined;
    if (Array.isArray(projections) && projections.length > 0) {
      const fp = projections[0] as Record<string, unknown>;
      console.log("\nFirst nested projection keys:", Object.keys(fp));
      const factors = fp.factors as unknown[] | undefined;
      if (Array.isArray(factors)) {
        console.log("Sample factor labels for stat", fp.stat, ":");
        for (const f of factors.slice(0, 10)) {
          const fo = f as { label?: string; delta?: number };
          console.log(`  ${fo.label} ${(fo.delta ?? 0).toFixed(2)}`);
        }
      }
    }
    // Search ALL projections for OpPE factors
    let opCount = 0;
    for (const p of lpp) {
      const pp = p as { name?: string; projections?: Array<{ stat?: string; factors?: Array<{ label?: string; delta?: number }> }> };
      for (const proj of pp.projections ?? []) {
        for (const f of proj.factors ?? []) {
          if (f.label && (f.label.startsWith("Suppressed by") || f.label.startsWith("Boosted vs"))) {
            opCount++;
            console.log(`OPE FIRE: ${pp.name} ${proj.stat} ${f.label} ${(f.delta ?? 0).toFixed(2)}`);
          }
        }
      }
    }
    console.log(`\nTotal OpPE factor fires across all players: ${opCount}`);
  }
  await p.$disconnect();
})();
