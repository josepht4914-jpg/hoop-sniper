// Broader signal research — measure correlation across player props,
// game totals, AND spreads. Goal: find ANY factor with r² > 2% that
// isn't already in the model.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: ["error"] });

interface DataPoint {
  factorValue: number;
  performanceDelta: number;
}

function pearsonCorrelation(data: DataPoint[]): { r: number; rSquared: number; n: number; tag: string } {
  if (data.length < 10) return { r: 0, rSquared: 0, n: data.length, tag: "thin" };
  const n = data.length;
  const meanX = data.reduce((s, p) => s + p.factorValue, 0) / n;
  const meanY = data.reduce((s, p) => s + p.performanceDelta, 0) / n;
  let cov = 0,
    varX = 0,
    varY = 0;
  for (const p of data) {
    cov += (p.factorValue - meanX) * (p.performanceDelta - meanY);
    varX += (p.factorValue - meanX) ** 2;
    varY += (p.performanceDelta - meanY) ** 2;
  }
  const r = cov / Math.sqrt(varX * varY);
  const t = r * Math.sqrt((n - 2) / Math.max(1e-9, 1 - r * r));
  let tag = "noise";
  if (Math.abs(t) > 3.3) tag = "✅✅✅";
  else if (Math.abs(t) > 2.6) tag = "✅✅";
  else if (Math.abs(t) > 2.0) tag = "✅";
  else if (Math.abs(t) > 1.4) tag = "⚠";
  return { r, rSquared: r * r, n, tag };
}

function summarize(name: string, data: DataPoint[]): void {
  const c = pearsonCorrelation(data);
  const verdict =
    c.rSquared >= 0.05
      ? "🚀 BIG"
      : c.rSquared >= 0.02
        ? "✅ ship"
        : c.rSquared >= 0.005
          ? "⚠ marginal"
          : "❌ noise";
  console.log(
    `  ${name.padEnd(60)} n=${String(c.n).padStart(6)}  r=${c.r.toFixed(3).padStart(7)}  r²=${(c.rSquared * 100).toFixed(2).padStart(6)}%  ${c.tag}  ${verdict}`,
  );
}

