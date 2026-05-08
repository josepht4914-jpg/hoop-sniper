// Capture a clean BEFORE/AFTER calibration snapshot. Runs over all
// reconciled games + reconciled player props and prints metrics so we
// can compare apples-to-apples after a model change. Optionally
// writes to a JSON file (`--out path.json`) so two runs can be diffed
// programmatically.
//
// Metrics captured:
//   Game totals:  count, predicted SD, actual SD, MAE, signed bias,
//                 per-game table (away@home  raw  cal  actual  err)
//   Margins:      MAE, signed bias
//   Brier score:  on home-win-prob calibrated against the actual winner
//   Pick rate:    fraction of games where the model's pick beat book line
//   Player props: count, MAE per stat (points, rebs, ast, threes, pra),
//                 hit rate by leaning side
//
// The whole thing is read-only — no DB writes. Safe to run on prod.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { promises as fs } from "fs";

interface Snapshot {
  capturedAt: string;
  totals: {
    n: number;
    predSd: number;
    actSd: number;
    predRange: [number, number];
    actRange: [number, number];
    mae: number;
    signedBias: number;
    perGame: Array<{
      label: string;
      raw: number;
      cal: number;
      actual: number;
      err: number;
      book: number | null;
    }>;
  };
  margins: { mae: number; signedBias: number };
  winProb: { brier: number; n: number };
  pickRate: { hitsAgainstBook: number; n: number };
  playerProps: {
    overall: { n: number; mae: number; hitRate: number };
    perStat: Record<string, { n: number; mae: number; hitRate: number }>;
  };
}

function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1);
  return Math.sqrt(v);
}

