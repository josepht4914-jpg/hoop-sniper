// Diagnose the +6.84 PPG total over-prediction bias surfaced by V3
// audit. Break down per-game total errors by:
//   - Was the projected margin a blowout? (deflation compressor fires)
//   - Was the closing-line blend applied?
//   - What's raw vs calibrated vs actual?
//
// Output points to which mechanism is over-deflating or over-inflating.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const rows = await p.matchupPrediction.findMany({
    where: { reconciledAt: { not: null } },
    select: {
      gameId: true,
      predictedTotal: true,
      calibratedTotal: true,
      predictedHomeMargin: true,
      calibratedHomeMargin: true,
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
  console.log(`=== Total-bias diagnosis (n=${rows.length}) ===\n`);
  console.log(
    `${"Game".padEnd(15)} ${"|absMargin".padStart(11)} ${"rawT".padStart(7)} ${"calT".padStart(7)} ${"actual".padStart(7)} ${"err".padStart(6)} ${"book".padStart(6)} bookΔ`,
  );

  let blowoutErrSum = 0,
    blowoutN = 0;
  let normalErrSum = 0,
    normalN = 0;
  let bookOver = 0,
    bookUnder = 0;
  for (const r of rows) {
    const actualTotal = (r.game.homeScore ?? 0) + (r.game.awayScore ?? 0);
    if (actualTotal === 0) continue;
    const calT = r.calibratedTotal ?? r.predictedTotal;
    const err = calT - actualTotal;
    const projAbsMargin = Math.abs(r.calibratedHomeMargin ?? r.predictedHomeMargin);
    const isBlowout = projAbsMargin >= 15;
    if (isBlowout) {
      blowoutErrSum += err;
      blowoutN++;
    } else {
      normalErrSum += err;
      normalN++;
    }
    let bookCol = "—";
    let bookDelta = "—";
    if (r.bookTotal != null) {
      bookCol = r.bookTotal.toFixed(1);
      const bookErr = r.bookTotal - actualTotal;
      bookDelta = (bookErr > 0 ? "+" : "") + bookErr.toFixed(1);
      if (bookErr > 0) bookOver++;
      else bookUnder++;
    }
    const label = `${r.game.awayTeam.abbreviation}@${r.game.homeTeam.abbreviation}`;
    console.log(
      `${label.padEnd(15)} ${projAbsMargin.toFixed(1).padStart(11)} ${r.predictedTotal.toFixed(1).padStart(7)} ${calT.toFixed(1).padStart(7)} ${actualTotal.toString().padStart(7)} ${(err > 0 ? "+" : "") + err.toFixed(1)} ${bookCol.padStart(6)} ${bookDelta}`,
    );
  }
  console.log(
    `\nBlowout games (proj |margin| ≥ 15):  n=${blowoutN}  avg err=${(blowoutErrSum / Math.max(1, blowoutN)).toFixed(2)}`,
  );
  console.log(
    `Normal games (proj |margin| < 15):   n=${normalN}  avg err=${(normalErrSum / Math.max(1, normalN)).toFixed(2)}`,
  );
  if (bookOver + bookUnder > 0) {
    console.log(
      `\nBook over actual: ${bookOver}/${bookOver + bookUnder} games (${((bookOver / (bookOver + bookUnder)) * 100).toFixed(0)}%)`,
    );
  }
  console.log("\nInterpretation:");
  console.log("  • blowout-err > normal-err → blowout-deflation under-applied");
  console.log("  • blowout-err < normal-err → blowout-deflation over-applied (lowering totals too much already)");
  console.log("  • blowout-err ≈ normal-err → systemic over-prediction (closing-line blend, or recent-form anchor too high)");
  await p.$disconnect();
})();
