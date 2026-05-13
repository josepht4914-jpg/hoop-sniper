// Load .env into process.env before anything else reads it. Prisma loads its
// own copy for DATABASE_URL, but the Node runtime needs this for every other
// var (ANTHROPIC_API_KEY, interval overrides, etc.). Must be the first import.
//
// override: true so .env wins over inherited env vars. Some parent shells
// (Claude Code, certain CI runners) inject empty placeholder values for keys
// like ANTHROPIC_API_KEY=""; without override, dotenv preserves the empty
// string and Claude calls silently fall through to template fallbacks.
import dotenv from "dotenv";
dotenv.config({ override: true });

import prisma from "./db";
import { buildServer } from "./server";
import { startScheduler } from "./services/scheduler";

const PORT = parseInt(process.env.PORT ?? "3001", 10);
const HOST = process.env.HOST ?? "0.0.0.0";

// Validate that production-critical env vars are populated. Runs only
// when NODE_ENV === "production" so local dev with placeholder values
// keeps working. Each missing var is fatal because either:
//   (a) it would silently fall back to an insecure default
//       (`JWT_SECRET` → "dev-secret", `FRONTEND_URL` → localhost), or
//   (b) it would only error on the first request that needed it,
//       leading to a half-broken site post-deploy.
// Better to fail fast at boot — App Service surfaces the error in
// log stream and we know immediately what to fix.
function validateProductionEnv(): void {
  if (process.env.NODE_ENV !== "production") return;
  const required: Record<string, string> = {
    DATABASE_URL: "Postgres connection string (required for Prisma)",
    JWT_SECRET: "Random 32-byte hex; admin token signing key",
    FRONTEND_URL: "https://hoopsniper-frontend.vercel.app — Stripe redirects + CORS",
    CLERK_SECRET_KEY: "Clerk JWT verification (sk_live_... or sk_test_...)",
    STRIPE_SECRET_KEY: "Stripe API auth (sk_live_... or sk_test_...)",
    STRIPE_PRICE_ID: "Monthly subscription price (price_...)",
    STRIPE_WEBHOOK_SECRET: "whsec_... — webhook signature verification",
  };
  const missing: string[] = [];
  for (const [name, description] of Object.entries(required)) {
    const v = process.env[name];
    if (!v || v.trim().length === 0) missing.push(`${name}: ${description}`);
  }
  // JWT_SECRET = "dev-secret" is just as bad as missing — silent fallback
  // path lets attackers forge admin tokens. Reject the literal default.
  if (process.env.JWT_SECRET === "dev-secret") {
    missing.push("JWT_SECRET: must not be the literal 'dev-secret' fallback");
  }
  if (missing.length > 0) {
    console.error("\n[FATAL] Missing production env vars:\n");
    for (const m of missing) console.error("  - " + m);
    console.error("\nSet these via `az webapp config appsettings set` and restart.\n");
    process.exit(1);
  }
}

async function main() {
  validateProductionEnv();
  const server = buildServer();

  try {
    await server.listen({ port: PORT, host: HOST });
    console.log(`Server running at http://${HOST}:${PORT}`);

    if (process.env.SCHEDULER_ENABLED !== "false") {
      const scheduler = startScheduler(prisma, {
        info: (...args) => server.log.info(args),
        error: (...args) => server.log.error(args),
      });
      const shutdown = () => {
        scheduler.cancel();
        server.close().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    }
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}

main();
