// Season-wide empirical audit of defender impact, using PlayerGameLog
// (every regular-season + playoff game's actuals) instead of the
// thin reconciled-prediction data.
//
// Approach: for every game in PlayerGameLog, group by (shooter, opp_team).
// Each shooter has played each opponent multiple times this season
// (regular-season home + away + playoff series = 4-7 games typically).
// Compare the shooter's per-36-min scoring ACROSS those games against
// their season baseline (per-36 across all OTHER opponents).
//
// This gives us empirical "team defense impact" at a per-shooter level —
// without needing predictions to be reconciled. Each (shooter, opp_team)
// pair becomes one data point.
//
// We then look at the distribution of these team-defense impacts across
// all shooters facing all teams, with sample-size gating (≥3 games vs
// the team) so we have meaningful samples.
//
// What this DOESN'T do: isolate INDIVIDUAL defenders within the team.
// That requires LineupSnapshot-level analysis. This is the team-level
// floor; the individual lineup analysis is the next layer above it.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  console.log("Pulling all PlayerGameLog rows for the 2025-26 season...");
  // Pull last 240 days to capture full regular season + playoffs.
  const since = new Date(Date.now() - 240 * 86_400_000);
  const logs = await p.playerGameLog.findMany({
    where: {
      game: { date: { gte: since } },
      minutes: { gt: 5 }, // drop garbage-time / inactive
    },
    select: {
      points: true,
      minutes: true,
      playerId: true,
      gameId: true,
      game: {
        select: {
          homeTeamId: true,
          awayTeamId: true,
          date: true,
        },
      },
      player: {
        select: { teamId: true, lastName: true, firstName: true },
      },
    },
  });
  console.log(`  ${logs.length} player-game rows`);

  // For each row, the OPPONENT team is whichever side isn't the player's team.
  // Build: per (playerId, opponentTeamId) → array of per-36 point rates.
  type PerOpp = { points: number; minutes: number; gameDate: Date };
  type PlayerData = {
    name: string;
    perTeam: Map<string, PerOpp[]>;
  };
  const playerMap = new Map<string, PlayerData>();
  for (const l of logs) {
    if (!l.player.teamId) continue;
    const oppId =
      l.game.homeTeamId === l.player.teamId
        ? l.game.awayTeamId
        : l.game.homeTeamId;
    const pd = playerMap.get(l.playerId) ?? {
      name: `${l.player.firstName} ${l.player.lastName}`,
      perTeam: new Map(),
    };
    const arr = pd.perTeam.get(oppId) ?? [];
    arr.push({ points: l.points, minutes: l.minutes, gameDate: l.game.date });
    pd.perTeam.set(oppId, arr);
    playerMap.set(l.playerId, pd);
  }

  // Compute per-player season baseline per-36 (across all opponents)
  // and the per-opponent per-36, then the "team defense effect" =
  // baseline - vsTeam (positive = the team suppressed; negative = team got beat).
  type Datum = {
    playerName: string;
    opponentTeamId: string;
    games: number;
    minutes: number;
    points: number;
    perGameVsTeam: number;
    per36VsTeam: number;
    per36Baseline: number;
    per36Effect: number;
    perGameEffect: number;
  };
  const data: Datum[] = [];
  let totalPlayers = 0;
  let totalPairs = 0;
  for (const [, pd] of playerMap) {
    // Aggregate baseline across all opponents
    let totalMin = 0;
    let totalPts = 0;
    for (const arr of pd.perTeam.values()) {
      for (const r of arr) {
        totalMin += r.minutes;
        totalPts += r.points;
      }
    }
    if (totalMin < 200) continue; // need ≥200 min total to have a meaningful baseline
    totalPlayers++;
    const baselinePer36 = (totalPts / totalMin) * 36;
    for (const [oppId, arr] of pd.perTeam) {
      if (arr.length < 3) continue; // need ≥3 games vs the team for sample
      let oppMin = 0;
      let oppPts = 0;
      for (const r of arr) {
        oppMin += r.minutes;
        oppPts += r.points;
      }
      if (oppMin < 60) continue; // ≥60 minutes total
      const per36VsTeam = (oppPts / oppMin) * 36;
      // For perGame, exclude THIS team's games from the "all" pool
      // so the baseline isn't contaminated by the comparison group.
      const restMin = totalMin - oppMin;
      const restPts = totalPts - oppPts;
      const per36Rest = restMin > 0 ? (restPts / restMin) * 36 : baselinePer36;
      const per36Effect = per36Rest - per36VsTeam;
      const perGameVsTeam = oppPts / arr.length;
      const perGameRest = (totalMin - oppMin) > 0
        ? ((totalPts - oppPts) / (logs.filter((l) => l.playerId === l.playerId && l.player.teamId).length - arr.length)) * 36 / 36
        : 0; // approximation; we'll use per-36 effect mainly
      const minutesPerGame = oppMin / arr.length;
      const perGameEffect = (per36Effect / 36) * minutesPerGame;
      data.push({
        playerName: pd.name,
        opponentTeamId: oppId,
        games: arr.length,
        minutes: oppMin,
        points: oppPts,
        perGameVsTeam,
        per36VsTeam,
        per36Baseline: per36Rest,
        per36Effect,
        perGameEffect,
      });
      totalPairs++;
    }
  }

  console.log(`\nPlayers with ≥200 season minutes: ${totalPlayers}`);
  console.log(`(player, opp-team) pairs with ≥3 games vs that team: ${totalPairs}`);

  // Distribution of per-36 team-defense effects
  console.log(`\n=== Distribution of per-36 effect (positive = team suppressed shooter) ===`);
  data.sort((a, b) => a.per36Effect - b.per36Effect);
  const buckets = [
    { lo: -Infinity, hi: -5,    label: "<-5/36 (team got destroyed)" },
    { lo: -5,        hi: -2,    label: "-5 to -2/36 (got beat)" },
    { lo: -2,        hi: -0.5,  label: "-2 to -0.5/36 (mild positive for shooter)" },
    { lo: -0.5,      hi: 0.5,   label: "-0.5 to +0.5/36 (essentially neutral)" },
    { lo: 0.5,       hi: 2,     label: "+0.5 to +2/36 (mild suppression)" },
    { lo: 2,         hi: 5,     label: "+2 to +5/36 (real suppression)" },
    { lo: 5,         hi: Infinity, label: "≥+5/36 (heavy suppression)" },
  ];
  for (const b of buckets) {
    const n = data.filter((d) => d.per36Effect >= b.lo && d.per36Effect < b.hi).length;
    const pct = ((n / data.length) * 100).toFixed(1);
    const bar = "█".repeat(Math.round(n / Math.max(1, data.length / 50)));
    console.log(`  ${b.label.padEnd(40)}  ${String(n).padStart(4)} pairs (${pct.padStart(5)}%)  ${bar}`);
  }

  const sortedAbs = [...data].sort((a, b) => Math.abs(b.per36Effect) - Math.abs(a.per36Effect));
  // Median + percentiles
  const sortedSign = data.map((d) => d.per36Effect).sort((a, b) => a - b);
  const median = sortedSign[Math.floor(sortedSign.length / 2)];
  const p10 = sortedSign[Math.floor(sortedSign.length * 0.10)];
  const p25 = sortedSign[Math.floor(sortedSign.length * 0.25)];
  const p75 = sortedSign[Math.floor(sortedSign.length * 0.75)];
  const p90 = sortedSign[Math.floor(sortedSign.length * 0.90)];
  console.log(`\n=== Summary stats (signed per-36 effect, suppression=positive) ===`);
  console.log(`  p10: ${p10.toFixed(2)}/36   (most exploitive — top 10% of "shooter beats this team")`);
  console.log(`  p25: ${p25.toFixed(2)}/36`);
  console.log(`  median: ${median.toFixed(2)}/36`);
  console.log(`  p75: ${p75.toFixed(2)}/36`);
  console.log(`  p90: ${p90.toFixed(2)}/36   (heaviest 10% suppression)`);

  console.log(`\n=== Top-20 strongest "team suppressed shooter" pairs (suppression / 36) ===`);
  const teams = await p.team.findMany({ select: { id: true, abbreviation: true } });
  const teamAbbr = new Map(teams.map((t) => [t.id, t.abbreviation]));
  const filtered = data.filter((d) => d.games >= 4 && d.minutes >= 90); // tighter sample
  filtered.sort((a, b) => b.per36Effect - a.per36Effect);
  for (const d of filtered.slice(0, 20)) {
    const minutesPerGame = d.minutes / d.games;
    const perGameEffect = (d.per36Effect / 36) * minutesPerGame;
    console.log(
      `  ${d.playerName.padEnd(22)}  vs ${teamAbbr.get(d.opponentTeamId) ?? "?"}  ` +
      `n=${d.games}  ${d.per36Effect >= 0 ? "+" : ""}${d.per36Effect.toFixed(2)}/36  ` +
      `(≈${perGameEffect.toFixed(2)} PPG over ${minutesPerGame.toFixed(1)} mpg)`,
    );
  }

  console.log(`\n=== Top-20 strongest "team got destroyed" pairs (negative effect) ===`);
  filtered.sort((a, b) => a.per36Effect - b.per36Effect);
  for (const d of filtered.slice(0, 20)) {
    const minutesPerGame = d.minutes / d.games;
    const perGameEffect = (d.per36Effect / 36) * minutesPerGame;
    console.log(
      `  ${d.playerName.padEnd(22)}  vs ${teamAbbr.get(d.opponentTeamId) ?? "?"}  ` +
      `n=${d.games}  ${d.per36Effect >= 0 ? "+" : ""}${d.per36Effect.toFixed(2)}/36  ` +
      `(≈${perGameEffect.toFixed(2)} PPG over ${minutesPerGame.toFixed(1)} mpg)`,
    );
  }

  console.log(`\n=== Specific pairs of interest ===`);
  const specifics = [
    { name: "Jokić", team: "MIN" },
    { name: "Jokić", team: "OKC" },
    { name: "Gilgeous-Alexander", team: "MIN" },
    { name: "Gilgeous-Alexander", team: "DEN" },
    { name: "Brunson", team: "BOS" },
    { name: "Brunson", team: "PHI" },
    { name: "Maxey", team: "BOS" },
    { name: "Edwards", team: "DEN" },
    { name: "Embiid", team: "BOS" },
    { name: "Embiid", team: "NYK" },
    { name: "Tatum", team: "NYK" },
    { name: "Doncic", team: "OKC" },
  ];
  for (const s of specifics) {
    const teamId = teams.find((t) => t.abbreviation === s.team)?.id;
    if (!teamId) continue;
    const match = data.find((d) =>
      d.playerName.toLowerCase().includes(s.name.toLowerCase()) && d.opponentTeamId === teamId,
    );
    if (match) {
      const minutesPerGame = match.minutes / match.games;
      const perGameEffect = (match.per36Effect / 36) * minutesPerGame;
      console.log(
        `  ${s.name.padEnd(20)} vs ${s.team}: ${match.games}g  ${match.per36Effect >= 0 ? "+" : ""}${match.per36Effect.toFixed(2)}/36  ≈ ${perGameEffect >= 0 ? "+" : ""}${perGameEffect.toFixed(2)} PPG suppression`,
      );
    }
  }

  await p.$disconnect();
})();
