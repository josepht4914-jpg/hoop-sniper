// Standalone verification of the BettingPros prop-bets parser. Hits
// the same URL the production fetcher does, runs the same JSON
// extraction logic, and reports what picks would be persisted for
// each upcoming game on tonight's slate.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const MARKET_TO_STAT: Record<string, string> = {
  "156": "points",
  "338": "pra",
};

interface PropRecord {
  market_id: number;
  event_id: number;
  participant?: { player?: { first_name?: string; last_name?: string; team?: string } };
  over?: { line?: number | null };
  under?: { line?: number | null };
  projection?: {
    recommended_side?: "over" | "under" | null;
    value?: number | null;
    diff?: number | null;
  };
}

(async () => {
  const url = "https://www.bettingpros.com/nba/picks/prop-bets/";
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml" },
  });
  if (!res.ok) {
    console.log(`HTTP ${res.status} from BettingPros`);
    process.exit(1);
  }
  const html = await res.text();
  console.log(`Fetched ${(html.length / 1024).toFixed(0)}KB`);

  // Extract prop records via the same brace-walking technique the
  // production fetcher uses.
  const startPattern = /"market_id":\d+,"event_id":\d+,"participant":/g;
  const records: PropRecord[] = [];
  let match: RegExpExecArray | null;
  while ((match = startPattern.exec(html)) !== null) {
    const recordStart = match.index;
    let openBrace = recordStart;
    while (openBrace > recordStart - 50 && html[openBrace] !== "{") openBrace--;
    if (html[openBrace] !== "{") continue;
    let depth = 0,
      inString = false,
      escapeNext = false,
      recordEnd = -1;
    for (let i = openBrace; i < html.length && i < openBrace + 8000; i++) {
      const ch = html[i];
      if (escapeNext) { escapeNext = false; continue; }
      if (ch === "\\") { escapeNext = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (depth === 0) { recordEnd = i + 1; break; } }
    }
    if (recordEnd < 0) continue;
    try {
      records.push(JSON.parse(html.slice(openBrace, recordEnd)) as PropRecord);
    } catch {
      // skip
    }
  }
  console.log(`Parsed ${records.length} prop records\n`);

  // Get upcoming games to filter by team.
  const p = new PrismaClient({ log: ["error"] });
  const upcoming = await p.game.findMany({
    where: { homeScore: null, date: { gte: new Date(Date.now() - 6 * 60 * 60 * 1000) } },
    include: { homeTeam: true, awayTeam: true },
    orderBy: { date: "asc" },
    take: 4,
  });

  for (const g of upcoming) {
    const homeAbbr = g.homeTeam.abbreviation;
    const awayAbbr = g.awayTeam.abbreviation;
    const matched = records.filter((r) => {
      const team = r.participant?.player?.team;
      const stat = MARKET_TO_STAT[String(r.market_id)];
      if (!stat) return false;
      if (!team) return false;
      if (team !== homeAbbr && team !== awayAbbr) return false;
      const side = r.projection?.recommended_side;
      return side === "over" || side === "under";
    });
    console.log(`${awayAbbr}@${homeAbbr}: ${matched.length} picks`);
    for (const r of matched.slice(0, 5)) {
      const stat = MARKET_TO_STAT[String(r.market_id)];
      const fullName = `${r.participant?.player?.first_name ?? ""} ${r.participant?.player?.last_name ?? ""}`.trim();
      const side = r.projection?.recommended_side;
      const line = side === "over" ? r.over?.line : r.under?.line;
      const projVal = r.projection?.value;
      const diff = r.projection?.diff;
      console.log(
        `  ${fullName.padEnd(22)} ${stat.padEnd(6)} ${side} ${line} (proj ${projVal}, diff ${diff !== null && diff !== undefined && diff >= 0 ? "+" : ""}${diff})`,
      );
    }
  }
  await p.$disconnect();
})();
