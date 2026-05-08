// Diagnose why expert scrapers (covers, oddsshark, etc.) stopped
// returning picks. Invoke fetchExpertConsensus directly on tonight's
// game and watch which sources fail/succeed.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { fetchExpertConsensus, getRecentSourceHealth, getSourceHealthSummary } from "../services/consensus/expertConsensus";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Find tonight's first game
  const game = await p.game.findFirst({
    where: {
      date: { gte: new Date(), lte: new Date(Date.now() + 36 * 3600 * 1000) },
      homeScore: null,
    },
    orderBy: { date: "asc" },
    select: {
      id: true,
      date: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  if (!game) {
    console.log("No upcoming games found");
    process.exit(0);
  }
  console.log(
    `Testing consensus scrape for ${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation} ${game.date.toISOString().slice(0, 16)}\n`,
  );

  console.log(`ANTHROPIC_API_KEY: ${process.env.ANTHROPIC_API_KEY ? "set (" + process.env.ANTHROPIC_API_KEY.length + " chars)" : "NOT SET"}`);
  console.log(`PROPEDGE_CLAUDE_BACKEND: ${process.env.PROPEDGE_CLAUDE_BACKEND ?? "(default)"}\n`);

  const t0 = Date.now();
  console.log("Calling fetchExpertConsensus…");
  const result = await fetchExpertConsensus(p, game.id);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nDone in ${elapsed}s\n`);
  console.log(`scanned: ${result.scanned}`);
  console.log(`picksExtracted: ${result.picksExtracted}`);
  console.log(`picksMatched: ${result.picksMatched}`);
  console.log(`picksWritten: ${result.picksWritten}`);
  console.log(`errors: ${result.errors.length}`);
  if (result.errors.length > 0) {
    for (const e of result.errors.slice(0, 10)) console.log(`  ERR: ${e}`);
  }
  console.log(`\nPer-source:`);
  for (const [src, info] of Object.entries(result.perSource)) {
    console.log(`  ${src.padEnd(30)} ${JSON.stringify(info)}`);
  }

  console.log(`\n--- Recent source health entries (last 30) ---`);
  const health = getRecentSourceHealth(30);
  for (const h of health) {
    const ago = ((Date.now() - h.ts) / 1000).toFixed(0);
    console.log(`  [${ago}s ago] ${h.source}: ${JSON.stringify(h)}`);
  }

  await p.$disconnect();
})();
