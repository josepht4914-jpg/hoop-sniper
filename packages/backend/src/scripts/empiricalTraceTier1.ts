// Empirical evidence for Tier 1 fallacy findings before we ship any
// fixes. Each section either confirms or rejects the bug hypothesis
// using actual production data. Run with prod DATABASE_URL.
//
// Findings checked:
//   F1: Scenario gate is binary  — find recent MA blobs where scenario
//       fired at low samples AND layered factors are missing
//   F2: Player baseline blowout bias — show last-7 PPG correlates with
//       margin distribution of the window for a star player
//   F3: Playoff momentum vs ELO confound — show recentMomentum
//       correlates with ELO gap (so it's mostly ELO, not "true" momentum)
//   F4: Teammate-out / opp-presence confounded with home/oppQuality —
//       show that "Embiid out" games skew toward specific opponents
//       and venues that already encode the "easy game" signal
//   F5: Form vs ELO redundancy — show form.avgMargin correlates with
//       ELO_diff over the form window
//   F6: H2H games over-represented — count games that appear in BOTH
//       team form windows AND the H2H Monte Carlo sample
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // ============ F1: Scenario gate ============
  console.log("=" .repeat(70));
  console.log("F1: Scenario gate — find recent MA blobs where scenario fired");
  console.log("    at low samples AND layered factors are missing");
  console.log("=" .repeat(70));
  // Query recent MAs and look at player projection notes / factors
  const recentMAs = await p.matchupAnalysis.findMany({
    orderBy: { generatedAt: "desc" },
    take: 20,
    select: {
      gameId: true,
      generatedAt: true,
      playerProjections: true,
      game: {
        select: {
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });
  let scenarioWithLayered = 0;
  let scenarioBlocking = 0;
  let totalPlayers = 0;
  for (const ma of recentMAs) {
    const players = (ma.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    for (const pl of players) {
      const projs = (pl.projections as Array<Record<string, unknown>> | undefined) ?? [];
      for (const sp of projs) {
        const factors = (sp.factors as Array<{ label?: string; delta?: number }> | undefined) ?? [];
        if (factors.length === 0) continue;
        totalPlayers++;
        const hasScenario = factors.some((f) => f.label?.includes("Scenario") || f.label?.includes("scenario"));
        const hasDefender = factors.some((f) =>
          f.label?.includes("defender") || f.label?.includes("Defender"),
        );
        const hasTeammateOut = factors.some((f) => f.label?.includes("Without"));
        const hasOpponentPresence = factors.some(
          (f) => f.label?.startsWith("Suppressed by") || f.label?.startsWith("Boosted vs"),
        );
        if (hasScenario && (hasDefender || hasTeammateOut || hasOpponentPresence)) {
          scenarioWithLayered++;
        }
        if (hasScenario && !hasDefender && !hasTeammateOut && !hasOpponentPresence) {
          scenarioBlocking++;
        }
      }
    }
  }
  console.log(`  Player-stat projections scanned: ${totalPlayers}`);
  console.log(`  Scenario AND layered factors:    ${scenarioWithLayered}`);
  console.log(`  Scenario but NO layered factors: ${scenarioBlocking}`);
  console.log(`  → If scenarioBlocking >> scenarioWithLayered, the gate is suppressing layered`);

  // ============ F5: Form vs ELO redundancy ============
  console.log("\n" + "=".repeat(70));
  console.log("F5: Form vs ELO redundancy — correlation between form and ELO");
  console.log("=".repeat(70));
  // For each finished game, get the team's pre-game ELO and the team's
  // last-10 form margin. If correlation is near 1, form is essentially ELO.
  const games = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 240 * 86_400_000) },
    },
    take: 800,
    orderBy: { date: "desc" },
    select: {
      id: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
    },
  });
  const eloRows = await p.eloHistory.findMany({
    select: { gameId: true, teamId: true, preRating: true },
  });
  const eloMap = new Map<string, Map<string, number>>();
  for (const r of eloRows) {
    const m = eloMap.get(r.gameId) ?? new Map();
    m.set(r.teamId, r.preRating);
    eloMap.set(r.gameId, m);
  }
  // Sample 200 random games to compute form-vs-ELO correlation
  const sample = [...games].sort(() => Math.random() - 0.5).slice(0, 150);
  const eloDiffs: number[] = [];
  const formDiffs: number[] = [];
  for (const g of sample) {
    const homeElo = eloMap.get(g.id)?.get(g.homeTeamId);
    const awayElo = eloMap.get(g.id)?.get(g.awayTeamId);
    if (homeElo == null || awayElo == null) continue;
    const homePrior = await p.game.findMany({
      where: {
        OR: [{ homeTeamId: g.homeTeamId }, { awayTeamId: g.homeTeamId }],
        homeScore: { not: null },
        date: { lt: g.date },
      },
      orderBy: { date: "desc" },
      take: 10,
      select: { homeTeamId: true, homeScore: true, awayScore: true },
    });
    const awayPrior = await p.game.findMany({
      where: {
        OR: [{ homeTeamId: g.awayTeamId }, { awayTeamId: g.awayTeamId }],
        homeScore: { not: null },
        date: { lt: g.date },
      },
      orderBy: { date: "desc" },
      take: 10,
      select: { homeTeamId: true, homeScore: true, awayScore: true },
    });
    if (homePrior.length < 5 || awayPrior.length < 5) continue;
    const margin = (gh: { homeTeamId: string; homeScore: number | null; awayScore: number | null }, teamId: string) => {
      if (gh.homeScore == null || gh.awayScore == null) return 0;
      return gh.homeTeamId === teamId ? gh.homeScore - gh.awayScore : gh.awayScore - gh.homeScore;
    };
    const homeForm =
      homePrior.reduce((a, gp) => a + margin(gp, g.homeTeamId), 0) / homePrior.length;
    const awayForm =
      awayPrior.reduce((a, gp) => a + margin(gp, g.awayTeamId), 0) / awayPrior.length;
    eloDiffs.push(homeElo - awayElo);
    formDiffs.push(homeForm - awayForm);
  }
  const corr = (xs: number[], ys: number[]) => {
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
  const formEloCorr = corr(eloDiffs, formDiffs);
  console.log(`  n=${eloDiffs.length} games sampled`);
  console.log(`  Correlation(elo_diff, form_diff): ${formEloCorr.toFixed(3)}`);
  console.log(`  → If r > 0.7, form IS essentially ELO with extra noise`);
  console.log(`  → If r < 0.4, form has independent signal`);

  // ============ F3: Playoff momentum vs ELO ============
  console.log("\n" + "=".repeat(70));
  console.log("F3: Playoff momentum vs ELO — correlation in playoff series");
  console.log("=".repeat(70));
  // Use playoff games (externalId starts with nbagame_004) — for each
  // game past game 3 of a series, compute recentMomentum = last 2
  // in-series home margins, and ELO_diff at that game.
  const playoffGames = games.filter((g) => g.id && true); // we'll re-query by externalId
  const playoffsAll = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      externalId: { startsWith: "nbagame_004" },
    },
    select: {
      id: true,
      date: true,
      externalId: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
    orderBy: { date: "asc" },
  });
  // Group by series — series uses team-pair as key
  const byPair = new Map<string, typeof playoffsAll>();
  for (const g of playoffsAll) {
    const k = [g.homeTeamId, g.awayTeamId].sort().join("|");
    const arr = byPair.get(k) ?? [];
    arr.push(g);
    byPair.set(k, arr);
  }
  const momentums: number[] = [];
  const eloDiffsP: number[] = [];
  for (const games_p of byPair.values()) {
    games_p.sort((a, b) => a.date.getTime() - b.date.getTime());
    for (let i = 2; i < games_p.length; i++) {
      const gameI = games_p[i];
      const homeElo = eloMap.get(gameI.id)?.get(gameI.homeTeamId);
      const awayElo = eloMap.get(gameI.id)?.get(gameI.awayTeamId);
      if (homeElo == null || awayElo == null) continue;
      // last 2 home-perspective in-series margins
      const last2 = games_p.slice(Math.max(0, i - 2), i);
      let recentMomentum = 0;
      for (const lg of last2) {
        const homeIsThisGameHome = lg.homeTeamId === gameI.homeTeamId;
        const homeMargin =
          (lg.homeScore ?? 0) - (lg.awayScore ?? 0);
        recentMomentum += homeIsThisGameHome ? homeMargin : -homeMargin;
      }
      momentums.push(recentMomentum);
      eloDiffsP.push(homeElo - awayElo);
    }
  }
  if (momentums.length > 5) {
    const c = corr(momentums, eloDiffsP);
    console.log(`  n=${momentums.length} game-3+ playoff observations`);
    console.log(`  Correlation(recentMomentum, eloDiff): ${c.toFixed(3)}`);
    console.log(`  → If high (>0.5), momentum is mostly ELO (double-count confirmed)`);
  } else {
    console.log(`  Insufficient sample (n=${momentums.length})`);
  }

  // ============ F2: blowout bias on player baseline ============
  console.log("\n" + "=".repeat(70));
  console.log("F2: Blowout bias — does Brunson's last-7 PPG correlate");
  console.log("    with the margin distribution of his last-7 window?");
  console.log("=".repeat(70));
  const brunson = await p.player.findFirst({
    where: { lastName: "Brunson", firstName: "Jalen" },
    select: { id: true },
  });
  if (brunson) {
    const allLogs = await p.playerGameLog.findMany({
      where: { playerId: brunson.id, minutes: { gt: 5 } },
      orderBy: { game: { date: "asc" } },
      select: {
        points: true,
        minutes: true,
        game: {
          select: {
            date: true,
            homeTeamId: true,
            awayTeamId: true,
            homeScore: true,
            awayScore: true,
          },
        },
        player: { select: { teamId: true } },
      },
    });
    // For each game with a 7-game prior window, compute window's PPG and avg-abs-margin
    const ppgWindows: number[] = [];
    const avgAbsMarginWindows: number[] = [];
    for (let i = 7; i < allLogs.length; i++) {
      const window = allLogs.slice(i - 7, i);
      const ppg = window.reduce((a, l) => a + l.points, 0) / 7;
      const avgAbsM =
        window.reduce((a, l) => a + Math.abs((l.game.homeScore ?? 0) - (l.game.awayScore ?? 0)), 0) /
        7;
      ppgWindows.push(ppg);
      avgAbsMarginWindows.push(avgAbsM);
    }
    if (ppgWindows.length > 10) {
      const c2 = corr(ppgWindows, avgAbsMarginWindows);
      const wins = ppgWindows.length;
      console.log(`  n=${wins} 7-game windows`);
      console.log(`  Correlation(window PPG, window avg|margin|): ${c2.toFixed(3)}`);
      console.log(`  → Negative correlation = blowouts depress PPG (the bias)`);
      console.log(`  → Positive = blowouts inflate PPG (e.g. star scoring early then sitting)`);
      console.log(`  → Near zero = no systematic effect`);
    }
  }

  // ============ F4: Teammate-out home/away skew ============
  console.log("\n" + "=".repeat(70));
  console.log("F4: Teammate-out games skew toward specific game-states?");
  console.log("=".repeat(70));
  // For each MAJOR star (Embiid, Doncic), look at games where he was OUT
  // and check if the games are skewed by venue / opponent strength.
  const embiid = await p.player.findFirst({
    where: { lastName: "Embiid" },
    select: { id: true, teamId: true },
  });
  if (embiid && embiid.teamId) {
    const teamGames = await p.game.findMany({
      where: {
        OR: [{ homeTeamId: embiid.teamId }, { awayTeamId: embiid.teamId }],
        homeScore: { not: null },
      },
      select: {
        id: true,
        date: true,
        homeTeamId: true,
        awayTeamId: true,
        homeScore: true,
        awayScore: true,
      },
    });
    const embiidPlayedSet = new Set(
      (
        await p.playerGameLog.findMany({
          where: { playerId: embiid.id, minutes: { gt: 5 } },
          select: { gameId: true },
        })
      ).map((r) => r.gameId),
    );
    let outAtHome = 0, outAtAway = 0, playedAtHome = 0, playedAtAway = 0;
    let outMarginSum = 0, playedMarginSum = 0;
    let outCount = 0, playedCount = 0;
    for (const g of teamGames) {
      const isHome = g.homeTeamId === embiid.teamId;
      const margin =
        (isHome ? g.homeScore! : g.awayScore!) - (isHome ? g.awayScore! : g.homeScore!);
      if (embiidPlayedSet.has(g.id)) {
        playedCount++;
        playedMarginSum += margin;
        if (isHome) playedAtHome++;
        else playedAtAway++;
      } else {
        outCount++;
        outMarginSum += margin;
        if (isHome) outAtHome++;
        else outAtAway++;
      }
    }
    console.log(`  Embiid played: ${playedCount} games  (${playedAtHome}H / ${playedAtAway}A)`);
    console.log(`    avg margin (PHI perspective): ${(playedMarginSum / Math.max(1, playedCount)).toFixed(2)}`);
    console.log(`  Embiid out:    ${outCount} games  (${outAtHome}H / ${outAtAway}A)`);
    console.log(`    avg margin (PHI perspective): ${(outMarginSum / Math.max(1, outCount)).toFixed(2)}`);
    const playedHomePct = playedAtHome / Math.max(1, playedCount);
    const outHomePct = outAtHome / Math.max(1, outCount);
    console.log(`  → Home-skew(played): ${(playedHomePct * 100).toFixed(0)}%  vs  Home-skew(out): ${(outHomePct * 100).toFixed(0)}%`);
    console.log(`  → If significant difference, "Embiid out" coefficient absorbs venue effect`);
  }

  await p.$disconnect();
})();