async function main(): Promise<void> {
  console.log("=== Broad signal research ===\n");

  // ─────────────────────────────────────────────────────────────────
  // PLAYER-PROP TARGETS
  // ─────────────────────────────────────────────────────────────────
  console.log("PLAYER-PROP signals (target: actual_stat - season_avg)\n");

  const seasonStats = await prisma.playerStats.findMany({
    where: { scope: "season", gamesPlayed: { gte: 20 } },
    select: { playerId: true, pointsPerGame: true, reboundsPerGame: true, assistsPerGame: true, threesMadePerGame: true, minutesPerGame: true },
  });
  const seasonAvg = new Map(seasonStats.map((s) => [s.playerId, s]));

  const last15Stats = await prisma.playerStats.findMany({
    where: { scope: "last15" },
    select: { playerId: true, pointsPerGame: true, reboundsPerGame: true, assistsPerGame: true, threesMadePerGame: true },
  });
  const last15Avg = new Map(last15Stats.map((s) => [s.playerId, s]));

  const logs = await prisma.playerGameLog.findMany({
    where: {
      minutes: { gte: 15 },
      game: { homeScore: { not: null }, awayScore: { not: null } },
    },
    select: {
      playerId: true,
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
      minutes: true,
      gameId: true,
      game: { select: { date: true, homeTeamId: true, awayTeamId: true } },
      player: { select: { teamId: true, position: true } },
    },
    take: 25000,
  });

  // Signal A: last15 deviation from season — does recent form predict?
  // (i.e., is last15 a meaningful leading indicator?)
  for (const stat of ["points", "rebounds", "assists"] as const) {
    const data: DataPoint[] = [];
    for (const l of logs) {
      const sa = seasonAvg.get(l.playerId);
      const l15 = last15Avg.get(l.playerId);
      if (!sa || !l15) continue;
      const baseField = stat === "points" ? "pointsPerGame" : stat === "rebounds" ? "reboundsPerGame" : "assistsPerGame";
      const base = sa[baseField as keyof typeof sa] as number;
      const last15 = l15[baseField as keyof typeof l15] as number | undefined;
      if (typeof last15 !== "number" || base < 4) continue;
      data.push({
        factorValue: last15 - base, // recent form delta
        performanceDelta: l[stat] - base,
      });
    }
    summarize(`A. last-15 form delta predicts ${stat}`, data);
  }

  // Signal B: player CV (consistency) — high-CV players SHOULD have wider misses
  // Test: does CV correlate with absolute residual?
  for (const stat of ["points", "rebounds", "assists"] as const) {
    const data: DataPoint[] = [];
    for (const l of logs) {
      const sa = seasonAvg.get(l.playerId);
      if (!sa) continue;
      const baseField = stat === "points" ? "pointsPerGame" : stat === "rebounds" ? "reboundsPerGame" : "assistsPerGame";
      const base = sa[baseField as keyof typeof sa] as number;
      if (base < 4) continue;
      // CV needs game logs — skip for now, use base as proxy
      data.push({
        factorValue: base, // higher base = more stat to vary
        performanceDelta: Math.abs(l[stat] - base),
      });
    }
    summarize(`B. baseline magnitude vs absolute residual on ${stat}`, data);
  }

  // Signal C: minutes deviation — playing more than usual
  const dataMinPts: DataPoint[] = [];
  const dataMinReb: DataPoint[] = [];
  const dataMinAst: DataPoint[] = [];
  for (const l of logs) {
    const sa = seasonAvg.get(l.playerId);
    if (!sa || sa.minutesPerGame < 18) continue;
    const minDelta = l.minutes - sa.minutesPerGame;
    if (Math.abs(minDelta) < 1) continue;
    dataMinPts.push({ factorValue: minDelta, performanceDelta: l.points - sa.pointsPerGame });
    dataMinReb.push({ factorValue: minDelta, performanceDelta: l.rebounds - sa.reboundsPerGame });
    dataMinAst.push({ factorValue: minDelta, performanceDelta: l.assists - sa.assistsPerGame });
  }
  summarize("C. minutes_played - season_mpg → points delta", dataMinPts);
  summarize("C. minutes_played - season_mpg → rebounds delta", dataMinReb);
  summarize("C. minutes_played - season_mpg → assists delta", dataMinAst);

  // Signal D: opponent's recent total points allowed (last 10 games for THAT opponent)
  // Compute opp's rolling allowed-PPG
  const teamGameTotals = new Map<string, Array<{ date: Date; allowed: number }>>();
  const allGames = await prisma.game.findMany({
    where: { homeScore: { not: null }, awayScore: { not: null } },
    select: { id: true, date: true, homeTeamId: true, awayTeamId: true, homeScore: true, awayScore: true },
    orderBy: { date: "asc" },
  });
  for (const g of allGames) {
    const homeArr = teamGameTotals.get(g.homeTeamId) ?? [];
    homeArr.push({ date: g.date, allowed: g.awayScore! });
    teamGameTotals.set(g.homeTeamId, homeArr);
    const awayArr = teamGameTotals.get(g.awayTeamId) ?? [];
    awayArr.push({ date: g.date, allowed: g.homeScore! });
    teamGameTotals.set(g.awayTeamId, awayArr);
  }
  // For each player game, opp's last-5 allowed PPG (before this game)
  const dataOppAllowed: DataPoint[] = [];
  for (const l of logs) {
    const playerTeamId = l.player.teamId;
    if (!playerTeamId) continue;
    const oppTeamId = l.game.homeTeamId === playerTeamId ? l.game.awayTeamId : l.game.homeTeamId;
    const oppHistory = teamGameTotals.get(oppTeamId);
    if (!oppHistory) continue;
    const before = oppHistory.filter((h) => h.date < l.game.date).slice(-5);
    if (before.length < 3) continue;
    const oppLast5Allowed = before.reduce((s, h) => s + h.allowed, 0) / before.length;
    const sa = seasonAvg.get(l.playerId);
    if (!sa || sa.pointsPerGame < 8) continue;
    dataOppAllowed.push({
      factorValue: oppLast5Allowed - 110, // 110 ≈ league avg total
      performanceDelta: l.points - sa.pointsPerGame,
    });
  }
  summarize("D. opp last-5 PPG allowed → player points delta", dataOppAllowed);

  // ─────────────────────────────────────────────────────────────────
  // GAME-TOTAL TARGETS
  // ─────────────────────────────────────────────────────────────────
  console.log("\nGAME-TOTAL signals (target: actual_total - 220 league avg)\n");

  // Build per-game records
  const gameRows = await prisma.game.findMany({
    where: { homeScore: { not: null }, awayScore: { not: null } },
    select: { id: true, date: true, homeTeamId: true, awayTeamId: true, homeScore: true, awayScore: true },
  });

  // Pre-aggregate team rolling pace/scoring
  const teamLast5Total = new Map<string, Array<{ date: Date; total: number }>>();
  for (const g of allGames) {
    const total = g.homeScore! + g.awayScore!;
    for (const tid of [g.homeTeamId, g.awayTeamId]) {
      const arr = teamLast5Total.get(tid) ?? [];
      arr.push({ date: g.date, total });
      teamLast5Total.set(tid, arr);
    }
  }

  // Signal E: BOTH teams' last-5 total avg → predicts tonight's total?
  const dataTotalE: DataPoint[] = [];
  for (const g of gameRows) {
    const homeHist = (teamLast5Total.get(g.homeTeamId) ?? []).filter((h) => h.date < g.date).slice(-5);
    const awayHist = (teamLast5Total.get(g.awayTeamId) ?? []).filter((h) => h.date < g.date).slice(-5);
    if (homeHist.length < 3 || awayHist.length < 3) continue;
    const homeAvg = homeHist.reduce((s, h) => s + h.total, 0) / homeHist.length;
    const awayAvg = awayHist.reduce((s, h) => s + h.total, 0) / awayHist.length;
    const combinedRecent = (homeAvg + awayAvg) / 2;
    dataTotalE.push({
      factorValue: combinedRecent - 220,
      performanceDelta: g.homeScore! + g.awayScore! - 220,
    });
  }
  summarize("E. combined last-5 total avg → game total", dataTotalE);

  // Signal F: home team's last-5 total avg ALONE
  const dataTotalF: DataPoint[] = [];
  for (const g of gameRows) {
    const homeHist = (teamLast5Total.get(g.homeTeamId) ?? []).filter((h) => h.date < g.date).slice(-5);
    if (homeHist.length < 3) continue;
    const homeAvg = homeHist.reduce((s, h) => s + h.total, 0) / homeHist.length;
    dataTotalF.push({
      factorValue: homeAvg - 220,
      performanceDelta: g.homeScore! + g.awayScore! - 220,
    });
  }
  summarize("F. home-team last-5 total avg alone → game total", dataTotalF);

  // ─────────────────────────────────────────────────────────────────
  // SPREAD TARGETS
  // ─────────────────────────────────────────────────────────────────
  console.log("\nSPREAD signals (target: actual_home_margin)\n");

  // Pre-aggregate team rolling margin
  const teamMarginHistory = new Map<string, Array<{ date: Date; margin: number }>>();
  for (const g of allGames) {
    const homeArr = teamMarginHistory.get(g.homeTeamId) ?? [];
    homeArr.push({ date: g.date, margin: g.homeScore! - g.awayScore! });
    teamMarginHistory.set(g.homeTeamId, homeArr);
    const awayArr = teamMarginHistory.get(g.awayTeamId) ?? [];
    awayArr.push({ date: g.date, margin: g.awayScore! - g.homeScore! });
    teamMarginHistory.set(g.awayTeamId, awayArr);
  }

  // Signal G: home_team last-5 avg margin - away_team last-5 avg margin → tonight's margin
  const dataSpreadG: DataPoint[] = [];
  for (const g of gameRows) {
    const homeHist = (teamMarginHistory.get(g.homeTeamId) ?? []).filter((h) => h.date < g.date).slice(-5);
    const awayHist = (teamMarginHistory.get(g.awayTeamId) ?? []).filter((h) => h.date < g.date).slice(-5);
    if (homeHist.length < 3 || awayHist.length < 3) continue;
    const homeAvg = homeHist.reduce((s, h) => s + h.margin, 0) / homeHist.length;
    const awayAvg = awayHist.reduce((s, h) => s + h.margin, 0) / awayHist.length;
    dataSpreadG.push({
      factorValue: homeAvg - awayAvg,
      performanceDelta: g.homeScore! - g.awayScore!,
    });
  }
  summarize("G. (home last-5 margin) - (away last-5 margin) → home margin", dataSpreadG);

  // Signal H: home advantage residuals — was the team home-strong last 5?
  const teamHomeRoadHist = new Map<string, { home: number[]; road: number[] }>();
  for (const g of allGames) {
    const homeMargin = g.homeScore! - g.awayScore!;
    const homeRec = teamHomeRoadHist.get(g.homeTeamId) ?? { home: [], road: [] };
    homeRec.home.push(homeMargin);
    teamHomeRoadHist.set(g.homeTeamId, homeRec);
    const awayRec = teamHomeRoadHist.get(g.awayTeamId) ?? { home: [], road: [] };
    awayRec.road.push(-homeMargin);
    teamHomeRoadHist.set(g.awayTeamId, awayRec);
  }
  const dataSpreadH: DataPoint[] = [];
  for (const g of gameRows) {
    const homeRec = teamHomeRoadHist.get(g.homeTeamId);
    const awayRec = teamHomeRoadHist.get(g.awayTeamId);
    if (!homeRec || !awayRec || homeRec.home.length < 5 || awayRec.road.length < 5) continue;
    const homeStrength = homeRec.home.reduce((s, x) => s + x, 0) / homeRec.home.length;
    const awayStrength = awayRec.road.reduce((s, x) => s + x, 0) / awayRec.road.length;
    dataSpreadH.push({
      factorValue: homeStrength - awayStrength,
      performanceDelta: g.homeScore! - g.awayScore!,
    });
  }
  summarize("H. (home@home avg margin) - (away@away avg margin) → home margin", dataSpreadH);

  // Signal I: ELO-based spread — already used internally
  const eloRows = await prisma.eloRating.findMany({
    select: { teamId: true, rating: true },
  });
  const eloByTeam = new Map(eloRows.map((e) => [e.teamId, e.rating]));
  const dataSpreadI: DataPoint[] = [];
  for (const g of gameRows) {
    const homeElo = eloByTeam.get(g.homeTeamId);
    const awayElo = eloByTeam.get(g.awayTeamId);
    if (homeElo == null || awayElo == null) continue;
    dataSpreadI.push({
      factorValue: homeElo - awayElo,
      performanceDelta: g.homeScore! - g.awayScore!,
    });
  }
  summarize("I. ELO differential → home margin", dataSpreadI);

  console.log("\n=== Verdict legend ===");
  console.log("  🚀 BIG     — r² ≥ 5%  (rare, ship immediately)");
  console.log("  ✅ ship    — r² ≥ 2%  (good, ship)");
  console.log("  ⚠ marginal — r² ≥ 0.5% (small, optional)");
  console.log("  ❌ noise   — r² < 0.5% (skip)");

  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
