import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient();
  try {
    const res = await p.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('stats_projections','expert_picks','matchup_analyses') ORDER BY table_name;`,
    );
    console.log("Tables:", res);
  } finally {
    await p.$disconnect();
  }
})();
