import type { AccuracyLedger } from "./services/analytics/accuracy";
import type { SeasonRatings } from "./services/analytics/seasonElo";
import type { SlateService } from "./services/slates/slateService";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import compress from "@fastify/compress";
import { playerRoutes } from "./routes/players";
import { analyticsRoutes } from "./routes/analytics";
import { matchupRoutes } from "./routes/matchups";
import { adminRoutes } from "./routes/admin";
import { eloRoutes } from "./routes/elo";
import { formRoutes } from "./routes/form";
import { gamesRoutes } from "./routes/games";
import { picksRoutes } from "./routes/picks";
import { subscriberRoutes } from "./routes/subscribers";
import { feedbackRoutes } from "./routes/feedback";
import { sitemapRoutes } from "./routes/sitemap";
import { feedRoutes } from "./routes/feed";
import prisma, { isDatabaseUnreachable, isTransientPrismaError } from "./db";
import { DatabaseAvailability, isDatabaseQuotaError } from "./services/observability/databaseAvailability";
import {
  initSentry,
  registerSentryErrorReporting,
} from "./services/observability/sentry";

// In-memory token bucket for the per-IP `?refresh=1` rate limit.
// Module-scope Map. Entries are GC'd by a periodic sweeper below —
// without it, churning IPs would grow the Map without bound on
// long-running instances. The sweeper runs every 60s, drops anything
// older than the 5-min window. `unref()` so it doesn't block process
// exit during tests / shutdown.
const REFRESH_BUCKET = new Map<string, { count: number; windowStart: number }>();
const REFRESH_BUCKET_SWEEPER = setInterval(() => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [k, v] of REFRESH_BUCKET) {
    if (v.windowStart < cutoff) REFRESH_BUCKET.delete(k);
  }
}, 60_000);
REFRESH_BUCKET_SWEEPER.unref();

// CI stamps dist/revision.txt next to the compiled server. Ignore missing
// local stamps and reject arbitrary contents instead of exposing them.
function deploymentRevision(): string | null {
  try {
    const revision = readFileSync(join(__dirname, "revision.txt"), "utf8").trim();
    return /^[0-9a-f]{40}$/.test(revision) ? revision : null;
  } catch { return null; }
}

const publicDatabaseRead = /^(?:\/(?:feed|sitemap)\.xml$|\/api\/(?:games|players|analytics|matchups|elo|form|picks)(?:\/|$))/;

const publicDatabaseWrite = /^\/api\/(?:feedback|subscribers(?:\/identify)?|analytics\/estimate|players\/:id\/game-shots\/fetch)\/?$/;

