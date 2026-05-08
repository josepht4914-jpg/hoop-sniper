// One-off recovery script. The roster prune step
// (deleteNonRosterPlayers) cascade-deleted shots for players who got
// re-inserted with new IDs by a later roster ingest — most visibly
// Jose Alvarado, who showed up with zero shots even though he plays
// regularly. Each PBP shot row carries an externalId of the form
// `nba_shot_<gameId>_<actionNumber>`, and ingestGamePlayByPlay
// dedupes on that externalId. So re-running PBP for games that
// already have shots will recreate any rows that are now missing
// while leaving existing rows untouched.
//
// Run: npx tsx src/scripts/repbpAffectedGames.ts [maxGames=400]

import prisma from "../db";
import { backfillMissingPlayByPlay } from "../services/ingest/nbaPlayByPlay";

async function main(): Promise<void> {
  const maxGames = parseInt(process.argv[2] ?? "400", 10) || 400;
  console.log(`Re-ingesting PBP for up to ${maxGames} games (skipIfHasShots=false).`);
  const before = await prisma.shot.count();
  const result = await backfillMissingPlayByPlay(prisma, {
    skipIfHasShots: false,
    maxGames,
    logger: {
      info: (...a) => console.log(...a),
      warn: (...a) => console.warn(...a),
    },
  });
  const after = await prisma.shot.count();
  console.log(JSON.stringify(result, null, 2));
  console.log(`Shot rows: ${before} → ${after} (+${after - before})`);
}

main()
  .catch((e) => {
    console.error("recovery failed:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
