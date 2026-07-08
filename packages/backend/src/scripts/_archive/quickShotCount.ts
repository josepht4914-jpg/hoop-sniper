import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const total = await p.shot.count();
  const games = await p.game.count({ where: { homeScore: { not: null }, shots: { some: {} } } });
  const finishedNoShots = await p.game.count({
    where: { homeScore: { not: null }, shots: { none: {} } },
  });
  const finished = await p.game.count({ where: { homeScore: { not: null } } });
  console.log(`Shot rows: ${total}`);
  console.log(`Games with shots: ${games} / ${finished} (${((games / finished) * 100).toFixed(1)}%)`);
  console.log(`Games still missing shots: ${finishedNoShots}`);
  await p.$disconnect();
})();
