// Force re-analyze on every game scheduled today + tomorrow so cached
// matchup projections get rebuilt with the new calibration scales
// (post-SCALE_MAX bump). Without this, stale cached analyses keep
// serving old projections until users click into each game.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient, Prisma } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Cover today + tomorrow + next 2 days so any near-term scheduled
  // games get fresh projections.
  const now = new Date();
  const cutoff = new Date(now.getTime() + 4 * 86_400_000);
  const games = await p.game.findMany({
    where: {
      date: { gte: new Date(now.getTime() - 86_400_000), lte: cutoff },
      // Exclude finished games — they don't need fresh projections
      homeScore: null,
    },
    select: { id: true, date: true, externalId: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } },
    orderBy: { date: "asc" },
  });
  console.log(`Re-analyzing ${games.length} upcoming games…\n`);
  let success = 0;
  let failed = 0;
  for (const g of games) {
    try {
      const t0 = Date.now();
      const report = await analyzeMatchup(p, g.id);
      // Persist to MatchupAnalysis table — this script previously only
      // computed but didn't save, leaving stale cached projections in
      // the DB. The matchup endpoint route does this upsert; we
      // replicate it here so re-analyses actually take effect.
      const toJson = (v: unknown): Prisma.InputJsonValue =>
        v as unknown as Prisma.InputJsonValue;
      await p.matchupAnalysis.upsert({
        where: { gameId: g.id },
        create: {
          gameId: g.id,
          homeMismatchScore: report.homeMismatchScore,
          awayMismatchScore: report.awayMismatchScore,
          homeOffenseTendencies: toJson(report.homeTendencies.offense),
          awayOffenseTendencies: toJson(report.awayTendencies.offense),
          homeDefenseTendencies: toJson(report.homeTendencies.defense),
          awayDefenseTendencies: toJson(report.awayTendencies.defense),
          injuryAdjustedNotes: report.injuryAdjustedNotes,
          summary: report.summary,
          playerProjections: toJson(report.playerProjections),
          modelProjection: toJson(report.modelProjection),
        },
        update: {
          homeMismatchScore: report.homeMismatchScore,
          awayMismatchScore: report.awayMismatchScore,
          homeOffenseTendencies: toJson(report.homeTendencies.offense),
          awayOffenseTendencies: toJson(report.awayTendencies.offense),
          homeDefenseTendencies: toJson(report.homeTendencies.defense),
          awayDefenseTendencies: toJson(report.awayTendencies.defense),
          injuryAdjustedNotes: report.injuryAdjustedNotes,
          summary: report.summary,
          playerProjections: toJson(report.playerProjections),
          modelProjection: toJson(report.modelProjection),
          generatedAt: new Date(),
        },
      });
      console.log(
        `  ✓ ${g.date.toISOString().slice(0, 10)} ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
      );
      success++;
    } catch (err) {
      console.log(
        `  ✗ ${g.date.toISOString().slice(0, 10)} ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}: ${(err as Error).message}`,
      );
      failed++;
    }
  }
  console.log(`\nDone: ${success} re-analyzed, ${failed} failed.`);
  await p.$disconnect();
})();
