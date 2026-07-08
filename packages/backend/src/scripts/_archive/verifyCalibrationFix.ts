// Verify the calibration formula fix: re-run the backtest against
// 1,293 games and confirm that the new OLS-slope calibration produces
// a smaller marginScale (closer to 1.0) than the old mean-abs-ratio
// formula, AND that MAE improves vs the old behavior.
//
// This stresses the actual fix end-to-end:
//   1. Compute marginScale via OLD formula (mean-abs-ratio capped at MAX_SCALE)
//   2. Compute marginScale via NEW formula (OLS β, JS-shrunk, gated)
//   3. Apply each scale to the model's pre-calibration predictions
//   4. Compare MAE
//
// Also tests: HOME_COURT 85 → 62 reduction directly on the dataset.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const FORM_GAMES = 7;
const MIN_MARGIN_SCALE = 0.5;
const MAX_MARGIN_SCALE = 1.5;
const SHRINK_K = 100;

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const games = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 240 * 86_400_000) },
    },
    select: {
      id: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
    orderBy: { date: "asc" },
  });
  const eloRows = await p.eloHistory.findMany({
    select: { gameId: true, teamId: true, preRating: true },
  });
  const eloMap = new Map<string, Map<string, number>>();
  for (const r of eloRows) {
    const teamMap = eloMap.get(r.gameId) ?? new Map<string, number>();
    teamMap.set(r.teamId, r.preRating);
    eloMap.set(r.gameId, teamMap);
  }
  type Row = {
    actualMargin: number;
    homeEloPre: number;
    awayEloPre: number;
    homeForm: number;
    awayForm: number;
  };
  const dataset: Row[] = [];
  for (const g of games) {
    const teamElos = eloMap.get(g.id);
    const homeElo = teamElos?.get(g.homeTeamId);
    const awayElo = teamElos?.get(g.awayTeamId);
    if (homeElo == null || awayElo == null) continue;
    const homePrior = await p.game.findMany({
      where: {
        OR: [{ homeTeamId: g.homeTeamId }, { awayTeamId: g.homeTeamId }],
        homeScore: { not: null },
        date: { lt: g.date },
      },
      orderBy: { date: "desc" },
      take: FORM_GAMES,
      select: { homeTeamId: true, homeScore: true, awayScore: true },
    });
    const awayPrior = await p.game.findMany({
      where: {
        OR: [{ homeTeamId: g.awayTeamId }, { awayTeamId: g.awayTeamId }],
        homeScore: { not: null },
        date: { lt: g.date },
      },
      orderBy: { date: "desc" },
      take: FORM_GAMES,
      select: { homeTeamId: true, homeScore: true, awayScore: true },
    });
    if (homePrior.length < 3 || awayPrior.length < 3) continue;
    const margin = (gh: { homeTeamId: string; homeScore: number | null; awayScore: number | null }, teamId: string) => {
      if (gh.homeScore == null || gh.awayScore == null) return 0;
      return gh.homeTeamId === teamId ? gh.homeScore - gh.awayScore : gh.awayScore - gh.homeScore;
    };
    const homeForm = homePrior.reduce((a, gp) => a + margin(gp, g.homeTeamId), 0) / homePrior.length;
    const awayForm = awayPrior.reduce((a, gp) => a + margin(gp, g.awayTeamId), 0) / awayPrior.length;
    dataset.push({
      actualMargin: (g.homeScore ?? 0) - (g.awayScore ?? 0),
      homeEloPre: homeElo,
      awayEloPre: awayElo,
      homeForm,
      awayForm,
    });
  }
  const n = dataset.length;
  console.log(`Dataset: ${n} games\n`);

  // Helper: compute base prediction with given HOME_COURT
  const predict = (d: Row, homeCourt: number) => {
    const eloPart = (d.homeEloPre + homeCourt - d.awayEloPre) / 28;
    const formPart = Math.max(-3.5, Math.min(3.5, (d.homeForm - d.awayForm) * 0.12));
    return eloPart + formPart;
  };

  // === Test 1: OLD HOME_COURT=85 + OLD calibration (mean-abs-ratio) ===
  let preds_old = dataset.map((d) => predict(d, 85));
  let absSumPred = preds_old.reduce((a, p) => a + Math.abs(p), 0);
  let absSumAct = dataset.reduce((a, d) => a + Math.abs(d.actualMargin), 0);
  let oldRawScale = absSumPred > 0 ? absSumAct / absSumPred : 1;
  let oldScale = Math.max(MIN_MARGIN_SCALE, Math.min(MAX_MARGIN_SCALE, oldRawScale));
  let mae_old_nocal = preds_old.reduce((a, p, i) => a + Math.abs(dataset[i].actualMargin - p), 0) / n;
  let mae_old_withcal = preds_old.reduce((a, p, i) => a + Math.abs(dataset[i].actualMargin - p * oldScale), 0) / n;

  console.log("=== OLD: HOME_COURT=85 + mean-abs-ratio calibration ===");
  console.log(`  rawMarginScale: ${oldRawScale.toFixed(2)} (capped at ${oldScale.toFixed(2)})`);
  console.log(`  MAE no calibration: ${mae_old_nocal.toFixed(2)} PPG`);
  console.log(`  MAE WITH calibration: ${mae_old_withcal.toFixed(2)} PPG  ${mae_old_withcal > mae_old_nocal ? "← WORSE" : "← better"}`);

  // === Test 2: OLD HOME_COURT=85 + NEW calibration (OLS slope JS-shrunk) ===
  // Compute OLS slope with intercept
  const computeOLS = (preds: number[], n: number) => {
    let sumP = 0, sumA = 0, sumPP = 0, sumPA = 0;
    for (let i = 0; i < n; i++) {
      sumP += preds[i];
      sumA += dataset[i].actualMargin;
      sumPP += preds[i] ** 2;
      sumPA += preds[i] * dataset[i].actualMargin;
    }
    const meanP = sumP / n, meanA = sumA / n;
    const xVar = sumPP - n * meanP * meanP;
    const xyCov = sumPA - n * meanP * meanA;
    const beta = xVar > 0 ? xyCov / xVar : 1;
    const alpha = meanA - beta * meanP;
    let ssRes = 0;
    for (let i = 0; i < n; i++) ssRes += (dataset[i].actualMargin - (alpha + beta * preds[i])) ** 2;
    const mse = ssRes / Math.max(1, n - 2);
    const seBeta = xVar > 0 ? Math.sqrt(mse / xVar) : Infinity;
    return { beta, alpha, seBeta };
  };
  const { beta: beta_old85, alpha: alpha_old85, seBeta: seBeta_old85 } = computeOLS(preds_old, n);
  const shrunk_old85 = 1 + (n / (n + SHRINK_K)) * (beta_old85 - 1);
  const gated_old85 = Math.abs(shrunk_old85 - 1) > 2 * seBeta_old85 ? shrunk_old85 : 1;
  const newScale_old85 = Math.max(MIN_MARGIN_SCALE, Math.min(MAX_MARGIN_SCALE, gated_old85));
  let mae_new85 = preds_old.reduce((a, p, i) => a + Math.abs(dataset[i].actualMargin - p * newScale_old85), 0) / n;

  console.log("\n=== HOME_COURT=85 + NEW (OLS slope JS-shrunk, gated) calibration ===");
  console.log(`  raw OLS slope β: ${beta_old85.toFixed(3)}, α: ${alpha_old85.toFixed(2)}, SE(β): ${seBeta_old85.toFixed(3)}`);
  console.log(`  JS-shrunk slope: ${shrunk_old85.toFixed(3)}`);
  console.log(`  gate: |β-1|=${Math.abs(shrunk_old85 - 1).toFixed(3)} vs 2·SE=${(2 * seBeta_old85).toFixed(3)} → ${Math.abs(shrunk_old85 - 1) > 2 * seBeta_old85 ? "apply" : "IDENTITY"}`);
  console.log(`  applied marginScale: ${newScale_old85.toFixed(3)}`);
  console.log(`  MAE: ${mae_new85.toFixed(2)} PPG  (vs old-cal ${mae_old_withcal.toFixed(2)}, no-cal ${mae_old_nocal.toFixed(2)})`);

  // === Test 3: NEW HOME_COURT=62 + NEW calibration ===
  let preds_new = dataset.map((d) => predict(d, 62));
  const { beta: beta_new62, alpha: alpha_new62, seBeta: seBeta_new62 } = computeOLS(preds_new, n);
  const shrunk_new62 = 1 + (n / (n + SHRINK_K)) * (beta_new62 - 1);
  const gated_new62 = Math.abs(shrunk_new62 - 1) > 2 * seBeta_new62 ? shrunk_new62 : 1;
  const newScale_new62 = Math.max(MIN_MARGIN_SCALE, Math.min(MAX_MARGIN_SCALE, gated_new62));
  let mae_new62_nocal = preds_new.reduce((a, p, i) => a + Math.abs(dataset[i].actualMargin - p), 0) / n;
  let mae_new62_withcal = preds_new.reduce((a, p, i) => a + Math.abs(dataset[i].actualMargin - p * newScale_new62), 0) / n;

  console.log("\n=== NEW: HOME_COURT=62 + NEW (OLS) calibration  ← THIS IS WHAT GETS SHIPPED ===");
  console.log(`  OLS slope β: ${beta_new62.toFixed(3)}, α: ${alpha_new62.toFixed(2)}, SE(β): ${seBeta_new62.toFixed(3)}`);
  console.log(`  JS-shrunk: ${shrunk_new62.toFixed(3)}, gated: ${newScale_new62.toFixed(3)}`);
  console.log(`  MAE no calibration:   ${mae_new62_nocal.toFixed(2)} PPG`);
  console.log(`  MAE WITH calibration: ${mae_new62_withcal.toFixed(2)} PPG`);

  // === Summary ===
  console.log("\n=== SUMMARY ===");
  console.log(`  OLD model (HC=85, mean-abs cal):     MAE = ${mae_old_withcal.toFixed(2)}  ←  current production`);
  console.log(`  HC=85 + new OLS cal:                  MAE = ${mae_new85.toFixed(2)}`);
  console.log(`  HC=62 + new OLS cal:                  MAE = ${mae_new62_withcal.toFixed(2)}  ←  what we're shipping`);
  console.log(`  Improvement vs current:               ${(mae_old_withcal - mae_new62_withcal).toFixed(2)} PPG`);
  console.log(`                                        ${(((mae_old_withcal - mae_new62_withcal) / mae_old_withcal) * 100).toFixed(1)}% relative reduction`);

  await p.$disconnect();
})();
