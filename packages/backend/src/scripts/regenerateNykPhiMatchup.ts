// Regenerate the matchup analysis for tonight's NYK @ PHI game so we
// can read the new (post-game-2-aware) projected margin.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const tonight = await p.game.findUnique({
    where: { externalId: "nbagame_0042500213" },
    select: { id: true, date: true },
  });
  if (!tonight) throw new Error("Tonight game not found");
  console.log(`Regenerating matchup for game ${tonight.id} (${tonight.date.toISOString()})...`);
  const t0 = Date.now();
  // analyzeMatchup reads cached MA if present; clear it first to force regen.
  await p.matchupAnalysis.deleteMany({ where: { gameId: tonight.id } });
  const result = await analyzeMatchup(p, tonight.id);
  console.log(`  done in ${Date.now() - t0}ms`);
  const mp = (result.modelProjection ?? {}) as { impliedMargin?: number; impliedTotal?: number };
  console.log(
    `  modelProjection.impliedMargin = ${mp.impliedMargin?.toFixed(2) ?? "?"} (positive = HOME (PHI) favored, negative = AWAY (NYK) favored)`,
  );
  console.log(`  modelProjection.impliedTotal  = ${mp.impliedTotal?.toFixed(2) ?? "?"}`);
  console.log(`  homeMismatchScore = ${result.homeMismatchScore?.toFixed(3)}`);
  console.log(`  awayMismatchScore = ${result.awayMismatchScore?.toFixed(3)}`);
  await p.$disconnect();
})();
