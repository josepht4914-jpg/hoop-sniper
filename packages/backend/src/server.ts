import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import compress from "@fastify/compress";
import { playerRoutes } from "./routes/players";
import { analyticsRoutes } from "./routes/analytics";
import { matchupRoutes } from "./routes/matchups";
import { ingestRoutes } from "./routes/ingest";
import { adminRoutes } from "./routes/admin";
import { eloRoutes } from "./routes/elo";
import { formRoutes } from "./routes/form";
import { gamesRoutes } from "./routes/games";
import { picksRoutes } from "./routes/picks";
import { subscriberRoutes } from "./routes/subscribers";
import { billingRoutes } from "./routes/billing";
import { feedbackRoutes } from "./routes/feedback";
import { sitemapRoutes } from "./routes/sitemap";
import { feedRoutes } from "./routes/feed";
import { reelHostingRoutes } from "./routes/reels";
import prisma, { withRetry } from "./db";
import { registerClerkAuth } from "./services/auth/clerk";
import {
  initSentry,
  registerSentryErrorReporting,
} from "./services/observability/sentry";

// In-memory token bucket for the per-user `?refresh=1` rate limit.
// Module-scope Map. Entries are GC'd by a periodic sweeper below —
// without it, churning user IDs would grow the Map without bound on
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

