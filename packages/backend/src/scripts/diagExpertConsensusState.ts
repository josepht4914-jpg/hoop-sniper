// Why are there ZERO ExpertPick rows for tonight's games?
// Three possible failure modes:
//   A) Scraper never ran (cron broken / EXPERT_CONSENSUS_ENABLED=false)
//   B) Scraper ran but found no articles about tonight's games
//   C) Scraper found articles, extraction (Claude/Gemini) failed
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  console.log("=== ExpertPick table state ===");
  const total = await p.expertPick.count();
  console.log(`  total rows in table: ${total}`);
  const recent = await p.expertPick.findFirst({
    orderBy: { fetchedAt: "desc" },
    select: { fetchedAt: true, source: true, gameId: true, stat: true, side: true },
  });
  if (recent) {
    const ageMin = Math.round((Date.now() - recent.fetchedAt.getTime()) / 60_000);
    console.log(`  most recent row: ${recent.fetchedAt.toISOString()} (${ageMin} min ago)`);
    console.log(`    source=${recent.source}  stat=${recent.stat}  side=${recent.side}`);
  } else {
    console.log("  (empty)");
  }

  console.log("\n=== ExpertPick rows per source (last 7 days) ===");
  const last7 = new Date(Date.now() - 7 * 86_400_000);
  const bySource = await p.expertPick.groupBy({
    by: ["source"],
    where: { fetchedAt: { gte: last7 } },
    _count: true,
    orderBy: { _count: { source: "desc" } },
  });
  for (const r of bySource) {
    console.log(`  ${r.source.padEnd(20)}  ${r._count} picks`);
  }
  if (bySource.length === 0) console.log("  (no picks scraped in last 7 days)");

  console.log("\n=== Picks by game-date (last 7 days of games) ===");
  // Get the actual GAME date for each pick (when the pick is FOR), not
  // the fetchedAt. Picks for games >7 days old are out of scope.
  const games7d = await p.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 3 * 86_400_000),
        lt: new Date(Date.now() + 1 * 86_400_000),
      },
    },
    select: {
      id: true,
      date: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: { date: "desc" },
  });
  for (const g of games7d) {
    const c = await p.expertPick.count({ where: { gameId: g.id, side: { not: null } } });
    console.log(
      `  ${g.date.toISOString().slice(0, 16)}  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}: ${c} expert picks`,
    );
  }

  console.log("\n=== ExpertPickRefresh log (when did scraper last run for which game?) ===");
  // ExpertPickRefresh / ExpertScrapeLog — whatever audit table the
  // expert pipeline writes to. If none exists, we'll skip.
  try {
    // Some schemas have an audit log; try the obvious names.
    const refreshes = await (p as unknown as { expertPickRefresh?: { findMany: (a: unknown) => Promise<unknown[]> } }).expertPickRefresh?.findMany({
      where: { fetchedAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
      orderBy: { fetchedAt: "desc" },
      take: 10,
    }) ?? null;
    if (refreshes && refreshes.length > 0) {
      console.log(`  ${refreshes.length} refresh records in last 24h`);
    } else {
      console.log("  (no audit table found, or no recent refreshes)");
    }
  } catch {
    console.log("  (no audit table for expert refreshes)");
  }

  console.log("\n=== Recent ExpertPick fetchedAt distribution ===");
  const last24 = await p.expertPick.findMany({
    where: { fetchedAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
    select: { fetchedAt: true, source: true, gameId: true },
    orderBy: { fetchedAt: "desc" },
    take: 20,
  });
  console.log(`  ${last24.length} picks created in last 24h:`);
  for (const r of last24.slice(0, 10)) {
    console.log(`    ${r.fetchedAt.toISOString().slice(11, 19)}  ${r.source}  game=${r.gameId?.slice(-12) ?? "—"}`);
  }

  await p.$disconnect();
})();
