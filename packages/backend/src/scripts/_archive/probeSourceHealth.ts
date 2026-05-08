// Probe each scraper source to see which are silently failing.
//
// The current expertConsensus pipeline silently drops fetch failures
// (Cloudflare 403, timeouts, DNS errors) — nothing tells the operator
// when a source has stopped yielding. This script hits each source
// and reports HTTP status, content size, player-name hits, and any
// thrown errors so we can see exactly which sources are healthy.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

// Same UA the real scraper uses.
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const TARGETS = [
  // Active sources from expertConsensus.ts SOURCES list
  { label: "covers.com (picks/nba)", url: "https://www.covers.com/picks/nba" },
  { label: "covers.com (matchups)", url: "https://www.covers.com/sports/nba/matchups" },
  { label: "oddsshark.com (computer-picks)", url: "https://www.oddsshark.com/nba/computer-picks" },
  { label: "cbssports.com (news)", url: "https://www.cbssports.com/nba/news/" },
  { label: "cbssports.com (root)", url: "https://www.cbssports.com/nba/" },
  { label: "vegasinsider.com (picks)", url: "https://www.vegasinsider.com/nba/picks/" },
  { label: "fantasypros.com (projections)", url: "https://www.fantasypros.com/nba/projections/overall.php" },
  { label: "sportsgambler.com (betting-tips)", url: "https://www.sportsgambler.com/betting-tips/" },
  // Reddit (different mechanism — uses JSON API)
  { label: "reddit r/sportsbook", url: "https://www.reddit.com/r/sportsbook/.json?limit=10" },
];

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Pull a few star NBA player names so we can grep for them in
  // returned HTML to see if the page even mentions any current
  // players (a healthy NBA-picks page should).
  const players = await p.player.findMany({
    where: { teamId: { not: null } },
    select: { firstName: true, lastName: true },
    take: 20,
    orderBy: { impactValue: "desc" },
  });
  const lastNames = players
    .filter((pl) => pl.lastName.length >= 4)
    .map((pl) => pl.lastName.toLowerCase());

  console.log(`Probing ${TARGETS.length} sources with ${lastNames.length} star player-name probes\n`);
  console.log("STATUS  TIME(ms)  SIZE(KB)  HITS  SOURCE");
  console.log("──────  ────────  ────────  ────  ──────");

  for (const t of TARGETS) {
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 15_000);
      const res = await fetch(t.url, {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml",
        },
        signal: ctrl.signal,
      });
      clearTimeout(timeout);
      const elapsed = Date.now() - t0;
      const status = res.status;
      const text = res.ok ? await res.text() : "";
      const sizeKB = (text.length / 1024).toFixed(1);
      const lower = text.toLowerCase();
      let hits = 0;
      for (const ln of lastNames) {
        if (lower.includes(ln)) hits++;
      }
      const flag = !res.ok
        ? "❌"
        : hits === 0
          ? "⚠️ "
          : hits < 3
            ? "🟡"
            : "✅";
      console.log(
        `${flag} ${status.toString().padEnd(5)} ${elapsed.toString().padStart(7)}ms  ${sizeKB.padStart(7)}  ${hits.toString().padStart(4)}  ${t.label}`,
      );
    } catch (e) {
      const elapsed = Date.now() - t0;
      console.log(
        `❌ ERR   ${elapsed.toString().padStart(7)}ms  ─       ─    ${t.label}: ${(e as Error).message.slice(0, 60)}`,
      );
    }
  }
  console.log("\nLegend: ✅ healthy (≥3 player hits) · 🟡 marginal (1-2 hits) · ⚠️  reachable but no current players · ❌ failed");
  await p.$disconnect();
})();
