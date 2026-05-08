// Manually mark a user as having a trialing subscription. Use ONLY
// when the Stripe→DB sync is broken locally (no `stripe listen`
// running, network blocked, etc.) and you need to verify the rest of
// the app works. NOT for production.
//
// Usage:
//   npx tsx src/scripts/manualActivateMe.ts <your-email>
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const email = process.argv[2]?.toLowerCase();
  if (!email) {
    console.log("Usage: npx tsx src/scripts/manualActivateMe.ts <your-email>");
    process.exit(1);
  }
  const p = new PrismaClient({ log: ["error"] });
  const user = await p.user.findUnique({ where: { email } });
  if (!user) {
    console.log(`No user with email ${email}. Existing users:`);
    const all = await p.user.findMany({
      select: { email: true, clerkUserId: true, subscriptionStatus: true },
    });
    for (const u of all) {
      console.log(`  ${u.email}  ${u.clerkUserId}  status=${u.subscriptionStatus ?? "(none)"}`);
    }
    process.exit(1);
  }
  const now = new Date();
  const threeDaysFromNow = new Date(now.getTime() + 3 * 86400000);
  await p.user.update({
    where: { id: user.id },
    data: {
      subscriptionStatus: "trialing",
      trialEndsAt: threeDaysFromNow,
      currentPeriodEnd: threeDaysFromNow,
    },
  });
  console.log(`✓ ${email} now has trialing access through ${threeDaysFromNow.toISOString()}`);
  await p.$disconnect();
})();
