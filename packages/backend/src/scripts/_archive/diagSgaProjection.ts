// Pull SGA's most recent PlayerPropPrediction rows + factor breakdowns
// to answer: why is the projection 34 PRA when his baseline is 42?
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const sga = await p.player.findFirst({
    where: { lastName: "Gilgeous-Alexander" },
    select: { id: true },
  });
  if (!sga) {
    console.log("SGA not found");
    return;
  }

  // Most recent predictions across all stats — sorted newest first.
  const preds = await p.playerPropPrediction.findMany({
    where: { playerId: sga.id },
    orderBy: { predictedAt: "desc" },
    take: 20,
    select: {
      stat: true,
      predictedLow: true,
      predictedMid: true,
      predictedHigh: true,
      baseline: true,
      bookLine: true,
      leaning: true,
      factors: true,
      predictedAt: true,
      gameId: true,
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });

  if (preds.length === 0) {
    console.log("No PlayerPropPrediction rows for SGA");
    return;
  }

  // Group by gameId, take the most recent game cluster
  const byGame = new Map<string, typeof preds>();
  for (const r of preds) {
    if (!byGame.has(r.gameId)) byGame.set(r.gameId, []);
    byGame.get(r.gameId)!.push(r);
  }
  const latestGameId = preds[0].gameId;
  const latestRows = byGame.get(latestGameId)!;
  const game = latestRows[0].game;

  console.log(`\n=== SGA most recent prediction set ===`);
  console.log(`Game: ${game.awayTeam.abbreviation}@${game.homeTeam.abbreviation} on ${game.date.toISOString().slice(0,10)}`);
  console.log(`Predicted at: ${latestRows[0].predictedAt.toISOString()}\n`);

  for (const r of latestRows) {
    console.log(`--- ${r.stat.toUpperCase()} ---`);
    console.log(`  baseline:    ${r.baseline.toFixed(2)}`);
    console.log(`  predictedMid: ${r.predictedMid.toFixed(2)}  (low ${r.predictedLow.toFixed(2)}, high ${r.predictedHigh.toFixed(2)})`);
    console.log(`  delta from baseline: ${(r.predictedMid - r.baseline).toFixed(2)}`);
    console.log(`  bookLine:    ${r.bookLine ?? "—"}`);
    console.log(`  leaning:     ${r.leaning}`);
    if (Array.isArray(r.factors)) {
      const cumulativeDelta = r.factors.reduce(
        (s: number, f: unknown) => {
          const d = (f as { delta?: number })?.delta;
          return typeof d === "number" ? s + d : s;
        },
        0,
      );
      console.log(`  factor count: ${r.factors.length}`);
      console.log(`  cumulative factor delta (sum, pre-clamp): ${cumulativeDelta.toFixed(2)}`);
      console.log(`  per-stat 18% cap: ±${(r.baseline * 0.18).toFixed(2)} (i.e. floor=${(r.baseline * 0.82).toFixed(2)})`);
      const hit18Cap = Math.abs(r.predictedMid - r.baseline) >= (r.baseline * 0.18 - 0.05);
      console.log(`  HIT 18% CAP? ${hit18Cap ? "YES — clamp is masking a more extreme model read" : "no"}`);
      console.log(`  factors (sorted by |delta| desc):`);
      const sorted = [...(r.factors as Array<{ label: string; delta: number; detail?: string }>)]
        .filter((f) => f && typeof f.delta === "number" && Math.abs(f.delta) >= 0.05)
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      for (const f of sorted) {
        const sign = f.delta >= 0 ? "+" : "";
        console.log(`    ${sign}${f.delta.toFixed(2).padStart(6)}  ${f.label.padEnd(40)} ${f.detail ? f.detail.slice(0, 80) : ""}`);
      }
    }
    console.log("");
  }

  // PRA reconstruction: sum the components if all three are present
  const points = latestRows.find(r => r.stat === "points");
  const rebs = latestRows.find(r => r.stat === "rebounds");
  const ast = latestRows.find(r => r.stat === "assists");
  const pra = latestRows.find(r => r.stat === "pra");
  if (points && rebs && ast) {
    const sumOfMids = points.predictedMid + rebs.predictedMid + ast.predictedMid;
    const sumOfBaselines = points.baseline + rebs.baseline + ast.baseline;
    console.log(`\n=== PRA reconstruction ===`);
    console.log(`Sum of component MIDS:     ${sumOfMids.toFixed(2)}`);
    console.log(`Sum of component BASELINES: ${sumOfBaselines.toFixed(2)}`);
    console.log(`Implied PRA delta:         ${(sumOfMids - sumOfBaselines).toFixed(2)}`);
    if (pra) {
      console.log(`Direct PRA prediction:     ${pra.predictedMid.toFixed(2)} (baseline ${pra.baseline.toFixed(2)}, delta ${(pra.predictedMid - pra.baseline).toFixed(2)})`);
    }
  }

  await p.$disconnect();
})();
