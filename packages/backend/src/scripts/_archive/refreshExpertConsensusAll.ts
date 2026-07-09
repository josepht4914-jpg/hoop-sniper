// Force-refresh expert consensus for ALL upcoming games. The
// scheduler should normally do this on a cron tick but it's been
// stale 48h+. Runs all sources serially.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { fetchExpertConsensus } from "../services/consensus/expertConsensus";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const games = await p.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 12 * 3600 * 1000),
        lte: new Date(Date.now() + 36 * 3600 * 1000),
      },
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
  console.log(`Found ${games.length} upcoming games\n`);

  let totalPicks = 0;
  for (const g of games) {
    console.log(`${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation} (${g.date.toISOString().slice(0, 16)}):`);
    const t0 = Date.now();
    try {
      const r = await fetchExpertConsensus(p, g.id);
      console.log(
        `  ✓ ${((Date.now() - t0) / 1000).toFixed(0)}s — ${r.picksWritten} picks written from ${Object.keys(r.perSource).length} sources`,
      );
      for (const [src, info] of Object.entries(r.perSource)) {
        const i = info as { picksWritten: number };
        if (i.picksWritten > 0) {
          console.log(`    ${src}: ${i.picksWritten}`);
        }
      }
      totalPicks += r.picksWritten;
    } catch (err) {
      console.log(`  ✗ ${(err as Error).message}`);
    }
  }
  console.log(`\nTotal picks written: ${totalPicks}`);
  await p.$disconnect();
})();
