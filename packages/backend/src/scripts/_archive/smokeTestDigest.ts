// End-to-end smoke test for the daily digest. Runs the full pipeline in
// DRY-RUN mode: selects picks, renders cards, generates tweet copy,
// composes the email — but does NOT send via Resend. Logs the result so
// we can verify everything wires up before flipping the live send flag.
//
// Usage: npx tsx src/scripts/smokeTestDigest.ts

import dotenv from "dotenv";
dotenv.config({ override: true });
import prisma from "../db";
import { fireDailyDigest } from "../services/social/dailyDigest";

async function main() {
  console.time("digest");
  const result = await fireDailyDigest(prisma, {
    recipient: "smoketest@example.com", // not used in dry-run
    count: 3,
    dryRun: true,
    logger: { info: (...a) => console.log("INFO", ...a), error: (...a) => console.error("ERR", ...a) },
  });
  console.timeEnd("digest");
  console.log("\nResult:", JSON.stringify(result, null, 2));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error("Crashed:", err);
  process.exit(1);
});
