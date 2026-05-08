import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const officials = await p.official.count();
  const gameOfficials = await p.gameOfficial.count();
  const games = await p.game.count({ where: { homeScore: { not: null } } });
  console.log(`Officials: ${officials}`);
  console.log(`GameOfficials: ${gameOfficials}`);
  console.log(`Games with scores: ${games}`);
  await p.$disconnect();
})();
