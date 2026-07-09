// One-shot trigger: runs the expert-consensus scraper for every
// upcoming game in the next 24h. Useful after changing the scraper
// (e.g. the article-drilldown crawl) without waiting on the 20-min
// scheduler tick.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { fetchExpertConsensus } from "../services/consensus/expertConsensus";

// Optional first arg: max games to process. Default = 2 (just enough
// to verify the new article-drilldown crawler is producing exact URLs
// without taking 30 minutes).
const MAX_GAMES = process.argv[2] ? parseInt(process.argv[2], 10) : 2;

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const upcoming = (
    await prisma.game.findMany({
      where: {
        date: {
          gte: new Date(),
          lte: new Date(Date.now() + 24 * 3600 * 1000),
        },
        homeScore: null,
      },
      select: { id: true },
      orderBy: { date: "asc" },
    })
  ).slice(0, MAX_GAMES);
  console.log(
    `Refreshing consensus for ${upcoming.length} upcoming games (cap=${MAX_GAMES})...`,
  );
  for (const g of upcoming) {
    const t0 = Date.now();
    const r = await fetchExpertConsensus(prisma, g.id);
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `  ${g.id}: scanned=${r.scanned} extracted=${r.picksExtracted} written=${r.picksWritten} (${dt}s)${
        r.errors.length > 0 ? ` errs=${r.errors.slice(0, 2).join("; ")}` : ""
      }`,
    );
  }
  // Sample some new rows to verify URLs
  const sample = await prisma.expertPick.findMany({
    where: {
      source: { in: ["covers.com", "vegasinsider.com", "cbssports.com", "sportsgambler.com"] },
      fetchedAt: { gte: new Date(Date.now() - 5 * 60 * 1000) },
    },
    select: { source: true, sourceUrl: true },
    take: 12,
  });
  console.log("\nSample of fresh rows:");
  for (const r of sample) console.log("  ", r.source, "|", r.sourceUrl);
  await prisma.$disconnect();
})();
