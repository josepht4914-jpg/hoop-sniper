// Diagnose the PROXY-vs-BOOK ratio in admin grading.
// "PROXY" appears when no sportsbook line was captured at pick time
// and the row gets graded against the projection's baseline. The
// user's concern: too many PROXY rows = something not saving.
//
// This script counts:
//   1. PlayerPropPrediction rows with bookLine != null (book line captured)
//   2. PlayerPropPrediction rows with bookLine == null (no line — proxy)
//   3. Per-day breakdown for the last 7 days
//   4. Per-source breakdown of where lines came from when captured
//   5. Whether predictedAt is BEFORE or AFTER game tipoff (which my new
//      strict pregame filter cares about)
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  const cutoff = new Date(Date.now() - 7 * 86400 * 1000);
  const all = await p.playerPropPrediction.findMany({
    where: { predictedAt: { gte: cutoff } },
    select: {
      gameId: true,
      stat: true,
      bookLine: true,
      bookLineSource: true,
      predictedAt: true,
    },
    orderBy: { predictedAt: "desc" },
  });

  console.log(`Total PlayerPropPrediction rows in last 7 days: ${all.length}`);
  const withLine = all.filter((r) => r.bookLine != null);
  const noLine = all.filter((r) => r.bookLine == null);
  console.log(
    `  With bookLine: ${withLine.length} (${((withLine.length / all.length) * 100).toFixed(1)}%)`,
  );
  console.log(
    `  WITHOUT bookLine (PROXY): ${noLine.length} (${((noLine.length / all.length) * 100).toFixed(1)}%)\n`,
  );

  // Per-source breakdown for rows that DID capture
  const bySource = new Map<string, number>();
  for (const r of withLine) {
    const src = r.bookLineSource ?? "(unknown)";
    bySource.set(src, (bySource.get(src) ?? 0) + 1);
  }
  console.log(`Source breakdown when captured:`);
  for (const [src, n] of [...bySource.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${src.padEnd(20)} ${n}`);
  }

  // Pre-tipoff vs post-tipoff first-captures — only matters with my
  // new strict filter. A row written AFTER its game's tipoff doesn't
  // count as a true "pregame line" anymore.
  const gameDates = await p.game.findMany({
    where: { id: { in: [...new Set(all.map((r) => r.gameId))] } },
    select: { id: true, date: true },
  });
  const gameDateById = new Map(gameDates.map((g) => [g.id, g.date]));
  let preTipWithLine = 0;
  let postTipWithLine = 0;
  let preTipNoLine = 0;
  let postTipNoLine = 0;
  for (const r of all) {
    const gd = gameDateById.get(r.gameId);
    if (!gd) continue;
    const isPreTip = r.predictedAt.getTime() <= gd.getTime();
    const has = r.bookLine != null;
    if (isPreTip && has) preTipWithLine++;
    else if (isPreTip && !has) preTipNoLine++;
    else if (!isPreTip && has) postTipWithLine++;
    else postTipNoLine++;
  }
  console.log(`\nTipoff timing × line-captured matrix:`);
  console.log(`  PRE-TIPOFF + line captured:     ${preTipWithLine.toString().padStart(5)}  ← ideal (counts as pregame)`);
  console.log(`  PRE-TIPOFF + no line:           ${preTipNoLine.toString().padStart(5)}  ← captured early but books had no offering yet`);
  console.log(`  POST-TIPOFF + line captured:    ${postTipWithLine.toString().padStart(5)}  ← contaminated, NOW excluded by strict pregame filter`);
  console.log(`  POST-TIPOFF + no line:          ${postTipNoLine.toString().padStart(5)}  ← analyzer ran post-tip, books didn't return for the player`);

  // Per-day: how is capture rate trending?
  const byDay = new Map<string, { with: number; no: number }>();
  for (const r of all) {
    const day = r.predictedAt.toISOString().slice(0, 10);
    const cur = byDay.get(day) ?? { with: 0, no: 0 };
    if (r.bookLine != null) cur.with++;
    else cur.no++;
    byDay.set(day, cur);
  }
  console.log(`\nPer-day capture rate (last 7 days):`);
  for (const [day, cur] of [...byDay.entries()].sort()) {
    const total = cur.with + cur.no;
    const rate = ((cur.with / total) * 100).toFixed(0);
    console.log(`  ${day}  ${cur.with.toString().padStart(4)}/${total.toString().padStart(4)}  (${rate}% with line)`);
  }
  await p.$disconnect();
})();
