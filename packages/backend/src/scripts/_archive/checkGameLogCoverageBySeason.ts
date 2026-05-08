// Coverage breakdown by season — the 49.8% headline number includes
// 2024-25 games that aren't in our current backfill window. Let's
// see what coverage looks like JUST for 2025-26.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Bucket by season-year
  const games = await p.game.findMany({
    where: { homeScore: { not: null } },
    select: { id: true, date: true, season: true },
  });
  const bySeason = new Map<string, { total: number; logged: Set<string> }>();
  for (const g of games) {
    const key = g.season ?? "unknown";
    const cur = bySeason.get(key) ?? { total: 0, logged: new Set() };
    cur.total++;
    bySeason.set(key, cur);
  }
  // Mark which games have at least one PlayerGameLog row
  const distinctLogged = await p.playerGameLog.findMany({
    select: { gameId: true },
    distinct: ["gameId"],
  });
  const loggedSet = new Set(distinctLogged.map((g) => g.gameId));
  for (const g of games) {
    const key = g.season ?? "unknown";
    if (loggedSet.has(g.id)) {
      bySeason.get(key)!.logged.add(g.id);
    }
  }
  console.log("Coverage by season:");
  for (const [season, v] of [...bySeason.entries()].sort()) {
    const pct = v.total > 0 ? ((v.logged.size / v.total) * 100).toFixed(1) : "0.0";
    console.log(`  ${season.padEnd(10)}: ${v.logged.size}/${v.total} (${pct}%)`);
  }
  await p.$disconnect();
})();
