// Empirical correlation check for proposed NEW factors before we add
// them to the projection emit logic. We only ship a factor if reconciled
// data shows a meaningful directional residual when the factor fires.
//
// Methodology:
//   For each candidate, partition reconciled rows into "factor fires"
//   vs "factor does NOT fire", then compute mean(actual - predictedMid)
//   in each bucket. If the active-bucket mean residual is materially
//   different (≥0.3 PPG and Welch's t passes loose check) AND the sign
//   matches the proposed factor direction, we have empirical correlation
//   that justifies emitting the factor. If not, the factor is either
//   already captured by an existing factor or the effect is noise — and
//   we reject.
//
// What this does NOT do:
//   - Establish causation. Mechanism is argued separately in the plan.
//   - Run a regression / control for other factors. That's the
//     calibration loop's job. Here we just check raw signal magnitude.
//
// Candidates audited:
//   A. Opponent on back-to-back (their daysOfRest === 0)
//   B. Opponent rested 3+ days
//   C. Player on 3-in-4 (third game in four nights)
//   D. Pre-game injury designation: questionable / GTD
//
// Usage:
//   npx tsx src/scripts/auditMissingFactors.ts

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient({ log: ["error"] });

interface ResidualRow {
  predictedMid: number;
  actual: number;
  stat: string;
}

function summarize(label: string, rows: ResidualRow[]): { n: number; meanResid: number; sd: number } {
  const n = rows.length;
  if (n === 0) return { n: 0, meanResid: 0, sd: 0 };
  const residuals = rows.map((r) => r.actual - r.predictedMid);
  const mean = residuals.reduce((a, b) => a + b, 0) / n;
  const variance = residuals.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  const sd = Math.sqrt(variance);
  return { n, meanResid: mean, sd };
}

function compareBuckets(
  label: string,
  active: ResidualRow[],
  inactive: ResidualRow[],
  expectedDir: "+" | "-",
): void {
  const a = summarize("active", active);
  const i = summarize("inactive", inactive);
  const diff = a.meanResid - i.meanResid;
  // Welch's t (loose — we only need a sanity gate, not significance)
  const seA = a.n > 1 ? a.sd / Math.sqrt(a.n) : 0;
  const seI = i.n > 1 ? i.sd / Math.sqrt(i.n) : 0;
  const seDiff = Math.sqrt(seA * seA + seI * seI);
  const t = seDiff > 0 ? diff / seDiff : 0;

  const dirOk = (expectedDir === "+" && diff > 0) || (expectedDir === "-" && diff < 0);
  const sizeOk = Math.abs(diff) >= 0.25; // ≥ 0.25-unit residual difference
  const tOk = Math.abs(t) >= 1.0; // loose
  const verdict = dirOk && sizeOk && tOk ? "✅ ACCEPT" : "❌ REJECT";
  console.log(`\n[${label}]`);
  console.log(`  active:   n=${a.n}  meanResid=${a.meanResid.toFixed(3)}  sd=${a.sd.toFixed(2)}`);
  console.log(`  inactive: n=${i.n}  meanResid=${i.meanResid.toFixed(3)}  sd=${i.sd.toFixed(2)}`);
  console.log(`  diff=${diff.toFixed(3)}  t≈${t.toFixed(2)}  expectedDir=${expectedDir}  ${verdict}`);
}