export function buildServer(
  database = new DatabaseAvailability(prisma),
  slates?: Pick<SlateService, "read">,
  ratings?: Pick<SeasonRatings, "read">,
  accuracy?: Pick<AccuracyLedger, "read" | "recordSpreads">,
  reviews?: Pick<import("./services/analytics/modelReview").ModelReview, "read" | "best" | "matchup">,
): FastifyInstance {
  // Initialize Sentry before constructing Fastify so any boot-time
  // errors get reported. No-op when SENTRY_DSN isn't set.
  initSentry();

  const app = Fastify({
    logger: process.env.NODE_ENV !== "test",
    // Trust proxy so rate-limit keying / req.ip
    // forwarding all see the real client IP when running behind
    // Cloudflare → Azure App Service. Set to a specific number of
    // proxy hops in prod (1 for direct CF→app, 2 for CF→ALB→app)
    // rather than `true` to avoid spoofed X-Forwarded-For headers.
    trustProxy: process.env.NODE_ENV === "production" ? 1 : true,
  });

  // Plugins
  // CORS — in prod, restrict to FRONTEND_URL plus Vercel preview-deploy
  // subdomains. In dev, allow any origin so local Vite + curl + ngrok
  // tunnel all work. The bearer-token auth model means CSRF isn't a
  // concern (the token must be added by JS, not auto-attached like
  // cookies), so the main job of CORS here is to prevent random web
  // pages from making auth'd calls on behalf of users in the wrong
  // origin context.
  //
  // CRITICAL: validateProductionEnv() in index.ts already guarantees
  // FRONTEND_URL is set when NODE_ENV=production, so we never fall
  // through to `origin: true` (universal CORS) in prod. The previous
  // version had a bug where `origin: true` would activate if
  // FRONTEND_URL was missing — accepting any origin with credentials
  // is a credential-stuffing entry point.
  const allowedOrigin = process.env.FRONTEND_URL;
  // Rebrand-transition allowlist (May 2026): accept BOTH the legacy
  // propedge-* origins AND the new hoopsniper-* origins. The deployed
  // Vercel project's bare hostname is `hoopsniper.vercel.app`; preview
  // deploys are `hoopsniper-<hash>.vercel.app`. The legacy
  // propedge-frontend.* entries cover any still-warm preview links
  // from the pre-rename period. Once the migration completes, the
  // LEGACY_* entries below can be dropped in a follow-up commit.
  const LEGACY_FRONTEND_URLS = new Set([
    "https://propedge.app",
    "https://www.propedge.app",
  ]);
  const LEGACY_VERCEL_HOSTS = new Set([
    "propedge-frontend.vercel.app",
    "propedge.vercel.app",
  ]);
  const LEGACY_VERCEL_PREFIXES = ["propedge-frontend-", "propedge-"];
  const NEW_VERCEL_HOST = "hoopsniper.vercel.app";
  const NEW_VERCEL_PREFIX = "hoopsniper-";

  app.register(cors, {
    origin:
      process.env.NODE_ENV === "production" && allowedOrigin
        ? (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
            // No origin = same-origin or non-browser caller. Allow.
            if (!origin) return cb(null, true);
            // Exact match for the configured frontend URL.
            if (origin === allowedOrigin) return cb(null, true);
            // Legacy propedge.app apex — kept during rebrand transition
            // so the still-live propedge.app frontend can talk to the
            // backend after FRONTEND_URL gets flipped to hoopsniper.app.
            if (LEGACY_FRONTEND_URLS.has(origin)) return cb(null, true);
            // Vercel preview deployments. Accept both project prefixes
            // during the rebrand transition.
            try {
              const url = new URL(origin);
              if (url.hostname === NEW_VERCEL_HOST) return cb(null, true);
              if (LEGACY_VERCEL_HOSTS.has(url.hostname)) return cb(null, true);
              if (url.hostname.endsWith(".vercel.app")) {
                if (url.hostname.startsWith(NEW_VERCEL_PREFIX)) return cb(null, true);
                for (const prefix of LEGACY_VERCEL_PREFIXES) {
                  if (url.hostname.startsWith(prefix)) return cb(null, true);
                }
              }
            } catch { /* fall through */ }
            return cb(new Error("CORS: origin not allowed"), false);
          }
        : true,
    credentials: true,
  });
  // Gzip/deflate compression. Threshold 1KB so we don't waste cycles
  // on tiny payloads (most error envelopes are sub-1KB anyway). Global
  // hook applies to all routes; if SSE/streaming routes are added in
  // the future they should set `reply.header('content-type', 'text/event-stream')`
  // and pass `{ compress: false }` per-route to opt out.
  app.register(compress, {
    global: true,
    threshold: 1024,
    encodings: ["gzip", "deflate"],
  });

  // Global rate limit. 200 requests per minute per IP is generous for
  // a normal user browsing the app (single-page React makes ~5-15
  // requests per page load) but cuts off scraper bots and credential-
  // stuffing attempts. Tighter per-route limits below for endpoints
  // that are expensive (AI generation) or sensitive (billing). The
  // webhook route is exempted via skipOnError + override below.
  app.register(rateLimit, {
    global: true,
    max: 200,
    timeWindow: "1 minute",
    // Per-IP keying. When behind Cloudflare/Azure App Service, the
    // real client IP is in CF-Connecting-IP / X-Forwarded-For. Fastify
    // honors trustProxy = true (set below in `buildServer`) and uses
    // the leftmost IP — that's what we want for rate-limit keying.
    keyGenerator: (req: import("fastify").FastifyRequest) => req.ip,
    // 429 response body. Plain JSON, no HTML.
    errorResponseBuilder: (
      _req: import("fastify").FastifyRequest,
      ctx: { after: string },
    ) => ({
      error: "rate_limited",
      message: `Too many requests. Try again in ${ctx.after}.`,
      statusCode: 429,
    }),
  });

  // The site is free and account-less: every read endpoint is public.
  // The only protected surface is /api/admin/*, self-gated via the
  // x-admin-token header (see services/auth/adminToken.ts). Abuse
  // control on expensive endpoints is handled by the global per-IP
  // rate limit above plus the tighter per-route bucket below.

  // PER-ROUTE RATE LIMIT — heavy compute endpoints.
  //
  // The audit found that anyone could DoS `/api/games/:id/matchup?refresh=1`
  // — each call re-runs analyzeMatchup (multi-Prisma + Gemini/Claude AI
  // + OddsAPI credits) and the global 200/min/IP wasn't tight enough to
  // prevent cost-amplification attacks. We add a much tighter quota for
  // the refresh path specifically; ordinary cached reads stay under the
  // global limit. Public refresh requests are keyed by IP.
  app.addHook("preHandler", async (req, reply) => {
    // Path filter first — only `/api/games/.../matchup` qualifies.
    // Strict prefix + suffix check so unrelated routes don't trip
    // through. The previous `req.url.includes("/matchup")` was loose
    // enough to also match e.g. `/api/games/foo?q=/matchup` query
    // values; now we split the URL and check the path proper.
    const [pathOnly, queryString = ""] = req.url.split("?");
    if (!pathOnly.startsWith("/api/games/")) return;
    if (!pathOnly.endsWith("/matchup")) return;
    // Query filter — parse properly so `?refresh=1` matches but
    // `?somefield=refresh=10` and `?other=refresh=1abc` don't. The
    // earlier `req.url.includes("refresh=1")` triggered on either.
    const qp = new URLSearchParams(queryString);
    const refreshFlag = qp.get("refresh");
    if (refreshFlag !== "1" && refreshFlag !== "true") return;
    // Simple in-memory token bucket — 10 refreshes per IP per 5min.
    // OK for a single-instance deploy; if we ever scale to multi-
    // instance, swap for Redis. For Azure App Service B1 (single
    // instance), in-memory is correct and ~5x cheaper than Redis.
    const key = `refresh:${req.ip}`;
    const now = Date.now();
    const entry = REFRESH_BUCKET.get(key);
    if (!entry || now - entry.windowStart > 5 * 60 * 1000) {
      REFRESH_BUCKET.set(key, { count: 1, windowStart: now });
      return;
    }
    if (entry.count >= 10) {
      reply.code(429).send({
        error: "rate_limited",
        message:
          "Too many refresh requests. Wait a few minutes — slate prewarm should have updated automatically.",
      });
      return;
    }
    entry.count++;
  });

  // Sentry error reporting — wires onError hook to capture unhandled
  // exceptions with request + user context. No-op when SENTRY_DSN
  // is not set.
  registerSentryErrorReporting(app);

  // A running worker can serve this release marker during a database outage.
  // Readiness stays separate and always requires a successful database probe.
  const revision = deploymentRevision();
  app.get("/api/live", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    return { status: "ok", revision };
  });

  // This route has no connection to Prisma or the health probe. Warm,
  // degraded and restored workers all serve the same immutable forecasts.
  app.get("/api/slate", async (_req, reply) => {
    const payload = slates?.read();
    if (!payload) {
      return reply.code(503).header("Cache-Control", "no-store").header("Retry-After", "15")
        .send({ error: "Preparing the next slate" });
    }
    reply.header("Cache-Control", payload.stale ? "no-store" : "public, max-age=15, s-maxage=60, stale-while-revalidate=60");
    return payload;
  });

  app.get("/api/reviews", async (req, reply) => {
    const { game } = req.query as { game?: string };
    if (game !== undefined && (typeof game !== "string" || !/^[1-9]\d{0,11}$/.test(game))) {
      return reply.code(400).send({error: "Invalid game"});
    }
    const data = reviews?.read(game);
    if (!data) return reply.code(game ? 404 : 503).header("Cache-Control", "no-store").send({error: "Review unavailable"});
    return reply.header("Cache-Control", "public, max-age=30, s-maxage=60").send(data);
  });

  app.get("/api/accuracy", async (_req, reply) => {
    const payload = accuracy?.read();
    if (!payload) return reply.code(503).header("Cache-Control", "no-store").header("Retry-After", "30")
      .send({ error: "Waiting for pregame forecasts" });
    return reply.header("Cache-Control", "public, max-age=30, s-maxage=60").send(payload);
  });

  app.get("/api/ratings", async (req, reply) => {
    const {team} = req.query as {team?: string};
    if (team !== undefined && (typeof team !== "string" || !/^(?:[1-9]|[12]\d|30)$/.test(team)))
      return reply.code(400).send({ error:"Invalid team" });
    const payload = ratings?.read(team);
    if (!payload) return reply.code(503).header("Cache-Control","no-store").header("Retry-After","30")
      .send({error:"Season ratings are being updated"});
    return reply.header("Cache-Control", payload.stale ? "no-store" : "public, max-age=60, s-maxage=300").send(payload);
  });

  const retryAfter = () => String(Math.max(30, Math.ceil((database.retryAfterMs ?? 0) / 1000)));
  app.get("/api/health", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (await database.healthy()) {
      return { status: "ok", db: "ok", timestamp: new Date().toISOString() };
    }
    reply.code(503).header("Retry-After", retryAfter());
    return {
      status: "degraded",
      db: "error",
      error: "Database unavailable",
      timestamp: new Date().toISOString(),
    };
  });

  // Keep liveness, explicit health probes and the operator authentication
  // checks independent. Do not serve cached predictions as fresh on outage.
  app.addHook("preHandler", async (req, reply) => {
    const path = req.routeOptions.url ?? "";
    const read = (req.method === "GET" || req.method === "HEAD") && publicDatabaseRead.test(path);
    if (!read && !(req.method === "POST" && publicDatabaseWrite.test(path))) return;
    // Player search is served from the roster checkpoint, including
    // during database cooldown. Individual profiles still need SQL.
    if (/^\/api\/players\/?$/.test(req.routeOptions.url ?? "")) return;
    if (await database.allowRead()) return;
    return reply.code(503).header("Cache-Control", "no-store").header("Retry-After", retryAfter()).send({
      error: true,
      message: "Data temporarily unavailable. Please try again shortly.",
      statusCode: 503,
    });
  });

  // Public routes
  app.register(playerRoutes, { prefix: "/api/players" });
  app.register(analyticsRoutes, { prefix: "/api/analytics" });
  app.register(matchupRoutes, { prefix: "/api/matchups" });
  app.register(eloRoutes, { prefix: "/api/elo" });
  app.register(formRoutes, { prefix: "/api/form" });
  app.register(gamesRoutes, { prefix: "/api/games", accuracy, reviews });
  app.register(picksRoutes, { prefix: "/api/picks" });
  app.register(subscriberRoutes, { prefix: "/api/subscribers" });
  // Feedback — public submit + admin-token-gated list/resolve.
  app.register(feedbackRoutes, { prefix: "/api/feedback" });

  // Sitemap + robots.txt. Registered at ROOT (no prefix) so the
  // canonical paths /sitemap.xml and /robots.txt resolve directly.
  // Vercel's frontend rewrites these two paths to api.hoopsniper.app
  // — Googlebot fetches https://hoopsniper.app/sitemap.xml and ends
  // up here. These routes are public.
  app.register(sitemapRoutes);

  // Atom syndication feed at /feed.xml — same root-mount pattern as
  // the sitemap. Public-by-design so RSS readers can subscribe.
  app.register(feedRoutes);

  // Admin console routes — self-gated via x-admin-token (see
  // services/auth/adminToken.ts). 503 when ADMIN_TOKEN isn't set.
  app.register(adminRoutes, { prefix: "/api/admin" });

  // Global error handler — consistent JSON responses
  app.setErrorHandler((error, request, reply) => {
    const quota = isDatabaseQuotaError(error);
    if (isDatabaseUnreachable(error) || quota) {
      database.unavailable(error);
    }
    const unavailable = quota || isTransientPrismaError(error);
    const statusCode = unavailable ? 503 : error.statusCode ?? 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, "Request failed");
      reply.header("Cache-Control", "no-store");
    }
    if (unavailable) reply.header("Retry-After", retryAfter());
    reply.status(statusCode).send({
      error: true,
      message: unavailable ? "Data temporarily unavailable. Please try again shortly."
        : statusCode >= 500 ? "Request failed. Please try again." : error.message,
      statusCode,
    });
  });

  return app;
}
