// SEO sitemap + robots. Public endpoints, served at root (NOT under
// /api/) so the Vercel rewrite to api.hoopsniper.app can proxy them
// at the canonical search-engine paths:
//
//   https://hoopsniper.vercel.app/sitemap.xml   → this handler
//   https://hoopsniper.vercel.app/robots.txt    → this handler
//
// Why dynamic instead of static files in /public? Player IDs and
// game IDs change every day — every roster move adds/removes a
// player URL, every night's slate adds new game URLs. A static
// sitemap goes stale within hours. Pulling from the live DB and
// caching the response ~6h gives us a perpetually-fresh map of
// every indexable URL with negligible cost.
//
// What we emit:
//   - Static pages (/, /upcoming, /best-bets, /pricing)
//   - One URL per active player (anyone with a game log in the
//     last 30 days — drops retired / G-League / coach-only IDs)
//   - One URL per game (last 30 days completed + all upcoming).
//     Completed games stay indexed because we keep showing the
//     final score + post-game model accuracy.

import { FastifyInstance } from "fastify";
import prisma from "../db";

const FRONTEND_URL = (process.env.FRONTEND_URL ?? "https://hoopsniper.vercel.app").replace(/\/$/, "");

// 6-hour cache. Rebuild the XML in-memory and serve from there
// until staleness — a single cache for all visitors. Googlebot
// hits sitemap.xml a few times a day; without caching, every
// hit would do ~500 player + ~50 game DB reads. With caching,
// the actual DB load is 4 reads/day.
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let rebuilding: Promise<string> | undefined;
let cached: { xml: string; at: number } | null = null;

export async function sitemapRoutes(app: FastifyInstance): Promise<void> {
  // GET /sitemap.xml — full URL list with lastmod hints.
  app.get("/sitemap.xml", async (_req, reply) => {
    const now = Date.now();
    if (cached && now - cached.at < CACHE_TTL_MS) {
      reply.type("application/xml").header(
        "Cache-Control",
        "public, max-age=21600, s-maxage=21600",
      );
      return cached.xml;
    }

    // Indexing bots can request the same cold sitemap concurrently.
    // Never persist a failed build or start another until it settles.
    rebuilding ??= buildSitemapXml().then(xml => {
      cached = { xml, at: Date.now() };
      return xml;
    }).finally(() => { rebuilding = undefined; });
    const xml = await rebuilding;
    reply.type("application/xml").header(
      "Cache-Control",
      "public, max-age=21600, s-maxage=21600",
    );
    return xml;
  });

  // GET /robots.txt — points crawlers at the sitemap. We allow
  // everything by default; the App's auth-gated routes return 401
  // with no real content, so even if Googlebot crawls them it
  // doesn't index anything sensitive. Disallowing /admin and
  // /feedback is a politeness signal — those pages are real
  // routes but uninteresting for general search.
  app.get("/robots.txt", async (_req, reply) => {
    const body = [
      "User-agent: *",
      "Allow: /",
      "Disallow: /admin",
      "Disallow: /feedback",
      "",
      `Sitemap: ${FRONTEND_URL}/sitemap.xml`,
      "",
    ].join("\n");
    reply.type("text/plain").header(
      "Cache-Control",
      "public, max-age=86400, s-maxage=86400",
    );
    return body;
  });
}

async function buildSitemapXml(): Promise<string> {
  // Active-player cutoff: anyone with a logged game in the last
  // 30 days. Keeps the sitemap focused on currently-relevant URLs.
  // Out-of-rotation / G-League / waived players drop out and stop
  // wasting Google's crawl budget on near-empty pages.
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  // Two parallel queries — players + games. Each returns the
  // primary key plus a lastmod hint (most-recent activity date).
  const [players, games] = await Promise.all([
    prisma.player.findMany({
      where: {
        // Active = at least one game logged in the last 30d.
        gameLogs: { some: { game: { date: { gte: cutoff } } } },
      },
      select: {
        id: true,
        // Use the player's most-recent game-log date as lastmod
        // so recently-active stars get prioritized recrawl.
        gameLogs: {
          orderBy: { game: { date: "desc" } },
          take: 1,
          select: { game: { select: { date: true } } },
        },
      },
    }),
    prisma.game.findMany({
      where: {
        OR: [
          // Future + today's slate (still shows projections).
          { date: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
          // Recently completed (still shows final + post-game
          // model accuracy notes; useful in search results). The
          // schema has no `isFinal` flag — convention everywhere
          // else in the app is "final iff both scores are set."
          {
            date: { gte: cutoff },
            homeScore: { not: null },
            awayScore: { not: null },
          },
        ],
      },
      select: {
        id: true,
        date: true,
        homeScore: true,
        awayScore: true,
      },
      orderBy: { date: "desc" },
      // Hard cap so the sitemap doesn't blow up if the cutoff is
      // ever loosened. Google's per-sitemap cap is 50k URLs; we
      // stay well under by capping each section.
      take: 5000,
    }),
  ]);

  const today = new Date().toISOString().slice(0, 10);

  const urls: string[] = [];

  // Static pages first — these are the core marketing/product
  // surfaces. priority 1.0 for the landing page; 0.8 for the
  // game-list views.
  urls.push(urlEntry(`${FRONTEND_URL}/`, today, "daily", "1.0"));
  urls.push(urlEntry(`${FRONTEND_URL}/upcoming`, today, "hourly", "0.9"));
  urls.push(urlEntry(`${FRONTEND_URL}/best-bets`, today, "hourly", "0.9"));
  urls.push(urlEntry(`${FRONTEND_URL}/players`, today, "daily", "0.8"));

  // Player URLs.
  for (const p of players) {
    const lastGame = p.gameLogs[0]?.game?.date;
    const lastmod = (lastGame ?? new Date()).toISOString().slice(0, 10);
    urls.push(
      urlEntry(
        `${FRONTEND_URL}/players/${p.id}`,
        lastmod,
        // Active players' pages update every game night.
        "daily",
        "0.6",
      ),
    );
  }

  // Game URLs — upcoming games are highest-priority (live model
  // projections); completed games are mid-priority (post-game
  // analysis still useful for "<team> at <team> result" queries).
  for (const g of games) {
    const lastmod = g.date.toISOString().slice(0, 10);
    const isFinal = g.homeScore != null && g.awayScore != null;
    urls.push(
      urlEntry(
        `${FRONTEND_URL}/games/${g.id}`,
        lastmod,
        isFinal ? "monthly" : "hourly",
        isFinal ? "0.4" : "0.8",
      ),
    );
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...urls,
    `</urlset>`,
  ].join("\n");
}

function urlEntry(
  loc: string,
  lastmod: string,
  changefreq: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never",
  priority: string,
): string {
  // Inline XML escape — only `&` needs handling for our URL set;
  // the rest of the corpus is alphanumeric IDs + ASCII punctuation
  // already URL-safe. Belt-and-suspenders just in case a player
  // ID ever contains an ampersand (it can't with cuid, but cheap
  // to be defensive).
  const safeLoc = loc.replace(/&/g, "&amp;");
  return [
    `  <url>`,
    `    <loc>${safeLoc}</loc>`,
    `    <lastmod>${lastmod}</lastmod>`,
    `    <changefreq>${changefreq}</changefreq>`,
    `    <priority>${priority}</priority>`,
    `  </url>`,
  ].join("\n");
}