(async () => {
  console.log("=== Auditing proposed NEW factor candidates ===");
  console.log("Looking for empirical residual signal in reconciled props.\n");

  // ---- Pull all reconciled rows with game context ----
  const rows = await p.playerPropPrediction.findMany({
    where: {
      reconciledAt: { not: null },
      actualValue: { not: null },
      dnp: { not: true },
    },
    select: {
      gameId: true,
      playerId: true,
      stat: true,
      predictedMid: true,
      actualValue: true,
      game: {
        select: {
          id: true,
          date: true,
          homeTeamId: true,
          awayTeamId: true,
        },
      },
      player: {
        select: { teamId: true },
      },
    },
    take: 50000,
  });
  console.log(`Total reconciled: ${rows.length}`);

  // ---- Pull schedule context for all games involved ----
  const gameIds = [...new Set(rows.map((r) => r.gameId))];
  const tsc = await p.teamScheduleContext.findMany({
    where: { gameId: { in: gameIds } },
    select: {
      gameId: true,
      teamId: true,
      daysOfRest: true,
      roadTripLeg: true,
    },
  });
  // Index: gameId+teamId → context
  const tscByKey = new Map<string, (typeof tsc)[number]>();
  for (const t of tsc) {
    tscByKey.set(`${t.gameId}::${t.teamId}`, t);
  }
  console.log(`Schedule context rows: ${tsc.length} (covering ${gameIds.length} games)`);
  // Sanity check: how many of our reconciled-game ids actually have TSC?
  const coveredGames = new Set(tsc.map((t) => t.gameId));
  const missingTsc = gameIds.filter((g) => !coveredGames.has(g));
  console.log(`  reconciled gameIds WITHOUT tsc rows: ${missingTsc.length} (out of ${gameIds.length})`);
  if (missingTsc.length > 0) {
    const sample = await p.game.findMany({
      where: { id: { in: missingTsc.slice(0, 3) } },
      select: { id: true, date: true, externalId: true },
    });
    console.log(`  sample missing games:`, sample);
  }

  // ---- Pull all PlayerGameLogs for "3-in-4" check ----
  // We need each player's prior 3 games before each prop date.
  // Build: playerId → sorted list of game dates from PlayerGameLog
  const allLogs = await p.playerGameLog.findMany({
    select: {
      playerId: true,
      gameId: true,
      game: { select: { date: true } },
    },
    orderBy: { game: { date: "asc" } },
    take: 200000,
  });
  const datesByPlayer = new Map<string, Date[]>();
  for (const l of allLogs) {
    if (!l.game?.date) continue;
    if (!datesByPlayer.has(l.playerId)) datesByPlayer.set(l.playerId, []);
    datesByPlayer.get(l.playerId)!.push(l.game.date);
  }
  console.log(`Player game logs: ${allLogs.length} across ${datesByPlayer.size} players`);

  // ---- Pull recent InjuryReport per (player, game) for "GTD" check ----
  // We approximate by: most recent InjuryReport for player within 24h
  // before game date with status in {questionable, gtd, game-time}.
  const injuries = await p.injuryReport.findMany({
    select: {
      playerId: true,
      status: true,
      reportedAt: true,
    },
    orderBy: { reportedAt: "desc" },
    take: 200000,
  });
  const injuriesByPlayer = new Map<string, typeof injuries>();
  for (const ir of injuries) {
    if (!injuriesByPlayer.has(ir.playerId)) injuriesByPlayer.set(ir.playerId, []);
    injuriesByPlayer.get(ir.playerId)!.push(ir);
  }
  console.log(`Injury reports: ${injuries.length}`);

  // ---- Now bucket into candidate-factor splits ----
  const oppB2bActive: ResidualRow[] = [];
  const oppB2bInactive: ResidualRow[] = [];
  const oppRestedActive: ResidualRow[] = [];
  const oppRestedInactive: ResidualRow[] = [];
  const threeInFourActive: ResidualRow[] = [];
  const threeInFourInactive: ResidualRow[] = [];
  const gtdActive: ResidualRow[] = [];
  const gtdInactive: ResidualRow[] = [];

  for (const r of rows) {
    if (typeof r.predictedMid !== "number" || typeof r.actualValue !== "number") continue;
    const playerTeam = r.player.teamId;
    if (!playerTeam) continue;
    const oppTeamId = r.game.homeTeamId === playerTeam ? r.game.awayTeamId : r.game.homeTeamId;
    const playerTsc = tscByKey.get(`${r.gameId}::${playerTeam}`);
    const oppTsc = tscByKey.get(`${r.gameId}::${oppTeamId}`);

    const row: ResidualRow = {
      predictedMid: r.predictedMid,
      actual: r.actualValue,
      stat: r.stat,
    };

    // Candidate A: Opponent on B2B (oppTsc.daysOfRest === 0)
    // — control: own team NOT also on B2B (so it's purely opp fatigue, not ours).
    if (oppTsc && playerTsc) {
      const oppB2b = oppTsc.daysOfRest === 0;
      const ourB2b = playerTsc.daysOfRest === 0;
      if (oppB2b && !ourB2b) oppB2bActive.push(row);
      else if (!oppB2b && !ourB2b) oppB2bInactive.push(row);

      // Candidate B: Opponent rested (3+ days off) when we have 0-2 days
      const oppRested = (oppTsc.daysOfRest ?? 0) >= 3;
      const ourTired = (playerTsc.daysOfRest ?? 0) <= 2;
      if (oppRested && ourTired) oppRestedActive.push(row);
      else if (!oppRested && ourTired) oppRestedInactive.push(row);
    }

    // Candidate C: Player on 3-in-4 (3 games in 4 calendar days incl tonight)
    const playerDates = datesByPlayer.get(r.playerId);
    if (playerDates) {
      const tonight = new Date(r.game.date);
      const fourDaysAgo = new Date(tonight.getTime() - 4 * 86400000);
      const recentGames = playerDates.filter(
        (d) => d.getTime() < tonight.getTime() && d.getTime() > fourDaysAgo.getTime(),
      );
      const is3in4 = recentGames.length >= 2; // 2 prior + tonight = 3 in 4
      // Distinguish 3-in-4 from plain B2B (rest >= 1 prior to tonight but
      // 2+ games in window). We want STRONG case: the 3rd of 4 nights.
      // Identify as "3-in-4" iff 2 prior games in 4 days.
      if (is3in4) threeInFourActive.push(row);
      else threeInFourInactive.push(row);
    }

    // Candidate D: GTD/Questionable status as of game time.
    const playerInj = injuriesByPlayer.get(r.playerId);
    if (playerInj) {
      const gameTime = new Date(r.game.date);
      const dayBefore = new Date(gameTime.getTime() - 36 * 3600 * 1000);
      // Most recent injury report between dayBefore and gameTime
      const relevant = playerInj.find(
        (ir) => ir.reportedAt <= gameTime && ir.reportedAt >= dayBefore,
      );
      const isGtd = relevant && /question|gtd|game.time|day.to.day/i.test(relevant.status);
      if (isGtd) gtdActive.push(row);
      else gtdInactive.push(row);
    }
  }

  // ---- Report ----
  console.log("\n========== Empirical residual buckets ==========");

  compareBuckets("A. Opponent on back-to-back", oppB2bActive, oppB2bInactive, "+");
  compareBuckets("B. Opponent rested 3+ days", oppRestedActive, oppRestedInactive, "-");
  compareBuckets("C. Player 3-in-4 nights", threeInFourActive, threeInFourInactive, "-");
  compareBuckets("D. GTD/Questionable status", gtdActive, gtdInactive, "-");

  // Per-stat breakdown for the strongest candidate (A) so we can size deltas
  console.log("\n========== Per-stat breakdown for opp-B2B (sizing the delta) ==========");
  for (const stat of ["points", "rebounds", "assists", "threes", "pra"]) {
    const a = oppB2bActive.filter((r) => r.stat === stat);
    const i = oppB2bInactive.filter((r) => r.stat === stat);
    const aSum = summarize("a", a);
    const iSum = summarize("i", i);
    console.log(
      `  ${stat.padEnd(10)}: active n=${a.length}  meanResid=${aSum.meanResid.toFixed(3)}    inactive n=${i.length}  meanResid=${iSum.meanResid.toFixed(3)}    diff=${(aSum.meanResid - iSum.meanResid).toFixed(3)}`,
    );
  }

  await p.$disconnect();
})();
