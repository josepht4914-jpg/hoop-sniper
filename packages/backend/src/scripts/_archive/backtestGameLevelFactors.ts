// Empirical factor importance backtest for the game-level margin model.
//
// For every reconciled finished game this season, reconstruct the model
// inputs at game-time (pre-game ELO, form proxy, etc.) and regress the
// ACTUAL home margin on those inputs. This tells us:
//   - Which factors have real predictive power
//   - The empirical coefficient for each (vs current code defaults)
//   - Whether the calibration ×1.50 is correctly amplifying or
//     band-aiding undersized base coefficients
//   - R² / residual SD as quality measures
//
// Approach: OLS through-origin on (ELO_diff, form_diff, home_court_dummy).
// home_margin = β1 × (homeElo - awayElo) + β2 × (homeForm - awayForm)
//             + β0 (home court intercept) + ε
//
// β1 currently = 1/28 = 0.0357 (per the analyzer)
// β2 currently = 0.12
// β0 currently encoded as eloMargin's HOME_COURT/28 = 85/28 = 3.04 PPG
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

interface GameRow {
  gameId: string;
  date: Date;
  homeTeamId: string;
  awayTeamId: string;
  actualMargin: number; // homeScore - awayScore
  homeEloPre: number;
  awayEloPre: number;
  homeFormProxy: number; // avg margin in last N games before this game
  awayFormProxy: number;
  isPlayoff: boolean;
}

