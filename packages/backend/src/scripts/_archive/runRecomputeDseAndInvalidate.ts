// Run recomputeDefenderEffects against prod (populates new
// gamesObserved column for all 3,256 pairs), then invalidate stale
// MatchupAnalysis blobs for upcoming games so the next page request
// regenerates with the correctly-weighted defender effects.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { recomputeDefenderEffects } from "../services/analytics/defenderEffects";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("[1/3] Running recomputeDefenderEffects against prod...");
  const r = await recomputeDefenderEffects(p);
  console.log(`  Pairs considered: ${r.pairsConsidered}`);
  console.log(`  Pairs written:    ${r.pairsWritten}`);
  console.log(`  Pairs skipped:    ${r.pairsSkipped}`);
  console.log(`  Errors:           ${r.errors.length}`);

  console.log("\n[2/3] Sanity-check that gamesObserved is now populated...");
  const sample = await p.defenderShooterEffect.findMany({
    where: { samples: { gte: 25 } },
    take: 5,
    orderBy: { samples: "desc" },
    select: {
      partialPossessions: true,
      gamesObserved: true,
      defender: { select: { lastName: true } },
      shooter: { select: { lastName: true } },
    },
  });
  for (const s of sample) {
    const perGame = s.gamesObserved > 0 ? s.partialPossessions / s.gamesObserved : 0;
    console.log(
      `  ${s.defender.lastName.padEnd(15)} on ${s.shooter.lastName.padEnd(15)}  ` +
      `partialPoss=${s.partialPossessions.toFixed(1)}  games=${s.gamesObserved}  ` +
      `→ ${perGame.toFixed(1)} poss/game`,
    );
  }

  console.log("\n[3/3] Invalidating stale MatchupAnalysis blobs for upcoming games...");
  // Any game in the next 36h whose MA was generated BEFORE this fix
  // is using stale weighting. Delete them so the next request triggers
  // a regen with the new scaling.
  const cutoff = new Date(); // anything older than NOW is stale
  const upcoming = await p.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 6 * 3600 * 1000),
        lt: new Date(Date.now() + 36 * 3600 * 1000),
      },
      homeScore: null,
    },
    select: { id: true, externalId: true },
  });
  const stale = await p.matchupAnalysis.deleteMany({
    where: {
      gameId: { in: upcoming.map((g) => g.id) },
      generatedAt: { lt: cutoff },
    },
  });
  console.log(`  Cleared ${stale.count} MA rows across ${upcoming.length} upcoming games`);

  await p.$disconnect();
})();
