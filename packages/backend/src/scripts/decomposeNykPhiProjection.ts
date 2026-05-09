// Decompose the NYK at PHI projected margin into each contributing
// factor. Investigates whether ELO is being read correctly and whether
// other factors are dominating / cancelling its contribution.
//
// Reproduces the math from matchupAnalyzer.ts:9596+ using current DB
// state, so we can attribute every PPG of margin to a specific factor.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // Tonight's NYK at PHI game (PHI is HOME). External ID per earlier diags.
  const game = await p.game.findFirst({
    where: { externalId: "nbagame_0042500213" },
    include: {
      homeTeam: { select: { id: true, abbreviation: true, name: true } },
      awayTeam: { select: { id: true, abbreviation: true, name: true } },
      matchupAnalyses: { take: 5, orderBy: { generatedAt: "desc" } },
    },
  });
  if (!game) {
    console.log("Tonight's NYK @ PHI game not found");
    return;
  }
  console.log(`Game: ${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}  ${game.date.toISOString()}`);
  console.log(`Tonight's home team is: ${game.homeTeam.abbreviation}\n`);

  // === Step 1: Pull current TeamElo for both ===
  const phiElo = await p.eloRating.findUnique({
    where: { teamId: game.homeTeam.id },
    select: { rating: true, gamesPlayed: true, lastGameDate: true, updatedAt: true },
  });
  const nykElo = await p.eloRating.findUnique({
    where: { teamId: game.awayTeam.id },
    select: { rating: true, gamesPlayed: true, lastGameDate: true, updatedAt: true },
  });
  console.log("=== Step 1: Current TeamElo ===");
  console.log(`  PHI (home):  ${phiElo?.rating.toFixed(0)}  (gp=${phiElo?.gamesPlayed}, lastGame=${phiElo?.lastGameDate?.toISOString().slice(0, 10)}, updatedAt=${phiElo?.updatedAt.toISOString().slice(0, 16)})`);
  console.log(`  NYK (away):  ${nykElo?.rating.toFixed(0)}  (gp=${nykElo?.gamesPlayed}, lastGame=${nykElo?.lastGameDate?.toISOString().slice(0, 10)}, updatedAt=${nykElo?.updatedAt.toISOString().slice(0, 16)})`);
  const gap = (nykElo?.rating ?? 0) - (phiElo?.rating ?? 0);
  console.log(`  ELO gap (NYK − PHI):  ${gap >= 0 ? "+" : ""}${gap.toFixed(0)}`);

  // === Step 2: Apply ELO formula ===
  console.log("\n=== Step 2: ELO contribution to base margin ===");
  const HOME_COURT = 85;
  const homeElo = phiElo?.rating ?? 1500;
  const awayElo = nykElo?.rating ?? 1500;
  const diff = homeElo + HOME_COURT - awayElo;
  const eloMargin = diff / 28;
  console.log(`  Formula: (homeElo + HOME_COURT − awayElo) / 28`);
  console.log(`  Numbers: (${homeElo.toFixed(0)} + 85 − ${awayElo.toFixed(0)}) / 28 = ${diff.toFixed(0)} / 28`);
  console.log(`  eloMargin = ${eloMargin.toFixed(2)} PPG  (positive = home favored)`);
  console.log(`  → PHI projected to ${eloMargin >= 0 ? "win" : "lose"} by ${Math.abs(eloMargin).toFixed(2)} PPG from pure ELO + home court`);

  // === Step 3: Recent form ===
  console.log("\n=== Step 3: Recent form (last-N games avg margin) ===");
  // Form data lives on TeamContext.form.avgMargin — built in matchupAnalyzer.
  // The model uses last-N games' avg margin. Approximate by querying
  // EloHistory recent rows (gives delta = ±margin contribution to ELO).
  const phiRecent = await p.eloHistory.findMany({
    where: { teamId: game.homeTeam.id },
    orderBy: { gameDate: "desc" },
    take: 10,
    select: { delta: true, gameDate: true, won: true },
  });
  const nykRecent = await p.eloHistory.findMany({
    where: { teamId: game.awayTeam.id },
    orderBy: { gameDate: "desc" },
    take: 10,
    select: { delta: true, gameDate: true, won: true },
  });
  // Form proxy: avg of recent EloHistory delta × ~28 (inverse of ELO/MOV ratio)
  // (rough proxy; real `form.avgMargin` uses actual game scores)
  const phiFormProxy = phiRecent.length > 0 ? phiRecent.reduce((a, r) => a + r.delta, 0) / phiRecent.length : 0;
  const nykFormProxy = nykRecent.length > 0 ? nykRecent.reduce((a, r) => a + r.delta, 0) / nykRecent.length : 0;
  console.log(`  PHI last ${phiRecent.length} games — avg ELO delta: ${phiFormProxy.toFixed(2)} (proxy for momentum)`);
  console.log(`  NYK last ${nykRecent.length} games — avg ELO delta: ${nykFormProxy.toFixed(2)}`);
  console.log(`  formMarginAdj formula = clamp((homeAvgMargin − awayAvgMargin) × 0.12, −3.5, 3.5)`);
  console.log(`  Note: this is a proxy — actual form.avgMargin uses game scores not ELO deltas`);

  // === Step 4: Net rating ===
  console.log("\n=== Step 4: Net rating adjustment ===");
  const phiAdv = await p.teamAdvancedStats.findFirst({
    where: { teamId: game.homeTeam.id, scope: "season" },
    select: { offRating: true, defRating: true, gamesPlayed: true },
  });
  const nykAdv = await p.teamAdvancedStats.findFirst({
    where: { teamId: game.awayTeam.id, scope: "season" },
    select: { offRating: true, defRating: true, gamesPlayed: true },
  });
  let netAdj = 0;
  if (phiAdv && nykAdv) {
    const phiNet = (phiAdv.offRating ?? 0) - (phiAdv.defRating ?? 0);
    const nykNet = (nykAdv.offRating ?? 0) - (nykAdv.defRating ?? 0);
    const netRatingAdjRaw = (phiNet - nykNet) * 0.18;
    netAdj = Math.max(-4, Math.min(4, netRatingAdjRaw));
    console.log(`  PHI offRating ${phiAdv.offRating?.toFixed(1)} − defRating ${phiAdv.defRating?.toFixed(1)} = netRating ${phiNet.toFixed(2)}  (gp=${phiAdv.gamesPlayed})`);
    console.log(`  NYK offRating ${nykAdv.offRating?.toFixed(1)} − defRating ${nykAdv.defRating?.toFixed(1)} = netRating ${nykNet.toFixed(2)}  (gp=${nykAdv.gamesPlayed})`);
    console.log(`  netRatingAdj = clamp((${phiNet.toFixed(2)} − ${nykNet.toFixed(2)}) × 0.18, −4, 4)`);
    console.log(`               = clamp(${netRatingAdjRaw.toFixed(2)}, −4, 4) = ${netAdj.toFixed(2)} PPG`);
  } else {
    console.log(`  No advanced stats found (PHI=${!!phiAdv}, NYK=${!!nykAdv})`);
  }

  // === Step 5: Existing MA history if any ===
  console.log("\n=== Step 5: Most recent MatchupAnalysis blob (for impliedMargin breakdown) ===");
  const ma = game.matchupAnalyses[0];
  if (ma) {
    const mp = (ma.modelProjection ?? {}) as {
      impliedMargin?: number;
      impliedTotal?: number;
      homePoints?: number;
      awayPoints?: number;
      homeWinProb?: number;
      eloMargin?: number;
      formMarginAdj?: number;
      netRatingAdj?: number;
      homeCourtPairDelta?: number;
      // Series adjustments
      seriesMarginAdjust?: number;
      h2hMcMarginAdjust?: number;
      scheduleMarginAdj?: number;
    };
    console.log(`  generatedAt:        ${ma.generatedAt.toISOString()}`);
    console.log(`  impliedMargin:      ${mp.impliedMargin?.toFixed(2) ?? "—"}  (negative = home loses)`);
    console.log(`  impliedTotal:       ${mp.impliedTotal?.toFixed(2) ?? "—"}`);
    console.log(`  homePoints:         ${mp.homePoints?.toFixed(1) ?? "—"}`);
    console.log(`  awayPoints:         ${mp.awayPoints?.toFixed(1) ?? "—"}`);
    console.log(`  homeWinProb:        ${mp.homeWinProb?.toFixed(3) ?? "—"}`);
    if (mp.eloMargin !== undefined) {
      console.log(`\n  Stored decomposition (if persisted):`);
      console.log(`    eloMargin:        ${mp.eloMargin?.toFixed(2)}`);
      console.log(`    formMarginAdj:    ${mp.formMarginAdj?.toFixed(2)}`);
      console.log(`    netRatingAdj:     ${mp.netRatingAdj?.toFixed(2)}`);
      console.log(`    homeCourtPairDelta: ${mp.homeCourtPairDelta?.toFixed(2)}`);
      console.log(`    seriesMarginAdjust: ${mp.seriesMarginAdjust?.toFixed(2)}`);
      console.log(`    h2hMcMarginAdjust:  ${mp.h2hMcMarginAdjust?.toFixed(2)}`);
      console.log(`    scheduleMarginAdj:  ${mp.scheduleMarginAdj?.toFixed(2)}`);
    } else {
      console.log(`  (decomposition not persisted in modelProjection JSON)`);
      console.log(`  Top-level keys present: ${Object.keys(mp).join(", ")}`);
    }
    console.log(`\n  Notes from analyzer:`);
    if ((ma.modelProjection as { notes?: string[] })?.notes) {
      const notes = (ma.modelProjection as { notes?: string[] }).notes ?? [];
      for (const n of notes.slice(0, 8)) console.log(`    • ${n}`);
    }
  } else {
    console.log(`  No MA exists (was invalidated). Will reconstruct base impliedMargin from current state below.`);
  }

  // === Step 6: Reconstruct expected base impliedMargin from current state ===
  console.log("\n=== Step 6: Expected base impliedMargin (eloMargin + formAdj + netRatingAdj) ===");
  // Form is unknown without team-form aggregation; assume formAdj = 0 if can't compute
  const expectedBase = eloMargin + 0 + netAdj + 0;
  console.log(`  eloMargin:        ${eloMargin.toFixed(2)} PPG`);
  console.log(`  formMarginAdj:    [unknown without team form data] (proxy: 0)`);
  console.log(`  netRatingAdj:     ${netAdj.toFixed(2)} PPG`);
  console.log(`  homeCourtPairDelta: [unknown without homeCourtResiduals lookup]`);
  console.log(`  ─────────────`);
  console.log(`  EXPECTED BASE:    ${expectedBase.toFixed(2)} PPG  (positive = PHI favored)`);
  console.log(`  Then scheduleMarginAdj, seriesMarginAdjust, h2hMcAdjust, defenderMarginShift, calibration blend stack on top.`);
  console.log(`  User reported the deployed projection is ~−14.8. So additional ${(-14.8 - expectedBase).toFixed(1)} PPG must come from the stacking adjustments.`);

  // === Step 7: All MA generations for this game (to see the round-trip) ===
  console.log("\n=== Step 7: All MA generations for this game (chronological) ===");
  for (const ma of game.matchupAnalyses.reverse()) {
    const mp = (ma.modelProjection ?? {}) as { impliedMargin?: number; impliedTotal?: number };
    console.log(`  ${ma.generatedAt.toISOString()}  margin=${mp.impliedMargin?.toFixed(2) ?? "—"}  total=${mp.impliedTotal?.toFixed(2) ?? "—"}`);
  }

  await p.$disconnect();
})();