const FORM_GAMES = 7; // last-7 form window

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // Pull all finished games this season
  const games = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 240 * 86_400_000) },
    },
    select: {
      id: true,
      externalId: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
    orderBy: { date: "asc" },
  });
  console.log(`Total finished games in window: ${games.length}`);

  // Pull all EloHistory rows so we can map gameId -> preRating
  const eloRows = await p.eloHistory.findMany({
    select: { gameId: true, teamId: true, preRating: true, postRating: true },
  });
  const eloMap = new Map<string, Map<string, { preRating: number; postRating: number }>>();
  for (const r of eloRows) {
    const teamMap = eloMap.get(r.gameId) ?? new Map();
    teamMap.set(r.teamId, { preRating: r.preRating, postRating: r.postRating });
    eloMap.set(r.gameId, teamMap);
  }

  // Build dataset: for each game, look up pre-game ELO and compute form
  const dataset: GameRow[] = [];
  let droppedNoElo = 0;
  let droppedNoForm = 0;
  for (const g of games) {
    const teamElos = eloMap.get(g.id);
    const homeElo = teamElos?.get(g.homeTeamId)?.preRating;
    const awayElo = teamElos?.get(g.awayTeamId)?.preRating;
    if (homeElo == null || awayElo == null) {
      droppedNoElo++;
      continue;
    }

    // Form proxy: avg point margin of last FORM_GAMES games before this game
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
    if (homePrior.length < 3 || awayPrior.length < 3) {
      droppedNoForm++;
      continue;
    }
    const margin = (gh: { homeTeamId: string; homeScore: number | null; awayScore: number | null }, teamId: string) => {
      if (gh.homeScore == null || gh.awayScore == null) return 0;
      return gh.homeTeamId === teamId
        ? gh.homeScore - gh.awayScore
        : gh.awayScore - gh.homeScore;
    };
    const homeForm =
      homePrior.reduce((a, gp) => a + margin(gp, g.homeTeamId), 0) / homePrior.length;
    const awayForm =
      awayPrior.reduce((a, gp) => a + margin(gp, g.awayTeamId), 0) / awayPrior.length;

    dataset.push({
      gameId: g.id,
      date: g.date,
      homeTeamId: g.homeTeamId,
      awayTeamId: g.awayTeamId,
      actualMargin: (g.homeScore ?? 0) - (g.awayScore ?? 0),
      homeEloPre: homeElo,
      awayEloPre: awayElo,
      homeFormProxy: homeForm,
      awayFormProxy: awayForm,
      isPlayoff: g.externalId.startsWith("nbagame_004"),
    });
  }

  console.log(`Dataset built: ${dataset.length} games`);
  console.log(`  dropped — no ELO history:    ${droppedNoElo}`);
  console.log(`  dropped — insufficient form: ${droppedNoForm}`);

  // ============ Section 1: Univariate analysis ============
  console.log("\n=== UNIVARIATE: How well does each factor alone predict actual margin? ===");
  // Correlation = covariance / (sd_x × sd_y)
  const correlation = (xs: number[], ys: number[]) => {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let cov = 0, vx = 0, vy = 0;
    for (let i = 0; i < n; i++) {
      cov += (xs[i] - mx) * (ys[i] - my);
      vx += (xs[i] - mx) ** 2;
      vy += (ys[i] - my) ** 2;
    }
    return cov / Math.sqrt(vx * vy);
  };
  const actuals = dataset.map((d) => d.actualMargin);
  const eloDiffs = dataset.map((d) => d.homeEloPre - d.awayEloPre);
  const formDiffs = dataset.map((d) => d.homeFormProxy - d.awayFormProxy);
  console.log(`  Correlation(homeMargin, ELO_diff):  ${correlation(eloDiffs, actuals).toFixed(3)}`);
  console.log(`  Correlation(homeMargin, form_diff): ${correlation(formDiffs, actuals).toFixed(3)}`);
  console.log(`  (form_diff and ELO_diff correlation: ${correlation(eloDiffs, formDiffs).toFixed(3)} — high overlap means they don't add independent signal)`);

  // ============ Section 2: Multivariate OLS regression ============
  console.log("\n=== MULTIVARIATE OLS: home_margin = β0 + β1·ELO_diff + β2·form_diff + ε ===");
  // Build matrices for normal equations
  const n = dataset.length;
  // Design matrix X: [1, ELO_diff, form_diff]
  const X: number[][] = dataset.map((d) => [1, d.homeEloPre - d.awayEloPre, d.homeFormProxy - d.awayFormProxy]);
  const y = actuals;
  // X'X (3x3) and X'y (3x1)
  const XtX = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const Xty = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < 3; j++) {
      Xty[j] += X[i][j] * y[i];
      for (let k = 0; k < 3; k++) XtX[j][k] += X[i][j] * X[i][k];
    }
  }
  // Solve XtX × β = Xty via Gauss-Jordan elimination on a 3x4 augmented matrix
  const aug = XtX.map((row, i) => [...row, Xty[i]]);
  for (let i = 0; i < 3; i++) {
    let pivot = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(aug[r][i]) > Math.abs(aug[pivot][i])) pivot = r;
    [aug[i], aug[pivot]] = [aug[pivot], aug[i]];
    const piv = aug[i][i];
    for (let c = 0; c < 4; c++) aug[i][c] /= piv;
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const f = aug[r][i];
      for (let c = 0; c < 4; c++) aug[r][c] -= f * aug[i][c];
    }
  }
  const [b0, b1, b2] = [aug[0][3], aug[1][3], aug[2][3]];
  console.log(`  β0 (home court intercept):  ${b0.toFixed(3)} PPG  (current code: 85/28 = 3.04 PPG via HOME_COURT)`);
  console.log(`  β1 (ELO diff coefficient):  ${b1.toFixed(5)} PPG per ELO point  (current code: 1/28 = 0.0357 = 0.5 PPG per 14 ELO)`);
  console.log(`  β2 (form diff coefficient): ${b2.toFixed(3)} PPG per form-PPG  (current code: 0.12)`);

  // Predicted vs actual
  const preds = X.map((row) => row[0] * b0 + row[1] * b1 + row[2] * b2);
  let ssRes = 0;
  let ssTot = 0;
  const meanY = y.reduce((a, b) => a + b, 0) / n;
  for (let i = 0; i < n; i++) {
    ssRes += (y[i] - preds[i]) ** 2;
    ssTot += (y[i] - meanY) ** 2;
  }
  const r2 = 1 - ssRes / ssTot;
  const rmse = Math.sqrt(ssRes / n);
  console.log(`  R²:                         ${r2.toFixed(3)}  (fraction of margin variance explained)`);
  console.log(`  RMSE (residual SD):         ${rmse.toFixed(2)} PPG  (typical model error)`);
  console.log(`  Mean residual:              ${(y.reduce((a, _, i) => a + (y[i] - preds[i]), 0) / n).toFixed(3)}  (should be near 0 with intercept)`);

  // ============ Section 3: How well does CURRENT model predict? ============
  console.log("\n=== CURRENT MODEL backtest: home_margin = 85/28 + (eloDiff/28) + 0.12·formDiff (no calibration) ===");
  let predSumSq = 0;
  let actSumSq = 0;
  let crossSum = 0;
  let totalAbs = 0;
  let modelPredsCurrent: number[] = [];
  for (const d of dataset) {
    const eloPart = (d.homeEloPre + 85 - d.awayEloPre) / 28;
    const formPart = Math.max(-3.5, Math.min(3.5, (d.homeFormProxy - d.awayFormProxy) * 0.12));
    const pred = eloPart + formPart;
    modelPredsCurrent.push(pred);
    predSumSq += pred * pred;
    actSumSq += d.actualMargin * d.actualMargin;
    crossSum += pred * d.actualMargin;
    totalAbs += Math.abs(d.actualMargin - pred);
  }
  // Slope of actual on predicted (the implied calibration multiplier)
  const slopeOfActualOnPred = crossSum / predSumSq;
  console.log(`  Implied calibration slope (actual = m × pred):  ${slopeOfActualOnPred.toFixed(2)}`);
  console.log(`  (current code uses calibration ×1.50; if empirical slope is also ~1.50, calibration is correctly tuned)`);
  console.log(`  Mean absolute error of CURRENT model (no calibration): ${(totalAbs / n).toFixed(2)} PPG`);
  // Now apply calibration ×1.5 and recompute
  let totalAbsAfterCal = 0;
  for (let i = 0; i < n; i++) {
    const cal = modelPredsCurrent[i] * 1.5;
    totalAbsAfterCal += Math.abs(actuals[i] - cal);
  }
  console.log(`  Mean absolute error AFTER calibration ×1.5:     ${(totalAbsAfterCal / n).toFixed(2)} PPG`);

  // ============ Section 4: Empirical model with optimal coefficients ============
  console.log("\n=== EMPIRICAL OPTIMAL: actual_margin = β0 + β1·eloDiff + β2·formDiff (no calibration multiplier) ===");
  // β coefficients already computed via OLS; metric is RMSE / R²
  let totalAbsEmpir = 0;
  for (let i = 0; i < n; i++) totalAbsEmpir += Math.abs(actuals[i] - preds[i]);
  console.log(`  Mean absolute error with optimal weights:        ${(totalAbsEmpir / n).toFixed(2)} PPG`);
  console.log(`  (compare to ${(totalAbs / n).toFixed(2)} pre-cal and ${(totalAbsAfterCal / n).toFixed(2)} post-cal)`);

  // What ELO divisor would empirically give us β1 = 1/X?
  const empiricalEloDivisor = b1 > 0 ? 1 / b1 : Infinity;
  console.log(`\n  Empirical ELO divisor: 1 / ${b1.toFixed(5)} = ${empiricalEloDivisor.toFixed(1)}  (current code: 28)`);
  console.log(`  Empirical home court intercept: ${b0.toFixed(2)} PPG  (current code: 3.04 PPG)`);
  console.log(`  Empirical form coefficient:     ${b2.toFixed(3)}      (current code: 0.12)`);

  // ============ Section 5: Playoff vs regular season check ============
  console.log("\n=== Regular season vs playoffs ===");
  const computeStats = (subset: typeof dataset, label: string) => {
    const sub_actuals = subset.map((d) => d.actualMargin);
    const sub_eloDiffs = subset.map((d) => d.homeEloPre - d.awayEloPre);
    const sub_formDiffs = subset.map((d) => d.homeFormProxy - d.awayFormProxy);
    const sub_n = subset.length;
    if (sub_n < 30) {
      console.log(`  ${label}: n=${sub_n} (too small for stable regression)`);
      return;
    }
    const sub_meanY = sub_actuals.reduce((a, b) => a + b, 0) / sub_n;
    // Mini OLS: build XtX (3x3) and Xty, invert
    const sub_X: number[][] = subset.map((d) => [1, d.homeEloPre - d.awayEloPre, d.homeFormProxy - d.awayFormProxy]);
    const sub_y = sub_actuals;
    const sub_XtX = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const sub_Xty = [0, 0, 0];
    for (let i = 0; i < sub_n; i++) {
      for (let j = 0; j < 3; j++) {
        sub_Xty[j] += sub_X[i][j] * sub_y[i];
        for (let k = 0; k < 3; k++) sub_XtX[j][k] += sub_X[i][j] * sub_X[i][k];
      }
    }
    const aug2 = sub_XtX.map((row, i) => [...row, sub_Xty[i]]);
    for (let i = 0; i < 3; i++) {
      let pivot = i;
      for (let r = i + 1; r < 3; r++) if (Math.abs(aug2[r][i]) > Math.abs(aug2[pivot][i])) pivot = r;
      [aug2[i], aug2[pivot]] = [aug2[pivot], aug2[i]];
      const piv = aug2[i][i];
      if (Math.abs(piv) < 1e-10) return;
      for (let c = 0; c < 4; c++) aug2[i][c] /= piv;
      for (let r = 0; r < 3; r++) {
        if (r === i) continue;
        const f = aug2[r][i];
        for (let c = 0; c < 4; c++) aug2[r][c] -= f * aug2[i][c];
      }
    }
    const [sub_b0, sub_b1, sub_b2] = [aug2[0][3], aug2[1][3], aug2[2][3]];
    // Implied calibration slope on current model
    let predSumSq2 = 0, crossSum2 = 0;
    let totAct = 0, totPred = 0;
    for (const d of subset) {
      const eloPart = (d.homeEloPre + 85 - d.awayEloPre) / 28;
      const formPart = Math.max(-3.5, Math.min(3.5, (d.homeFormProxy - d.awayFormProxy) * 0.12));
      const pred = eloPart + formPart;
      predSumSq2 += pred * pred;
      crossSum2 += pred * d.actualMargin;
      totPred += Math.abs(pred);
      totAct += Math.abs(d.actualMargin);
    }
    const slope2 = predSumSq2 > 0 ? crossSum2 / predSumSq2 : 0;
    const meanRatio2 = totPred > 0 ? totAct / totPred : 0;
    console.log(
      `  ${label}: n=${sub_n}  meanMargin=${sub_meanY.toFixed(2)}  ` +
      `β0=${sub_b0.toFixed(2)}  β1·1000=${(sub_b1*1000).toFixed(2)}  β2=${sub_b2.toFixed(3)}  ` +
      `slope=${slope2.toFixed(2)}  meanAbsRatio=${meanRatio2.toFixed(2)}`,
    );
  };
  computeStats(dataset.filter((d) => !d.isPlayoff), "Regular");
  computeStats(dataset.filter((d) => d.isPlayoff), "Playoff");
  console.log(`\n  Note: 'meanAbsRatio' is the calibration formula (line 328 of calibration.ts).`);
  console.log(`        'slope' is true regression. If they differ a lot, calibration is mis-tuned.`);

  await p.$disconnect();
})();
