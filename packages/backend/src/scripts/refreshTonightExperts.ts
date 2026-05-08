// Force-fetch expert consensus for every game on tonight's CT slate.
// Used after the resolver bug fix to populate any games that haven't
// yet been picked up by the scheduled scrape.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { fetchExpertConsensus } from "../services/consensus/expertConsensus";

function ctDayWindow(at: Date): { start: Date; end: Date } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
  const ctOffsetMinutes = (() => {
    const s = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      timeZoneName: "shortOffset",
    }).format(at);
    const m = s.match(/GMT([+-]\d{1,2})(?::(\d{2}))?/);
    if (!m) return -300;
    const hours = parseInt(m[1], 10);
    const mins = m[2] ? parseInt(m[2], 10) : 0;
    return hours * 60 + (hours < 0 ? -mins : mins);
  })();
  const startUtc = new Date(`${parts}T00:00:00Z`).getTime() - ctOffsetMinutes * 60_000;
  return { start: new Date(startUtc), end: new Date(startUtc + 86_400_000) };
}

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const { start, end } = ctDayWindow(new Date());
  console.log(`Tonight's CT window: ${start.toISOString()} → ${end.toISOString()}`);
  const games = await p.game.findMany({
    where: { date: { gte: start, lt: end }, homeScore: null },
    include: { homeTeam: true, awayTeam: true },
    orderBy: { date: "asc" },
  });
  console.log(`Found ${games.length} unfinished games tonight CT`);
  for (const g of games) {
    const before = await p.expertPick.count({ where: { gameId: g.id, NOT: { playerId: null } } });
    console.log(`\n→ ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation} (${g.id}): ${before} resolved expert picks before refresh`);
    try {
      const result = await fetchExpertConsensus(p, g.id);
      console.log(`   scanned=${result.scanned} extracted=${result.picksExtracted} matched=${result.picksMatched} written=${result.picksWritten}`);
      if (result.errors.length > 0) {
        for (const e of result.errors.slice(0, 5)) console.log(`   warn: ${e}`);
      }
    } catch (e) {
      console.log(`   ERROR: ${(e as Error).message}`);
    }
    const after = await p.expertPick.count({ where: { gameId: g.id, NOT: { playerId: null } } });
    console.log(`   resolved after: ${after}`);
  }
  await p.$disconnect();
})();
