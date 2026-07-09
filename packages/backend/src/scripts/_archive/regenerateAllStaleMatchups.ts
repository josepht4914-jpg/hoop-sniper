// Immediate fix: find every upcoming game whose teams played a recent
// finished game AFTER the upcoming-game's MatchupAnalysis was generated.
// Regenerate those — eagerly, not lazily — so PlayerPropPredictions
// land in the DB without waiting for user traffic.
//
// Usage:
//   DATABASE_URL=<neon-url> npx tsx src/scripts/regenerateAllStaleMatchups.ts
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Find recent finished games (last 7 days)
  const recent = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(Date.now() - 7 * 86400000) },
    },
    select: { id: true, date: true, homeTeamId: true, awayTeamId: true, externalId: true },
  });
  console.log(`Recent finished games (7d): ${recent.length}`);

  // Build a map: teamId → most recent finished game date
  const mostRecentByTeam = new Map<string, Date>();
  for (const g of recent) {
    for (const tid of [g.homeTeamId, g.awayTeamId]) {
      const cur = mostRecentByTeam.get(tid);
      if (!cur || g.date > cur) mostRecentByTeam.set(tid, g.date);
    }
  }

  // Find upcoming games (next 7 days) whose teams played recently
  const upcoming = await p.game.findMany({
    where: {
      homeScore: null,
      date: { gt: new Date(), lt: new Date(Date.now() + 7 * 86400000) },
    },
    select: { id: true, date: true, homeTeamId: true, awayTeamId: true, externalId: true },
    orderBy: { date: "asc" },
  });
  console.log(`Upcoming games (7d): ${upcoming.length}`);

  // Find which upcoming games have stale OR missing MatchupAnalysis
  const stale: typeof upcoming = [];
  for (const ug of upcoming) {
    const homeRecent = mostRecentByTeam.get(ug.homeTeamId);
    const awayRecent = mostRecentByTeam.get(ug.awayTeamId);
    const mostRecentRelevant =
      homeRecent && awayRecent
        ? new Date(Math.max(homeRecent.getTime(), awayRecent.getTime()))
        : homeRecent ?? awayRecent ?? null;
    if (!mostRecentRelevant) continue; // neither team played recently
    const ma = await p.matchupAnalysis.findFirst({
      where: { gameId: ug.id },
      select: { generatedAt: true },
    });
    const isStale = !ma || ma.generatedAt < mostRecentRelevant;
    if (isStale) stale.push(ug);
  }
  console.log(`Stale or missing MA: ${stale.length}\n`);

  // Regenerate each. Sequential (each takes ~30s) — for 6 games that's ~3
  // minutes total. The matchup analyzer is the cheaper of the two
  // bottlenecks (NBA.com API calls are not invoked); the heavy lift is
  // already-cached recent data + Prisma reads + Monte Carlo.
  let success = 0;
  let failed = 0;
  for (const ug of stale) {
    const team = `${ug.awayTeamId} @ ${ug.homeTeamId}`;
    const t0 = Date.now();
    try {
      // analyzeMatchup reads cached MA if present; we clear above so this regens.
      await p.matchupAnalysis.deleteMany({ where: { gameId: ug.id } });
      const result = await analyzeMatchup(p, ug.id);
      const mp = (result.modelProjection ?? {}) as { impliedMargin?: number; impliedTotal?: number };
      console.log(
        `  [${ug.date.toISOString().slice(0, 10)}] ${ug.externalId}  margin=${mp.impliedMargin?.toFixed(2) ?? "?"}  total=${mp.impliedTotal?.toFixed(2) ?? "?"}  ${Date.now() - t0}ms`,
      );
      success++;
    } catch (err) {
      console.error(`  ✗ ${ug.externalId}: ${(err as Error).message}`);
      failed++;
    }
  }
  console.log(`\nDone: ${success} succeeded, ${failed} failed`);

  // Verify by counting PlayerPropPredictions per game
  console.log(`\n=== POST-REGEN PPP COUNTS ===`);
  for (const ug of stale.slice(0, 10)) {
    // Prisma `not: true` doesn't match NULL on nullable Boolean — use
    // OR-with-null to include unreconciled (dnp=null) PPP rows.
    const ppp = await p.playerPropPrediction.count({
      where: { gameId: ug.id, OR: [{ dnp: false }, { dnp: null }] },
    });
    console.log(
      `  ${ug.date.toISOString().slice(0, 10)}  ${ug.externalId}  PPP=${ppp}`,
    );
  }

  await p.$disconnect();
})();