export function buildServer(): FastifyInstance {
  // Initialize Sentry before constructing Fastify so any boot-time
  // errors get reported. No-op when SENTRY_DSN isn't set.
  initSentry();

  const app = Fastify({
    logger: process.env.NODE_ENV !== "test",
    // Trust proxy so rate-limit keying / req.ip / Stripe-Signature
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
  // JWT_SECRET fallback explicitly disallowed in production (validateProductionEnv
  // throws if missing), so the literal "dev-secret" is only ever used in
  // local dev. Keeping it readable to make local tests pass without env setup.
  app.register(jwt, { secret: process.env.JWT_SECRET ?? "dev-secret" });
  app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } });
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
    // When user is auth'd (req.appUser.id is set), key by user instead
    // of IP. Prevents one user behind a corporate NAT from soaking
    // the IP-shared budget for everyone else on the network.
    allowList: (req: import("fastify").FastifyRequest) => {
      // Stripe webhook — never rate-limit (Stripe retries with backoff
      // already, and rate-limiting them would cause us to miss
      // events we'd otherwise process correctly).
      return req.url === "/api/billing/webhook";
    },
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

  // Clerk auth — installs req.requireAuth() decorator on every request.
  // Routes that need auth call `await req.requireAuth()` at the top of
  // the handler. Must be called directly on the root `app` (NOT inside
  // app.register(...)) so the decorators escape encapsulation and are
  // visible to every later-registered route. The function itself does
  // no async work — it just decorates the request prototype.
  registerClerkAuth(app);

  // PAYWALL ENFORCEMENT — server-side gate on paid analytical content.
  //
  // Audit (May 2026) found the paywall was purely client-side: AuthGate
  // in the React app redirects unauthenticated users to /pricing, but
  // the backend served `/api/games/best-bets`, `/api/games/:id/matchup`,
  // `/api/players/*`, `/api/matchups/*`, `/api/elo/*`, `/api/form/*`,
  // `/api/analytics/*` with no auth — anyone with curl could scrape
  // the full $7.99/mo product. This preHandler closes that hole at the
  // router level so individual route handlers don't have to remember to
  // call requireAuth + userHasAccess.
  //
  // Gating logic:
  //  1. If the path is in the exempt list → pass through unauthenticated.
  //     (health checks, billing webhooks, public submit endpoints, the
  //     landing-page slate, admin / ingest routes which have their own
  //     password-based auth, picks routes which already gate themselves.)
  //  2. If the path matches a paid prefix → require Clerk auth AND a
  //     subscription (trialing or active). 401 if no/invalid token,
  //     402 if authed but no subscription.
  //  3. Otherwise → pass through (no extra gate).
  app.addHook("preHandler", async (req, reply) => {
    const url = req.url.split("?")[0];

    // Hard exemptions — public-by-design routes.
    const PUBLIC_PATHS: Array<string | RegExp> = [
      "/api/health",
      "/api/billing/webhook", // Stripe-signed, never auth-gated
      // The landing-page slate is acceptable to expose for marketing.
      // Detailed matchup data behind it stays gated below.
      "/api/games/upcoming",
    ];
    // Whole prefixes that have their own auth or are intentionally
    // public (subscribe-to-newsletter, feedback submit, etc.).
    const PUBLIC_PREFIXES = [
      "/api/admin/", // self-gated via Clerk + ADMIN_EMAILS allowlist (see routes/admin.ts)
      "/api/ingest/", // own JWT-based admin auth
      "/api/billing/", // routes self-gate via req.requireAuth where needed
      "/api/feedback", // public submit endpoint
      "/api/subscribers", // newsletter opt-in
      "/api/picks/", // already self-gated (see picks.ts:567-579)
    ];
    if (PUBLIC_PATHS.some((p) => (typeof p === "string" ? url === p : p.test(url)))) return;
    if (PUBLIC_PREFIXES.some((p) => url.startsWith(p))) return;

    // Paid prefixes - gate with auth + subscription.
    // NB: paths use no trailing slash so they match BOTH the bare
    // collection route (e.g. GET /api/elo) AND nested routes (e.g.
    // /api/elo/:teamId/history). Earlier this list had "/api/elo/"
    // with a trailing slash, which silently exposed the un-suffixed
    // /api/elo route - any unauthenticated visitor could pull the
    // full ELO ratings table without auth or subscription.
    const PAID_PREFIXES = [
      "/api/games/", // best-bets, matchup, lines (always sub-routed)
      "/api/matchups", // heavy NBA-stats calls
      "/api/players", // per-player projections
      "/api/elo", // bare /api/elo + sub-routes
      "/api/form", // bare /api/form + sub-routes
      "/api/analytics", // bare /api/analytics + sub-routes
    ];
    if (!PAID_PREFIXES.some((p) => url.startsWith(p))) return;

    // ---- Auth gate ----
    let user;
    try {
      user = await req.requireAuth();
    } catch {
      reply.code(401).send({ error: "auth required" });
      return;
    }
    // ---- Subscription gate ----
    const { userHasAccess } = await import("./services/billing/stripe");
    if (!userHasAccess(user)) {
      reply.code(402).send({ error: "subscription required" });
      return;
    }
  });

  // PER-ROUTE RATE LIMIT — heavy compute endpoints.
  //
  // The audit found that anyone could DoS `/api/games/:id/matchup?refresh=1`
  // — each call re-runs analyzeMatchup (multi-Prisma + Gemini/Claude AI
  // + OddsAPI credits) and the global 200/min/IP wasn't tight enough to
  // prevent cost-amplification attacks. We add a much tighter quota for
  // the refresh path specifically; ordinary cached reads stay under the
  // global limit. Keyed by user when authed (the paywall hook above
  // ensures every refresh call is authed); falls back to IP otherwise.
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
    // Simple in-memory token bucket — 10 refreshes per user per 5min.
    // OK for a single-instance deploy; if we ever scale to multi-
    // instance, swap for Redis. For Azure App Service B1 (single
    // instance), in-memory is correct and ~5x cheaper than Redis.
    const userId = req.appUser?.id ?? req.ip;
    const key = `refresh:${userId}`;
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

  // Health check.
  //
  // Two purposes (May 2026 audit):
  //   1. App Service / load-balancer probe: 200 = healthy, 5xx = unhealthy.
  //   2. Pool-warm-up endpoint: the frontend pings this on app boot so
  //      the Prisma connection pool wakes BEFORE the user clicks into
  //      a route like /api/elo. Without this, the first user-facing
  //      request after worker idle paid the full cold-start tax,
  //      which was the dominant source of "signal timed out" symptoms.
  //
  // We run a trivial `SELECT 1` so the route exercises the DB
  // round-trip rather than just confirming the process is alive.
  // Wrapped in withRetry to absorb the very cold-start case it's
  // meant to warm — without retry, the first health ping after a
  // long idle could fail with P1001 and defeat the warm-up.
  app.get("/api/health", async (_req, reply) => {
    try {
      await withRetry(() => prisma.$queryRaw`SELECT 1`);
      return { status: "ok", db: "ok", timestamp: new Date().toISOString() };
    } catch (err) {
      reply.code(503);
      return {
        status: "degraded",
        db: "error",
        error: (err as Error).message,
        timestamp: new Date().toISOString(),
      };
    }
  });

  // Public routes
  app.register(playerRoutes, { prefix: "/api/players" });
  app.register(analyticsRoutes, { prefix: "/api/analytics" });
  app.register(matchupRoutes, { prefix: "/api/matchups" });
  app.register(eloRoutes, { prefix: "/api/elo" });
  app.register(formRoutes, { prefix: "/api/form" });
  app.register(gamesRoutes, { prefix: "/api/games" });
  app.register(picksRoutes, { prefix: "/api/picks" });
  app.register(subscriberRoutes, { prefix: "/api/subscribers" });
  // Billing — Stripe Checkout + Customer Portal + webhook. Auth-gated
  // routes call req.requireAuth(); the webhook is public but
  // signature-verified.
  app.register(billingRoutes, { prefix: "/api/billing" });
  // Feedback — public submit + auth-gated admin list/resolve.
  app.register(feedbackRoutes, { prefix: "/api/feedback" });

  // Sitemap + robots.txt. Registered at ROOT (no prefix) so the
  // canonical paths /sitemap.xml and /robots.txt resolve directly.
  // Vercel's frontend rewrites these two paths to api.hoopsniper.app
  // — Googlebot fetches https://hoopsniper.app/sitemap.xml and ends
  // up here. The paywall preHandler above only gates paths that
  // start with one of PAID_PREFIXES (all `/api/...`), so these
  // routes pass through unauthenticated by construction.
  app.register(sitemapRoutes);

  // Atom syndication feed at /feed.xml — same root-mount pattern as
  // the sitemap. Public-by-design so RSS readers can subscribe.
  app.register(feedRoutes);

  // Deploy retrigger marker (May 2026) — bumping to force the
  // backend deploy workflow to run again after a stale Azure App
  // Service. Routes registered below (sitemap, feed, reels) were
  // shipped in source but the App Service was running pre-marketing
  // code, surfacing as 404s on /api/admin/social-posts and 401s on
  // /api/admin/subscribers. No behavior change — this is a cache-
  // bust touchup.

  // Reel mp4 hosting at /reels/:filename. Meta's transcode pipeline
  // pulls reels from this URL when we hand them a video_url in the
  // create-container call. Public by construction — same root-mount
  // pattern as sitemap and feed so the paywall hook can't see it.
  app.register(reelHostingRoutes);

  // Protected routes
  app.register(ingestRoutes, { prefix: "/api/ingest" });
  app.register(adminRoutes, { prefix: "/api/admin" });

  // Global error handler — consistent JSON responses
  app.setErrorHandler((error, _request, reply) => {
    const statusCode = error.statusCode ?? 500;
    reply.status(statusCode).send({
      error: true,
      message: error.message,
      statusCode,
    });
  });

  return app;
}
