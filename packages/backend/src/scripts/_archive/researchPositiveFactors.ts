// Research: do the three proposed positive-counterweight factors
// (Rest advantage, First home game post road trip, Pace surplus)
// actually correlate with player performance, or is it noise?
//
// Method: for each factor, find games where the condition fired,
// compute the player's stat-line delta vs their season average,
// then aggregate over all such games and compute mean + t-stat.
//
// Threshold for shipping a factor: t-stat ≥ 2.0 (~95% confident
// the effect is real, not noise). Below that, the factor is too
// noisy to ship with any specific multiplier.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: ["error"] });

interface Sample {
  playerId: string;
  delta: number; // game stat - season avg
  base: number; // season avg (for percentage interpretation)
}

function summarize(samples: Sample[], label: string): void {
  if (samples.length === 0) {
    console.log(`\n${label}: NO SAMPLES`);
    return;
  }
  const n = samples.length;
  const mean = samples.reduce((s, x) => s + x.delta, 0) / n;
  const variance = samples.reduce((s, x) => s + (x.delta - mean) ** 2, 0) / Math.max(1, n - 1);
  const stddev = Math.sqrt(variance);
  const se = stddev / Math.sqrt(n);
  const tStat = se > 0 ? mean / se : 0;
  const avgBase = samples.reduce((s, x) => s + x.base, 0) / n;
  const pctEffect = avgBase > 0 ? (mean / avgBase) * 100 : 0;
  const ciLow = mean - 1.96 * se;
  const ciHigh = mean + 1.96 * se;
  console.log(`\n${label}`);
  console.log(`  Sample size:     ${n}`);
  console.log(`  Mean delta:      ${mean >= 0 ? "+" : ""}${mean.toFixed(2)}`);
  console.log(`  As % of base:    ${pctEffect >= 0 ? "+" : ""}${pctEffect.toFixed(2)}%`);
  console.log(`  Std dev:         ${stddev.toFixed(2)}`);
  console.log(`  t-stat:          ${tStat.toFixed(2)} ${Math.abs(tStat) >= 2 ? "✅ REAL" : Math.abs(tStat) >= 1.4 ? "⚠ directional" : "❌ noise"}`);
  console.log(`  95% CI:          [${ciLow.toFixed(2)}, ${ciHigh.toFixed(2)}]`);
  console.log(`  Recommended multiplier: ${pctEffect.toFixed(2)}% of baseline`);
}

async function getSeasonAvgs(): Promise<Map<string, { points: number; rebounds: number; assists: number }>> {
  // Pull season-scope PlayerStats so we can compute deltas per player
  const stats = await prisma.playerStats.findMany({
    where: { scope: "season", gamesPlayed: { gte: 20 } },
    select: { playerId: true, pointsPerGame: true, reboundsPerGame: true, assistsPerGame: true },
  });
  const map = new Map<string, { points: number; rebounds: number; assists: number }>();
  for (const s of stats) {
    map.set(s.playerId, {
      points: s.pointsPerGame,
      rebounds: s.reboundsPerGame,
      assists: s.assistsPerGame,
    });
  }
  return map;
}

async function researchRestAdvantage(seasonAvg: Map<string, { points: number; rebounds: number; assists: number }>): Promise<void> {
  // Games where TEAM A had ≥2 more days rest than TEAM B.
  // Compare team A's players' scoring to their season avg.
  // Pull all TeamScheduleContext rows joined to game with both teams' rest.
  const allCtx = await prisma.teamScheduleContext.findMany({
    select: {
      gameId: true,
      teamId: true,
      daysOfRest: true,
    },
  });
  // Group by gameId, find pairs.
  const byGame = new Map<string, Array<{ teamId: string; daysOfRest: number }>>();
  for (const c of allCtx) {
    const list = byGame.get(c.gameId) ?? [];
    list.push({ teamId: c.teamId, daysOfRest: c.daysOfRest });
    byGame.set(c.gameId, list);
  }
  // For each game with 2 teams, find the rest-advantaged team.
  const advantagedRows: Array<{ gameId: string; teamId: string }> = [];
  for (const [gameId, list] of byGame) {
    if (list.length !== 2) continue;
    const [a, b] = list;
    const restGap = a.daysOfRest - b.daysOfRest;
    if (Math.abs(restGap) >= 2) {
      const advTeam = restGap > 0 ? a.teamId : b.teamId;
      advantagedRows.push({ gameId, teamId: advTeam });
    }
  }
  console.log(`\nRest advantage: found ${advantagedRows.length} (game, team) pairs with rest_diff ≥ 2`);

  // For each, pull players who played for that team in that game and compute deltas.
  const samples: Sample[] = [];
  // Batch in groups of 100 to keep queries reasonable
  for (let i = 0; i < advantagedRows.length; i += 100) {
    const batch = advantagedRows.slice(i, i + 100);
    const gameIds = batch.map((r) => r.gameId);
    const teamMap = new Map(batch.map((r) => [r.gameId, r.teamId]));
    const logs = await prisma.playerGameLog.findMany({
      where: {
        gameId: { in: gameIds },
        minutes: { gte: 15 },
      },
      select: {
        playerId: true,
        gameId: true,
        points: true,
        player: { select: { teamId: true } },
      },
    });
    for (const log of logs) {
      // Only count if player was on the rest-advantaged team
      if (log.player.teamId !== teamMap.get(log.gameId)) continue;
      const sa = seasonAvg.get(log.playerId);
      if (!sa || sa.points < 8) continue; // skip thin-sample players
      samples.push({
        playerId: log.playerId,
        delta: log.points - sa.points,
        base: sa.points,
      });
    }
  }
  summarize(samples, "REST ADVANTAGE (≥2 days more rest than opp) — points");
}

