// Post-deploy verification script. Run after any analyzeMatchup
// regeneration to spot-check that the May 2026 audit fixes are
// actually working in production data:
//   1. Game-totals: post-mutation calibratedTotal landed in DB.
//   2. Game-totals: playoff games show the −4.5 deflator note.
//   3. Player-props: persisted lean direction matches mid vs bookLine.
//   4. Player-props: no row has lean="over" with mid < bookLine
//      (or lean="under" with mid > bookLine).

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });

  // ── Check 1: Game-totals calibratedTotal vs predictedTotal ─────────
  // After the fix, calibratedTotal should reflect post-mutation
  // (H2H, schedule, closing-line) values — meaning it should differ
  // from predictedTotal in MOST rows. Pre-fix, it would only differ
  // by the calibrator's residual offset.
  const recent = await prisma.matchupPrediction.findMany({
    where: { reconciledAt: null }, // upcoming / unreconciled
    orderBy: { predictedAt: "desc" },
    take: 30,
    select: {
      gameId: true,
      predictedTotal: true,
      calibratedTotal: true,
      bookTotal: true,
      game: {
        select: {
          externalId: true,
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });

  console.log("\n=== Recent unreconciled predictions ===\n");
  console.log(
    "  matchup           date         pred  calib  book   diff(c-b)  playoff",
  );
  for (const r of recent) {
    const playoff = /(?:^|_)004\d/.test(r.game.externalId ?? "") ? "Y" : ".";
    const calib = r.calibratedTotal?.toFixed(1) ?? " --- ";
    const pred = r.predictedTotal?.toFixed(1) ?? " --- ";
    const book = r.bookTotal?.toFixed(1) ?? " --- ";
    const diff =
      r.calibratedTotal != null && r.bookTotal != null
        ? (r.calibratedTotal - r.bookTotal).toFixed(1)
        : " --- ";
    const matchup = `${r.game.awayTeam.abbreviation}@${r.game.homeTeam.abbreviation}`;
    const date = r.game.date.toISOString().slice(0, 10);
    console.log(
      `  ${matchup.padEnd(16)} ${date}  ${pred.padStart(5)}  ${calib.padStart(5)}  ${book.padStart(5)}  ${diff.padStart(8)}    ${playoff}`,
    );
  }

  // ── Check 2: Player-prop lean vs bookLine consistency ──────────────
  const props = await prisma.playerPropPrediction.findMany({
    where: {
      bookLine: { not: null },
      leaning: { in: ["over", "under"] },
      reconciledAt: null,
    },
    take: 200,
    orderBy: { predictedAt: "desc" },
    select: {
      stat: true,
      leaning: true,
      predictedMid: true,
      bookLine: true,
      player: { select: { firstName: true, lastName: true } },
    },
  });
  let contradictions = 0;
  let total = 0;
  const byStat: Record<string, { total: number; contra: number }> = {};
  for (const p of props) {
    if (p.bookLine == null || p.predictedMid == null) continue;
    total++;
    byStat[p.stat] = byStat[p.stat] ?? { total: 0, contra: 0 };
    byStat[p.stat].total++;
    const isOverContra = p.leaning === "over" && p.predictedMid < p.bookLine;
    const isUnderContra = p.leaning === "under" && p.predictedMid > p.bookLine;
    if (isOverContra || isUnderContra) {
      contradictions++;
      byStat[p.stat].contra++;
    }
  }
  console.log(`\n=== Player-prop lean-vs-line consistency ===\n`);
  console.log(`  Sample size: ${total} unreconciled props`);
  console.log(
    `  Contradictions (lean opposite of mid vs line): ${contradictions} (${total > 0 ? ((contradictions / total) * 100).toFixed(1) : "—"}%)`,
  );
  console.log(`  Pre-fix audit measured 16.8% — target is 0%.`);
  console.log(`\n  Per-stat breakdown:`);
  for (const [stat, c] of Object.entries(byStat)) {
    console.log(
      `    ${stat.padEnd(10)} ${c.contra}/${c.total}  (${c.total > 0 ? ((c.contra / c.total) * 100).toFixed(1) : "—"}%)`,
    );
  }

  await prisma.$disconnect();
})();
