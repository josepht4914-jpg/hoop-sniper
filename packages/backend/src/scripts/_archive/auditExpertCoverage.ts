// Audit expert pick coverage — find why best bets aren't showing
// expert confirmations even when public articles like Covers
// have published their picks.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const last24 = await p.expertPick.findMany({
    where: { fetchedAt: { gte: since } },
    select: {
      source: true,
      stat: true,
      side: true,
      gameId: true,
      playerId: true,
      fetchedAt: true,
    },
  });
  console.log(`Expert picks in last 24h: ${last24.length}\n`);

  // Bucket by source
  const bySource = new Map<string, number>();
  for (const ep of last24) {
    bySource.set(ep.source, (bySource.get(ep.source) ?? 0) + 1);
  }
  console.log("By source:");
  for (const [s, n] of [...bySource.entries()].sort(([, a], [, b]) => b - a)) {
    console.log(`  ${s.padEnd(30)} ${n}`);
  }

  // Coverage on tonight's slate
  const upcoming = await p.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 12 * 3600 * 1000),
        lte: new Date(Date.now() + 36 * 3600 * 1000),
      },
      homeScore: null,
    },
    select: {
      id: true,
      date: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  console.log(`\nUpcoming games (next ~36h): ${upcoming.length}`);
  for (const g of upcoming) {
    const picks = last24.filter((ep) => ep.gameId === g.id);
    const sources = new Set(picks.map((ep) => ep.source));
    console.log(
      `  ${g.date.toISOString().slice(0, 16)} ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation}: ${picks.length} picks from ${sources.size} sources [${[...sources].join(", ")}]`,
    );
  }

  // Last successful covers.com fetch
  const recentCovers = await p.expertPick.findFirst({
    where: { source: "covers.com" },
    orderBy: { fetchedAt: "desc" },
    select: { fetchedAt: true, sourceUrl: true },
  });
  console.log("\nMost recent covers.com pick:");
  console.log(`  ${recentCovers?.fetchedAt.toISOString() ?? "NEVER"} ${recentCovers?.sourceUrl ?? ""}`);

  // Most recent of each major source
  const majorSources = ["covers.com", "vegasinsider.com", "sportsgambler.com", "bettingpros.com", "reddit-r/sportsbook", "pickswise.com", "actionnetwork.com"];
  console.log("\nMost recent pick per major source:");
  for (const s of majorSources) {
    const r = await p.expertPick.findFirst({
      where: { source: s },
      orderBy: { fetchedAt: "desc" },
      select: { fetchedAt: true },
    });
    if (r) {
      const ageHours = (Date.now() - r.fetchedAt.getTime()) / 3600000;
      const flag = ageHours > 24 ? "⚠ STALE" : ageHours > 12 ? "⚠ aging" : "✓";
      console.log(`  ${s.padEnd(30)} ${r.fetchedAt.toISOString().slice(0, 16)} (${ageHours.toFixed(1)}h ago) ${flag}`);
    } else {
      console.log(`  ${s.padEnd(30)} NEVER`);
    }
  }

  await p.$disconnect();
})();
