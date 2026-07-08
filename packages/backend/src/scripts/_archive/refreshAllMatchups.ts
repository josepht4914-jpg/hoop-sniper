// One-shot: hit /api/games/<id>/matchup?refresh=true for every
// upcoming game, regenerating the cached matchup_analysis row with
// current expert picks and code logic. Use after changing factor
// math, fixing aggregation bugs, or running fresh consensus scrape.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const BACKEND = process.env.BACKEND_URL ?? "http://localhost:3001";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const upcoming = await prisma.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 6 * 3600 * 1000),
        lte: new Date(Date.now() + 30 * 3600 * 1000),
      },
      homeScore: null,
    },
    select: { id: true, externalId: true, date: true },
    orderBy: { date: "asc" },
  });
  console.log(`Refreshing ${upcoming.length} upcoming matchup analyses...`);
  let ok = 0;
  let fail = 0;
  for (const g of upcoming) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${BACKEND}/api/games/${g.id}/matchup?refresh=true`);
      if (!res.ok) {
        console.log(
          `  ${g.id}: HTTP ${res.status} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
        );
        fail++;
        continue;
      }
      ok++;
      console.log(
        `  ${g.id}: ok (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
      );
    } catch (e) {
      console.log(`  ${g.id}: ${(e as Error).message}`);
      fail++;
    }
  }
  console.log(`\nDone. ${ok} ok, ${fail} failed.`);
  await prisma.$disconnect();
})();
