// Catalog every distinct factor label that has fired in reconciled
// data, with fire count + mean residual. Confirms whether 3-in-4 and
// 4-in-6 ever fired empirically in our sample.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

interface F {
  label: string;
  delta: number;
}

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const rows = await p.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      actualValue: { not: null },
      dnp: false,
    },
    select: { stat: true, predictedMid: true, actualValue: true, factors: true },
  });
  const counts = new Map<string, { fires: number; sumPred: number; sumAct: number }>();
  for (const r of rows) {
    if (r.actualValue == null) continue;
    const resid = r.actualValue - r.predictedMid;
    const factors = Array.isArray(r.factors) ? (r.factors as unknown as F[]) : [];
    for (const f of factors) {
      const key = (f.label ?? "").replace(/^(Points|Rebounds|Assists|Threes)\s*·\s*/i, "");
      if (!key) continue;
      const c = counts.get(key) ?? { fires: 0, sumPred: 0, sumAct: 0 };
      c.fires++;
      c.sumPred += f.delta;
      c.sumAct += resid;
      counts.set(key, c);
    }
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1].fires - a[1].fires);
  console.log(
    `\n${"label".padEnd(45)} ${"fires".padStart(6)} ${"meanPred".padStart(9)} ${"meanAct".padStart(8)} ${"rawScale".padStart(9)}`,
  );
  for (const [k, v] of sorted) {
    const meanPred = v.sumPred / v.fires;
    const meanAct = v.sumAct / v.fires;
    const rawScale =
      Math.abs(meanPred) > 0.01 ? (meanAct / meanPred).toFixed(2) : "—";
    console.log(
      `${k.slice(0, 45).padEnd(45)} ${String(v.fires).padStart(6)} ${meanPred.toFixed(2).padStart(9)} ${meanAct.toFixed(2).padStart(8)} ${rawScale.padStart(9)}`,
    );
  }
  console.log(`\nTotal distinct labels: ${counts.size}`);
  // Specifically check schedule-density labels
  const interesting = [
    "Compressed schedule (3-in-4)",
    "Compressed schedule (4-in-6)",
    "Back-to-back",
    "Long road trip leg",
    "Altitude (visitor)",
    "Day game",
    "Time-zone shift B2B",
    "First game back home",
  ];
  console.log(`\nSpecific schedule-related factors:`);
  for (const l of interesting) {
    const c = counts.get(l);
    console.log(`  ${l.padEnd(40)}  ${c ? `fires=${c.fires}` : "NEVER FIRED"}`);
  }
  await p.$disconnect();
})();