(async () => {
  const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
  const label = process.argv.find((a) => a.startsWith("--label="))?.slice(8) ?? "snapshot";
  const prisma = new PrismaClient({ log: ["error"] });

  // ---- Game totals + margins + winProb ----
  const mp = await prisma.matchupPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      game: { homeScore: { not: null }, awayScore: { not: null } },
    },
    select: {
      predictedTotal: true,
      calibratedTotal: true,
      predictedHomeMargin: true,
      calibratedHomeMargin: true,
      predictedHomeWinProb: true,
      bookTotal: true,
      bookSpreadHome: true,
      game: {
        select: {
          date: true,
          homeScore: true,
          awayScore: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
    orderBy: { game: { date: "desc" } },
  });

  const perGame: Snapshot["totals"]["perGame"] = [];
  let totalErrSum = 0,
    totalErrAbsSum = 0;
  let marginErrSum = 0,
    marginErrAbsSum = 0;
  let brierSum = 0,
    brierN = 0;
  let pickHits = 0,
    pickN = 0;
  const predTotals: number[] = [];
  const actTotals: number[] = [];

  for (const r of mp) {
    const hs = r.game.homeScore ?? 0;
    const as = r.game.awayScore ?? 0;
    const actT = hs + as;
    if (actT === 0) continue;
    const calT = r.calibratedTotal ?? r.predictedTotal;
    const tErr = calT - actT;
    totalErrSum += tErr;
    totalErrAbsSum += Math.abs(tErr);
    predTotals.push(calT);
    actTotals.push(actT);

    const actMargin = hs - as;
    const calM = r.calibratedHomeMargin ?? r.predictedHomeMargin;
    marginErrSum += calM - actMargin;
    marginErrAbsSum += Math.abs(calM - actMargin);

    const homeWon = hs > as ? 1 : 0;
    const wp = r.predictedHomeWinProb;
    brierSum += (wp - homeWon) ** 2;
    brierN++;

    if (r.bookSpreadHome != null) {
      // Model picks home if calM > -bookSpreadHome (i.e., model thinks
      // home covers). Result: home covers iff actMargin > -bookSpreadHome.
      const modelPicksHome = calM > -r.bookSpreadHome;
      const homeCovered = actMargin > -r.bookSpreadHome;
      const push = actMargin === -r.bookSpreadHome;
      if (!push) {
        if (modelPicksHome === homeCovered) pickHits++;
        pickN++;
      }
    }

    perGame.push({
      label: `${r.game.awayTeam.abbreviation}@${r.game.homeTeam.abbreviation}`,
      raw: r.predictedTotal,
      cal: calT,
      actual: actT,
      err: tErr,
      book: r.bookTotal,
    });
  }

  // ---- Player props ----
  const pp = await prisma.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      dnp: { not: true },
      actualValue: { not: null },
    },
    select: {
      stat: true,
      predictedMid: true,
      actualValue: true,
      bookLine: true,
      hitOver: true,
      leaning: true,
    },
  });

  const perStat: Record<string, { errSum: number; n: number; hits: number; hitN: number }> = {};
  let ppErrSum = 0,
    ppN = 0,
    ppHits = 0,
    ppHitN = 0;
  for (const r of pp) {
    if (r.actualValue == null) continue;
    const e = Math.abs(r.predictedMid - r.actualValue);
    ppErrSum += e;
    ppN++;
    perStat[r.stat] ??= { errSum: 0, n: 0, hits: 0, hitN: 0 };
    perStat[r.stat].errSum += e;
    perStat[r.stat].n++;
    if (r.hitOver != null && r.leaning !== "neutral") {
      const correct =
        (r.leaning === "over" && r.hitOver) || (r.leaning === "under" && !r.hitOver);
      if (correct) {
        ppHits++;
        perStat[r.stat].hits++;
      }
      ppHitN++;
      perStat[r.stat].hitN++;
    }
  }

  const totalsSummary: Snapshot["totals"] = {
    n: perGame.length,
    predSd: sd(predTotals),
    actSd: sd(actTotals),
    predRange: predTotals.length
      ? [Math.min(...predTotals), Math.max(...predTotals)]
      : [0, 0],
    actRange: actTotals.length ? [Math.min(...actTotals), Math.max(...actTotals)] : [0, 0],
    mae: perGame.length ? totalErrAbsSum / perGame.length : 0,
    signedBias: perGame.length ? totalErrSum / perGame.length : 0,
    perGame,
  };
  const snap: Snapshot = {
    capturedAt: new Date().toISOString(),
    totals: totalsSummary,
    margins: {
      mae: perGame.length ? marginErrAbsSum / perGame.length : 0,
      signedBias: perGame.length ? marginErrSum / perGame.length : 0,
    },
    winProb: { brier: brierN ? brierSum / brierN : 0, n: brierN },
    pickRate: { hitsAgainstBook: pickHits, n: pickN },
    playerProps: {
      overall: {
        n: ppN,
        mae: ppN ? ppErrSum / ppN : 0,
        hitRate: ppHitN ? ppHits / ppHitN : 0,
      },
      perStat: Object.fromEntries(
        Object.entries(perStat).map(([k, v]) => [
          k,
          {
            n: v.n,
            mae: v.n ? v.errSum / v.n : 0,
            hitRate: v.hitN ? v.hits / v.hitN : 0,
          },
        ]),
      ),
    },
  };

  // Print
  console.log(`\n=== ${label.toUpperCase()} CALIBRATION SNAPSHOT ===`);
  console.log(`captured: ${snap.capturedAt}\n`);
  console.log(`-- GAME TOTALS (n=${snap.totals.n}) --`);
  console.log(`  pred SD: ${snap.totals.predSd.toFixed(2)}    actual SD: ${snap.totals.actSd.toFixed(2)}`);
  console.log(
    `  pred range: [${snap.totals.predRange[0].toFixed(1)}, ${snap.totals.predRange[1].toFixed(1)}]    actual range: [${snap.totals.actRange[0]}, ${snap.totals.actRange[1]}]`,
  );
  console.log(`  MAE: ${snap.totals.mae.toFixed(2)}    signed bias: ${snap.totals.signedBias.toFixed(2)}`);
  console.log(`\n-- MARGINS --`);
  console.log(`  MAE: ${snap.margins.mae.toFixed(2)}    signed bias: ${snap.margins.signedBias.toFixed(2)}`);
  console.log(`\n-- WIN PROB --`);
  console.log(`  Brier: ${snap.winProb.brier.toFixed(4)} (n=${snap.winProb.n})`);
  console.log(`\n-- ATS PICK RATE --`);
  console.log(
    `  hits: ${snap.pickRate.hitsAgainstBook}/${snap.pickRate.n} = ${snap.pickRate.n ? ((snap.pickRate.hitsAgainstBook / snap.pickRate.n) * 100).toFixed(1) : "n/a"}%`,
  );
  console.log(`\n-- PLAYER PROPS --`);
  console.log(
    `  overall: n=${snap.playerProps.overall.n}  MAE=${snap.playerProps.overall.mae.toFixed(2)}  hit rate=${(snap.playerProps.overall.hitRate * 100).toFixed(1)}%`,
  );
  for (const [stat, v] of Object.entries(snap.playerProps.perStat).sort()) {
    console.log(
      `    ${stat.padEnd(10)} n=${String(v.n).padStart(4)}  MAE=${v.mae.toFixed(2).padStart(5)}  hit=${(v.hitRate * 100).toFixed(1)}%`,
    );
  }
  console.log(`\n-- PER-GAME TOTALS --`);
  console.log(
    `  ${"Game".padEnd(13)} ${"raw".padStart(6)} ${"cal".padStart(6)} ${"actual".padStart(7)} ${"err".padStart(6)} ${"book".padStart(6)}`,
  );
  for (const g of snap.totals.perGame) {
    console.log(
      `  ${g.label.padEnd(13)} ${g.raw.toFixed(1).padStart(6)} ${g.cal.toFixed(1).padStart(6)} ${String(g.actual).padStart(7)} ${(g.err > 0 ? "+" : "") + g.err.toFixed(1)} ${g.book == null ? "  —" : g.book.toFixed(1).padStart(6)}`,
    );
  }
  console.log("");

  if (out) {
    await fs.writeFile(out, JSON.stringify(snap, null, 2));
    console.log(`Snapshot written to ${out}\n`);
  }

  await prisma.$disconnect();
})();
