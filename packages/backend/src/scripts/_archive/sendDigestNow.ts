// Manually fire a daily digest email RIGHT NOW (real send, not dry-run).
// Reads recipient from DAILY_DIGEST_RECIPIENT in .env unless overridden
// with the first CLI arg.
//
// Usage:
//   npx tsx src/scripts/sendDigestNow.ts
//   npx tsx src/scripts/sendDigestNow.ts other@email.com

// Use override: true so values in .env beat any empty env vars the parent
// shell may have injected (e.g. ANTHROPIC_API_KEY="" set by some toolchains
// silently disables Claude prose generation).
import dotenv from "dotenv";
dotenv.config({ override: true });
import prisma from "../db";
import { fireDailyDigest } from "../services/social/dailyDigest";

async function main() {
  const recipient = process.argv[2] ?? process.env.DAILY_DIGEST_RECIPIENT;
  if (!recipient) {
    console.error("No recipient — pass as first arg or set DAILY_DIGEST_RECIPIENT in .env");
    process.exit(1);
  }
  console.log(`Sending to: ${recipient}`);
  console.time("digest");
  const result = await fireDailyDigest(prisma, {
    recipient,
    count: 3,
    dryRun: false,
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
