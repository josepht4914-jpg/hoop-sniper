// Audit: which recent finished games have stale downstream state?
//   - Game in DB with scores ✓
//   - PlayerGameLog ingested ✓
//   - EloHistory has the game ✓
//   - MatchupAnalysis for any UPCOMING game between same teams was
//     generated AFTER the recent finished game, not before it
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // All games with scores in last 7 days
  const recent = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 7 * 86400000) },
    },
    orderBy: { date: "asc" },
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      externalId: true,
      homeTeam: { select: { id: true, abbreviation: true } },
      awayTeam: { select: { id: true, abbreviation: true } },
    },
  });
  console.log(`Recent finished games (7d): ${recent.length}\n`);

  type Issue = {
    game: string;
    date: string;
    issues: string[];
  };
  const issues: Issue[] = [];

  for (const g of recent) {
    const labels: string[] = [];
    // 1. PlayerGameLog count
    const logCount = await p.playerGameLog.count({ where: { gameId: g.id } });
    if (logCount === 0) labels.push("NO_BOXSCORE");
    else if (logCount < 12) labels.push(`THIN_BOXSCORE(${logCount})`);
    // 2. EloHistory presence
    const eloCount = await p.eloHistory.count({ where: { gameId: g.id } });
    if (eloCount !== 2) labels.push(`ELO_MISSING(${eloCount}/2)`);
    // 3. Stale upcoming MatchupAnalysis between same teams
    const upcomingBetween = await p.game.findMany({
      where: {
        OR: [
          { homeTeamId: g.homeTeam.id, awayTeamId: g.awayTeam.id },
          { homeTeamId: g.awayTeam.id, awayTeamId: g.homeTeam.id },
        ],
        homeScore: null,
        date: { gt: g.date },
      },
      select: { id: true, externalId: true, date: true },
    });
    for (const up of upcomingBetween) {
      const ma = await p.matchupAnalysis.findFirst({
        where: { gameId: up.id },
        orderBy: { generatedAt: "desc" },
        select: { generatedAt: true },
      });
      if (ma && ma.generatedAt < g.date) {
        labels.push(
          `STALE_MA(future:${up.date.toISOString().slice(0, 10)},gen:${ma.generatedAt.toISOString().slice(0, 10)})`,
        );
      }
    }
    // 4. PlayerPropPrediction count for upcoming game between same teams
    for (const up of upcomingBetween) {
      // Prisma `not: true` on nullable Boolean misses NULL rows. Use
      // OR-with-null to count all non-DNP rows including unreconciled.
      const ppp = await p.playerPropPrediction.count({
        where: { gameId: up.id, OR: [{ dnp: false }, { dnp: null }] },
      });
      if (ppp === 0) {
        labels.push(`NO_PROPS(future:${up.date.toISOString().slice(0, 10)})`);
      }
    }
    if (labels.length) {
      issues.push({
        game: `${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}`,
        date: g.date.toISOString().slice(0, 10),
        issues: labels,
      });
    }
  }

  console.log(`=== GAMES WITH STALENESS ISSUES ===`);
  for (const i of issues) {
    console.log(`\n  ${i.date}  ${i.game}`);
    for (const l of i.issues) console.log(`    - ${l}`);
  }
  if (issues.length === 0) console.log("  (none)");

  console.log(`\n=== AGGREGATE ===`);
  const noElo = issues.filter((i) => i.issues.some((s) => s.startsWith("ELO_MISSING"))).length;
  const staleMa = issues.filter((i) => i.issues.some((s) => s.startsWith("STALE_MA"))).length;
  const noProps = issues.filter((i) => i.issues.some((s) => s.startsWith("NO_PROPS"))).length;
  const noBoxscore = issues.filter((i) => i.issues.some((s) => s === "NO_BOXSCORE")).length;
  console.log(`  ELO missing: ${noElo} games`);
  console.log(`  Stale MatchupAnalysis on future games: ${staleMa} games`);
  console.log(`  Future games with 0 PlayerPropPrediction rows: ${noProps} games`);
  console.log(`  Box score missing entirely: ${noBoxscore} games`);

  // Also: check the latest EloHistory entry overall to size the lag
  const latestElo = await p.eloHistory.findFirst({
    orderBy: { gameDate: "desc" },
    select: { gameDate: true },
  });
  const latestFinished = await p.game.findFirst({
    where: { homeScore: { not: null } },
    orderBy: { date: "desc" },
    select: { date: true },
  });
  console.log(`\n  Latest EloHistory entry:    ${latestElo?.gameDate.toISOString().slice(0, 16)}`);
  console.log(`  Latest finished game:        ${latestFinished?.date.toISOString().slice(0, 16)}`);
  if (latestElo && latestFinished) {
    const lagH = (latestFinished.date.getTime() - latestElo.gameDate.getTime()) / 3600000;
    console.log(`  ELO lag: ${lagH.toFixed(1)} hours behind latest finished game`);
  }

  await p.$disconnect();
})();
