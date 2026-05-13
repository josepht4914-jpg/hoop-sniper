// One-shot diagnostic: verifies prod DB schema + tonight's slate state.
// Throwaway helper — not registered as a route or cron. Safe to delete
// after the May 2026 LAL@OKC ingest investigation closes out.
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient();
  try {
    const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
      `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`,
    );
    console.log("Total tables:", tables.length);
    const interesting = [
      "social_posts",
      "reddit_drafts",
      "daily_best_bet_snapshots",
      "daily_slideshows",
      "slideshow_slides",
      "games",
    ];
    for (const t of interesting) {
      const exists = tables.find((row) => row.tablename === t);
      console.log(`  ${exists ? "✓" : "✗"} ${t}`);
    }

    const games = await prisma.$queryRawUnsafe<
      Array<{
        id: string;
        date: Date;
        home: string;
        away: string;
        home_score: number | null;
        away_score: number | null;
      }>
    >(
      `SELECT g.id, g.date, h.abbreviation AS home, a.abbreviation AS away, g.home_score, g.away_score
       FROM games g
       JOIN teams h ON h.id = g.home_team_id
       JOIN teams a ON a.id = g.away_team_id
       WHERE g.date >= NOW() - INTERVAL '48 hours'
         AND g.date <= NOW() + INTERVAL '48 hours'
       ORDER BY g.date ASC`,
    );
    console.log(`\nGames in ±48h window: ${games.length}`);
    for (const g of games) {
      const dt = new Date(g.date).toISOString();
      const score = `${g.away_score ?? "-"}-${g.home_score ?? "-"}`;
      const final = g.home_score != null && g.away_score != null ? "FINAL" : "PENDING";
      console.log(`  ${g.away}@${g.home}  ${dt}  ${score}  ${final}  id=${g.id}`);
    }
  } finally {
    await prisma.$disconnect();
  }
})();
