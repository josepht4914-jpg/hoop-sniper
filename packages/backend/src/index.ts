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
import { restoreRoster } from "./services/ingest/activeRoster";

import { join } from "node:path";
import { homedir } from "node:os";
import { clearGameCaches } from "./routes/games";
import { ModelReview } from "./services/analytics/modelReview";
import { AccuracyLedger } from "./services/analytics/accuracy";
import { SeasonRatings } from "./services/analytics/seasonElo";
import { SlateService } from "./services/slates/slateService";
import { readModelBatch } from "./services/slates/slateInputs";
import prisma from "./db";
import { buildServer } from "./server";
import { startScheduler } from "./services/scheduler";
import { DatabaseAvailability } from "./services/observability/databaseAvailability";

const PORT = parseInt(process.env.PORT ?? "3001", 10);
const HOST = process.env.HOST ?? "0.0.0.0";

// Validate that production-critical env vars are populated. Runs only
// when NODE_ENV === "production" so local dev with placeholder values
// keeps working. Each missing var is fatal because it would only
// error on the first request that needed it, leading to a half-broken
// site post-deploy. Better to fail fast at boot — App Service surfaces
// the error in log stream and we know immediately what to fix.
function validateProductionEnv(): void {
  if (process.env.NODE_ENV !== "production") return;
  const required: Record<string, string> = {
    DATABASE_URL: "Postgres connection string (required for Prisma)",
    FRONTEND_URL: "https://hoopsniper.vercel.app — CORS allowlist",
  };
  const missing: string[] = [];
  for (const [name, description] of Object.entries(required)) {
    const v = process.env[name];
    if (!v || v.trim().length === 0) missing.push(`${name}: ${description}`);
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
  const database = new DatabaseAvailability(prisma);
  // App Service persists /home/data across restarts and zip deployments.
  // An unwritable mount degrades to the in-memory snapshot without blocking boot.
  const dataDir = process.env.SLATE_DATA_DIR ||
    (process.env.WEBSITE_SITE_NAME ? "/home/data/hoop-sniper" : join(homedir(), ".hoop-sniper"));
  const rosterFile = join(dataDir, "active-roster-v1.json");
  const slates = new SlateService({
    file: join(dataDir, "slate-v1.json"),
    warn: message => console.warn("[slate]", message),
  });
  const ratings = new SeasonRatings({
    file: join(dataDir, "season-elo-v1.json"),
    warn: message => console.warn("[ratings]", message),
  });
  const accuracy = new AccuracyLedger({
    file: join(dataDir, "accuracy-v1.json"),
    warn: message => console.warn("[accuracy]", message),
  });
  const reviews = new ModelReview({
    folder: join(dataDir, "model-reviews-v1"), warn: message => console.warn("[reviews]", message),
  });
  const server = buildServer(database, slates, ratings, accuracy, reviews);
  await Promise.all([restoreRoster(rosterFile), slates.restore(), ratings.restore(), accuracy.restore(), reviews.restore()]);

  try {
    await server.listen({ port: PORT, host: HOST });
    console.log(`Server running at http://${HOST}:${PORT}`);

    // Independent public feed stays available when an operator pauses
    // ingestion or Neon is offline. The minute timer normally does no I/O.
    const updating = process.env.PUBLIC_SLATE_ENABLED !== "false";
    const refreshPublicData = () => {
      void Promise.all([slates.tick(), ratings.tick().then(() => accuracy.observe(ratings))])
        .then(() => reviews.tick(accuracy.read(), slates.read()?.games ?? [], ratings))
        .catch(() => server.log.warn("Could not update public forecast history"));
    };
    if (updating) refreshPublicData();
    const timer = updating ? setInterval(refreshPublicData, 60_000) : undefined;
    const scheduler = process.env.SCHEDULER_ENABLED === "false" ? undefined :
      startScheduler(prisma, {
        info: (...args) => server.log.info(args),
        error: (...args) => server.log.error(args),
      }, database, {
        dataDir, rosterFile,
        clearGameCaches,
        review: reviews.matchup.bind(reviews),
        afterRefresh: async () => {
          if (!updating) return;
          const games = await readModelBatch(prisma, new Date());
          server.log.info({ slateGames: games.length, compactModelBytes: Buffer.byteLength(JSON.stringify(games)) });
          await slates.acceptModels(games);
        },
      });
    const shutdown = () => {
      if (timer) clearInterval(timer);
      scheduler?.cancel();
      server.close().then(() => reviews.close()).then(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}

main();