async function researchFirstHomeGame(seasonAvg: Map<string, { points: number; rebounds: number; assists: number }>): Promise<void> {
  // Games where roadTripLeg = 0 (home) AND the previous game in the team's
  // schedule had roadTripLeg ≥ 3 (3+ game road trip just ended).
  // Find via TeamScheduleContext + Game date ordering.
  const ctxs = await prisma.teamScheduleContext.findMany({
    select: {
      gameId: true,
      teamId: true,
      roadTripLeg: true,
      homeStreakLength: true,
      game: { select: { date: true } },
    },
    orderBy: [{ teamId: "asc" }, { game: { date: "asc" } }],
  });
  // Walk per-team and find "first home after road trip ≥3"
  const byTeam = new Map<string, typeof ctxs>();
  for (const c of ctxs) {
    const list = byTeam.get(c.teamId) ?? [];
    list.push(c);
    byTeam.set(c.teamId, list);
  }
  const firstHomeRows: Array<{ gameId: string; teamId: string }> = [];
  for (const [teamId, list] of byTeam) {
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      // First home game = homeStreakLength === 1 AND previous was a road trip ≥3
      if (cur.homeStreakLength === 1 && prev.roadTripLeg >= 3) {
        firstHomeRows.push({ gameId: cur.gameId, teamId });
      }
    }
  }
  console.log(`\nFirst-home-after-road-trip: found ${firstHomeRows.length} qualifying (game, team) pairs`);

  const samples: Sample[] = [];
  for (let i = 0; i < firstHomeRows.length; i += 100) {
    const batch = firstHomeRows.slice(i, i + 100);
    const gameIds = batch.map((r) => r.gameId);
    const teamMap = new Map(batch.map((r) => [r.gameId, r.teamId]));
    const logs = await prisma.playerGameLog.findMany({
      where: {
        gameId: { in: gameIds },
        minutes: { gte: 15 },
      },
      select: {
        playerId: true,
        gameId: true,
        points: true,
        player: { select: { teamId: true } },
      },
    });
    for (const log of logs) {
      if (log.player.teamId !== teamMap.get(log.gameId)) continue;
      const sa = seasonAvg.get(log.playerId);
      if (!sa || sa.points < 8) continue;
      samples.push({
        playerId: log.playerId,
        delta: log.points - sa.points,
        base: sa.points,
      });
    }
  }
  summarize(samples, "FIRST HOME GAME after road trip ≥3 — points");
}

async function researchPaceSurplus(seasonAvg: Map<string, { points: number; rebounds: number; assists: number }>): Promise<void> {
  // Games where the COMBINED pace projection was high. We approximate
  // by computing combined pace from TeamAdvancedStats season scope.
  // High-pace = both teams pace > 100 (league avg ~98).
  const advanced = await prisma.teamAdvancedStats.findMany({
    where: { scope: "season" },
    select: { teamId: true, pace: true },
  });
  const paceByTeam = new Map<string, number>();
  for (const a of advanced) paceByTeam.set(a.teamId, a.pace);
  const highPaceTeams = new Set([...paceByTeam.entries()].filter(([, p]) => p >= 100).map(([id]) => id));
  console.log(`\nHigh-pace teams (≥100 pace): ${highPaceTeams.size} of ${paceByTeam.size}`);

  // Games where BOTH teams were high pace
  const games = await prisma.game.findMany({
    where: { homeScore: { not: null } },
    select: { id: true, homeTeamId: true, awayTeamId: true },
  });
  const targetGameIds = games
    .filter((g) => highPaceTeams.has(g.homeTeamId) && highPaceTeams.has(g.awayTeamId))
    .map((g) => g.id);
  console.log(`Games with BOTH teams high-pace: ${targetGameIds.length}`);

  // Compare AST volume in these vs season avg
  const samplesAst: Sample[] = [];
  const samplesReb: Sample[] = [];
  for (let i = 0; i < targetGameIds.length; i += 100) {
    const batch = targetGameIds.slice(i, i + 100);
    const logs = await prisma.playerGameLog.findMany({
      where: {
        gameId: { in: batch },
        minutes: { gte: 15 },
      },
      select: { playerId: true, assists: true, rebounds: true },
    });
    for (const log of logs) {
      const sa = seasonAvg.get(log.playerId);
      if (!sa) continue;
      if (sa.assists >= 2) {
        samplesAst.push({ playerId: log.playerId, delta: log.assists - sa.assists, base: sa.assists });
      }
      if (sa.rebounds >= 3) {
        samplesReb.push({ playerId: log.playerId, delta: log.rebounds - sa.rebounds, base: sa.rebounds });
      }
    }
  }
  summarize(samplesAst, "PACE SURPLUS (both teams ≥100 pace) — assists");
  summarize(samplesReb, "PACE SURPLUS (both teams ≥100 pace) — rebounds");
}

(async () => {
  console.log("=== Research: positive-counterweight factor effects ===\n");
  const seasonAvg = await getSeasonAvgs();
  console.log(`Loaded season averages for ${seasonAvg.size} players (≥20 GP)`);

  await researchRestAdvantage(seasonAvg);
  await researchFirstHomeGame(seasonAvg);
  await researchPaceSurplus(seasonAvg);

  console.log("\n=== Recommendations ===");
  console.log("Ship factors with t-stat ≥ 2.0 using the measured % effect as the multiplier.");
  console.log("Skip factors with t-stat < 1.4 (probably noise).");
  console.log("Factors with 1.4 ≤ t-stat < 2.0 → ship with HALF the measured effect (acknowledge uncertainty).");

  await prisma.$disconnect();
})();
