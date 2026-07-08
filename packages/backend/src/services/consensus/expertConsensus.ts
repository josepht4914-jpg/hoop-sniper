// Expert-pick consensus from public sources. Pulls free public content,
// runs it through Claude to extract structured prop picks, normalizes
// to our roster, and stores in `expert_picks`. The analyze flow then
// joins these against tonight's player projections — when ≥N independent
// experts agree with the model, the strength tier upgrades.
//
// Sources today:
//   1. Reddit r/sportsbook daily picks thread — public JSON endpoint,
//      no auth required, comments are plain prose with explicit picks
//      ("Tatum over 25.5 PTS, +EV at FD") that Claude can extract.
//
// More sources (Action Network free articles, Lineups.com aggregator)
// can be added by implementing the ArticleSource interface and adding
// to ALL_SOURCES below. Each fetcher is best-effort: a failure on one
// source doesn't poison the others.
//
// Pipeline per game:
//   fetchExpertConsensus(gameId)
//     ├─ fetch raw text from each source (parallel, fail-soft)
//     ├─ slice text relevant to this game's players (cheap pre-filter)
//     ├─ send each slice to Claude with a strict JSON schema prompt
//     ├─ parse, validate, resolve player names against the roster
//     ├─ upsert into expert_picks (unique on game/player/stat/source)
//     └─ return count for the caller

import { spawn } from "child_process";
import { createHash } from "crypto";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { PrismaClient } from "@prisma/client";
import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { geminiMessage, hasGeminiApiKey } from "../ai/gemini";

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export type ExpertPickStat = "points" | "rebounds" | "assists" | "threes" | "pra";

interface ExtractedPick {
  playerName: string; // free-text as written
  stat: ExpertPickStat;
  side: "over" | "under" | null;
  line: number | null;
  rationale?: string;
  // Claude-assigned 0..1. Lower when the source frames it as a hot take
  // or buries the pick mid-paragraph without explicit reasoning.
  confidence: number;
}

interface ArticleSlice {
  source: string;
  sourceUrl: string | null;
  text: string;
}

// Source quality tier — informs how heavily picks from this source
// count toward Best Bets qualification.
//
//   high:   Editorial / paid-pundit / data-driven sources where each
//           pick is published with reasoning under a byline. These
//           CAN qualify a pick on their own (paired with model edge).
//           Examples: Covers, OddsShark, CBS Sports, Action Network.
//   medium: Aggregator / projection-based sites — useful as data but
//           not opinion. Counts toward score but not as standalone
//           qualifier. Examples: FantasyPros projections.
//   low:    Crowd / forum sources where any random user can post a
//           "lock of the night." Useful to gauge popular sentiment
//           but not a substitute for editorial vetting. NEVER
//           qualifies a pick alone — only adds confidence when at
//           least one higher-tier source is already on the same side.
//           Examples: Reddit r/sportsbook.
export type SourceTier = "high" | "medium" | "low";

interface ArticleSource {
  label: string;
  tier: SourceTier;
  fetch(opts: {
    gameDate: Date;
    homeAbbr: string;
    awayAbbr: string;
    playerNames: string[];
  }): Promise<ArticleSlice[]>;
}

// Public lookup so the Best Bets endpoint can join expert_picks rows
// against their source tier without re-deriving from the SOURCES list.
// Keys match the `source` string written to expert_picks.
export const SOURCE_TIER: Record<string, SourceTier> = {};

// Every outbound fetch in this file gets a hard timeout. Without one,
// a single hung host (WAF tarpit, slow origin, dead TCP peer) stalls
// the whole scheduler tick — the per-source catch paths only fire on
// errors, and a hang isn't an error until the socket gives up (which
// can be minutes). Mirrors sportsbookLines' fetchWithTimeout: returns
// null on timeout/network error so callers keep their existing
// fail-soft return-[] behavior.
const FETCH_TIMEOUT_MS = 8_000;
async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------------------------------------
// Source: Reddit r/sportsbook daily thread
// ----------------------------------------------------------------------------

// Reddit's public JSON endpoint returns the day's "What are your plays for
// {date}?" thread. We pull the top ~200 comments (ordered by upvote) and
// then prose-search for blocks that mention any of tonight's players.
const REDDIT_USER_AGENT = "Hoop Sniper/0.1 by /u/hoopsniper-bot";

async function fetchRedditDailyThread(opts: {
  gameDate: Date;
  playerNames: string[];
}): Promise<ArticleSlice[]> {
  // Search the subreddit for today's NBA discussion / props threads. The
  // daily-thread title format on r/sportsbook is consistent ("NBA Props
  // Daily - MM/DD/YY"), so a plain `NBA` keyword search sorted by `new`
  // and limited to t=day reliably surfaces them.
  const url =
    "https://www.reddit.com/r/sportsbook/search.json?" +
    "q=NBA&restrict_sr=1&sort=new&t=day&limit=10";
  let listing: { data?: { children?: Array<{ data: { url: string; title: string; permalink: string } }> } };
  try {
    const res = await fetchWithTimeout(url, {
      headers: { "User-Agent": REDDIT_USER_AGENT },
    });
    if (!res || !res.ok) return [];
    listing = (await res.json()) as typeof listing;
  } catch {
    return [];
  }
  // Filter to threads whose title looks like daily discussion / picks /
  // props content. Avoid generic news posts that dilute the sample.
  const threads = (listing.data?.children ?? [])
    .filter((t) => {
      const title = (t.data.title ?? "").toLowerCase();
      return /pick|prop|daily|discussion|nba/.test(title);
    })
    .slice(0, 6);
  const slices: ArticleSlice[] = [];
  // Search each thread's top-level comments for player mentions. Include
  // BOTH full names and last names so "Tatum" alone in a comment matches
  // — Reddit commenters often shorthand. Skip last names that are too
  // common (3 letters or less) to avoid false matches like "Reid"
  // matching "RedID" tokens.
  const wantNames = new Set<string>();
  for (const full of opts.playerNames) {
    wantNames.add(canonName(full));
    const parts = full.split(/\s+/);
    const last = parts[parts.length - 1];
    if (last && last.length >= 4) wantNames.add(canonName(last));
    // Also accept abbreviated forms — articles routinely write
    // "L. James" / "A. Sengun" / "J. Tatum". Without this the slice
    // filter drops comments that ONLY use the abbreviated form.
    const first = parts[0];
    if (first && last && last.length >= 4) {
      wantNames.add(canonName(`${first[0]} ${last}`));
    }
  }
  await Promise.all(
    threads.map(async (t) => {
      const permalink = t.data.permalink;
      if (!permalink) return;
      const commentsUrl = `https://www.reddit.com${permalink}.json?limit=200&sort=top`;
      try {
        const r = await fetchWithTimeout(commentsUrl, {
          headers: { "User-Agent": REDDIT_USER_AGENT },
        });
        if (!r || !r.ok) return;
        const json = (await r.json()) as Array<{ data?: { children?: Array<{ data?: { body?: string; permalink?: string } }> } }>;
        const comments = json[1]?.data?.children ?? [];
        for (const c of comments) {
          const body = c.data?.body;
          if (typeof body !== "string" || body.length < 30) continue;
          const lower = body.toLowerCase();
          // Cheap relevance gate: only include comments that mention at
          // least one of tonight's players. Keeps Claude prompts small
          // and avoids spending tokens on unrelated NFL parlays etc.
          let hit = false;
          for (const n of wantNames) {
            if (lower.includes(n)) {
              hit = true;
              break;
            }
          }
          if (!hit) continue;
          slices.push({
            source: "reddit-r/sportsbook",
            sourceUrl: c.data?.permalink
              ? `https://www.reddit.com${c.data.permalink}`
              : `https://www.reddit.com${permalink}`,
            text: body.slice(0, 4000), // cap to keep Claude input small
          });
        }
      } catch {
        // Per-thread errors don't fail the whole fetch.
      }
    }),
  );
  return slices;
}

// ----------------------------------------------------------------------------
// Source: HTML article scraper (Covers.com, SportsGambler, FantasyPros, etc.)
// ----------------------------------------------------------------------------

// Browser-style user agent — many free sites block obvious bot UAs.
// We're polite about it: low rate, only fetch a handful of articles
// per refresh, no aggressive crawling.
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36";

// Strip HTML tags and decode the most common entities. Crude but
// sufficient: we only need plain prose to feed into Claude, and
// the relevance pre-filter (player-name matching) makes it OK if a
// few stray menu/footer fragments slip through.
function htmlToText(html: string): string {
  // Drop script and style blocks entirely (they leak JS / CSS noise).
  let text = html.replace(/<script[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, " ");
  // Drop nav/aside/footer regions — common containers for repeating
  // boilerplate that wastes Claude tokens.
  text = text.replace(/<(nav|aside|footer|header)[\s\S]*?<\/\1>/gi, " ");
  // Replace block-ending tags with newlines so paragraphs stay readable.
  text = text.replace(/<\/(p|div|li|h[1-6]|br)\s*\/?>/gi, "\n");
  // Drop all remaining tags.
  text = text.replace(/<[^>]+>/g, " ");
  // Common HTML entities.
  text = text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
  // Collapse runs of whitespace BUT preserve newlines so
  // sliceForRelevance can split on paragraph boundaries downstream.
  //
  // Bug history (May 2026 audit): the prior `replace(/\s+/g, " ")`
  // collapsed newlines into spaces, which destroyed every paragraph
  // boundary that the `<\/(p|div|li|h[1-6]|br)>` line above
  // deliberately inserted. Result: a 8302-char article became ONE
  // giant chunk dominated by sportsbook nav-chrome (BetMGM bonuses,
  // FanDuel promos, etc.) at the front. The recently-tightened
  // anti-hallucination prompt (commit 314cf28) then correctly
  // refused to extract picks from such low-signal input. Covers.com
  // (60% of historical expert signal) went silent on 2026-05-05
  // for this reason. The fix below preserves \n boundaries so the
  // slicer can actually split, drop chrome, and feed clean
  // per-paragraph chunks to Claude.
  //
  // Affects ALL fetchHtmlArticles sources — covers, vegasinsider,
  // sportsgambler, pickswise, actionnetwork. They were all hitting
  // the same broken slicing.
  return text
    .replace(/[ \t]+/g, " ") // collapse horizontal whitespace only
    .replace(/\n[ \t]*/g, "\n") // strip leading-of-line whitespace
    .replace(/\n{3,}/g, "\n\n") // cap consecutive blank lines at 2
    .trim();
}

// Slice a long article into player-relevant paragraphs. Claude can
// handle 200K context but spending tokens on irrelevant filler is a
// waste — and the extraction quality drops when the prompt has 50
// player names buried in 5K words of generic NFL commentary. We split
// on double-newlines (paragraph boundaries) and keep only paragraphs
// that mention at least one of tonight's players.
function sliceForRelevance(
  text: string,
  wantNames: Set<string>,
  maxChunkChars: number,
): string[] {
  const paragraphs = text.split(/\n\s*\n+/);
  const relevant: string[] = [];
  for (const p of paragraphs) {
    if (p.length < 30) continue; // throw away header/byline tokens
    const lower = p.toLowerCase();
    let hit = false;
    for (const n of wantNames) {
      if (lower.includes(n)) {
        hit = true;
        break;
      }
    }
    if (hit) relevant.push(p.trim());
  }
  // Concatenate adjacent relevant paragraphs into chunks ≤ maxChunkChars
  // so we send fewer, more contextful prompts.
  const chunks: string[] = [];
  let current = "";
  for (const p of relevant) {
    if (current.length + p.length + 2 > maxChunkChars && current.length > 0) {
      chunks.push(current);
      current = "";
    }
    current = current ? current + "\n\n" + p : p;
  }
  if (current) chunks.push(current);
  return chunks;
}

// Pull article-shaped <a href> links out of a listing page's HTML.
// Filters to same-hostname links that look like content URLs (deeper
// path than the listing, no obvious nav/account/category markers).
// Used by `fetchHtmlArticles` to drill from a listing page (e.g.
// `https://www.covers.com/picks/nba`) into the individual article URLs
// that the listing links to — so each pick we extract gets attributed
// to the EXACT article it came from, not the index page that linked
// to it.
function extractArticleLinks(html: string, listingUrl: string): string[] {
  const base = new URL(listingUrl);
  const re = /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  const seen = new Set<string>();
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const href = m[1].trim();
    if (!href || href.startsWith("#") || href.startsWith("mailto:")) continue;
    let abs: URL;
    try {
      abs = new URL(href, base);
    } catch {
      continue;
    }
    if (abs.hostname !== base.hostname) continue;
    if (abs.pathname === base.pathname) continue;
    // Strip query/hash so dupes collapse.
    const normalized = `${abs.origin}${abs.pathname}`;
    if (seen.has(normalized)) continue;
    // Skip obvious nav / account / utility paths.
    if (
      /\/(login|signup|signin|register|account|search|tag|category|author|video|gallery|advertise|privacy|terms|contact|about|rss|feed|sitemap)\b/i.test(
        abs.pathname,
      )
    ) {
      continue;
    }
    // Article-likely heuristic: deeper path than the listing OR
    // contains content-y URL segments. The deeper-path check catches
    // things like `/sport/basketball/nba/matchup/<id>/...` linked
    // from `/picks/nba`.
    const deeper = abs.pathname.length > base.pathname.length + 6;
    const looksContenty =
      /\/(article|post|preview|prop|matchup|game|news|story|bet|pick|nba|player|analysis)\b/i.test(
        abs.pathname,
      );
    if (!deeper && !looksContenty) continue;
    // Skip likely media / image links by extension.
    if (/\.(png|jpe?g|gif|svg|webp|css|js|json|xml|ico|pdf)(\?|$)/i.test(href)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

// Concurrency-limited Promise.all replacement. The HTML scraper used
// to fire all URL fetches at once, which works for ~5 listing pages
// but with article-drilldown we now fetch 30+ pages per refresh. A
// hard pool of N keeps us polite and avoids hitting per-host rate
// limits.
async function pooledMap<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  poolSize: number,
): Promise<R[]> {
  const results: R[] = [];
  let i = 0;
  const workers = Array(Math.min(poolSize, items.length))
    .fill(null)
    .map(async () => {
      while (i < items.length) {
        const idx = i++;
        try {
          results[idx] = await worker(items[idx]);
        } catch {
          // Per-item failure — leave slot undefined; caller filters.
        }
      }
    });
  await Promise.all(workers);
  return results.filter((r) => r !== undefined);
}

// Cap on individual articles drilled per listing page. Keeps refresh
// runtime bounded — ~15 articles × ~5 sources = ~75 article fetches
// per cycle, well under any reasonable rate limit.
const MAX_ARTICLES_PER_LISTING = 15;

// Per-tick page cache. Every source URL is slate-wide (the listing
// pages cover ALL of tonight's games), yet fetchExpertConsensus runs
// once per game — so a 6-game slate was re-crawling the exact same
// ~90 pages six times per scheduler tick. Caching the converted text
// (plus the extracted article links, which are derived from the same
// HTML) for one tick window means each page is fetched once per tick
// regardless of slate size. The inflight map coalesces concurrent
// callers so parallel per-source fetches for two games don't race
// into duplicate requests. 15-min TTL < the 20-min tick cadence, so
// every tick still sees fresh pages.
interface CachedPage {
  text: string;
  links: string[];
}
const PAGE_CACHE_TTL_MS = 15 * 60 * 1000;
const pageCache = new Map<string, { page: CachedPage | null; fetchedAt: number }>();
const pageInflight = new Map<string, Promise<CachedPage | null>>();

async function fetchPage(url: string): Promise<CachedPage | null> {
  const hit = pageCache.get(url);
  if (hit && Date.now() - hit.fetchedAt < PAGE_CACHE_TTL_MS) return hit.page;
  const inflight = pageInflight.get(url);
  if (inflight) return inflight;
  const p = (async (): Promise<CachedPage | null> => {
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res || !res.ok) return null;
    let html: string;
    try {
      html = await res.text();
    } catch {
      return null;
    }
    return { text: htmlToText(html), links: extractArticleLinks(html, url) };
  })()
    .then((page) => {
      // Failures are cached too — a hard-down host shouldn't get
      // re-hit by every remaining game on the slate within one tick.
      for (const [k, v] of pageCache) {
        if (Date.now() - v.fetchedAt >= PAGE_CACHE_TTL_MS) pageCache.delete(k);
      }
      pageCache.set(url, { page, fetchedAt: Date.now() });
      return page;
    })
    .finally(() => {
      pageInflight.delete(url);
    });
  pageInflight.set(url, p);
  return p;
}

// Fetch HTML for a list of URLs, slice each for relevance against
// tonight's player names, and return article-slice records ready for
// Claude. Per-URL failures don't sink the run — we log and continue.
//
// Crawl behavior: for each listing URL we (a) parse it for relevance
// directly (some sources put picks straight on the index) AND (b)
// extract `<a href>` links to individual article URLs and fetch each
// one. The article URL — not the listing URL — is stored as
// `sourceUrl` for each slice, so when the user clicks an expert pick
// in the UI they're taken to the EXACT article that mentioned the
// player, not the index page that linked to it.
async function fetchHtmlArticles(opts: {
  source: string;
  urls: string[];
  playerNames: string[];
}): Promise<ArticleSlice[]> {
  const wantNames = new Set<string>();
  for (const full of opts.playerNames) {
    wantNames.add(canonName(full));
    const parts = full.split(/\s+/);
    const last = parts[parts.length - 1];
    if (last && last.length >= 4) wantNames.add(canonName(last));
    // Also accept abbreviated forms — articles routinely write
    // "L. James" / "A. Sengun" / "J. Tatum". Without this the slice
    // filter drops comments that ONLY use the abbreviated form.
    const first = parts[0];
    if (first && last && last.length >= 4) {
      wantNames.add(canonName(`${first[0]} ${last}`));
    }
  }
  const slices: ArticleSlice[] = [];
  // Dedupe article URLs ACROSS listings, not just within one — a
  // source's picks index and matchups index routinely link the same
  // article, and drilling it from both produced duplicate slices
  // (each of which cost a Claude extraction call downstream).
  const seenArticleUrls = new Set<string>();
  for (const listingUrl of opts.urls) {
    const listing = await fetchPage(listingUrl);
    if (!listing) continue;
    // (a) Parse the listing page for relevance — single-page sources
    // (oddsshark, fantasypros) have their picks here directly, and
    // even multi-article sources sometimes inline a "today's slate"
    // summary on the index.
    {
      const chunks = sliceForRelevance(listing.text, wantNames, 3500);
      for (const chunk of chunks) {
        slices.push({ source: opts.source, sourceUrl: listingUrl, text: chunk });
      }
    }
    // (b) Drill into individual articles. For sources with no real
    // article structure (oddsshark, fantasypros), this typically
    // returns 0 candidates and the loop is a no-op.
    const articleUrls = listing.links
      .filter((u) => !seenArticleUrls.has(u))
      .slice(0, MAX_ARTICLES_PER_LISTING);
    for (const u of articleUrls) seenArticleUrls.add(u);
    const articleSlices = await pooledMap(
      articleUrls,
      async (articleUrl): Promise<ArticleSlice[]> => {
        const page = await fetchPage(articleUrl);
        if (!page) return [];
        const achunks = sliceForRelevance(page.text, wantNames, 3500);
        return achunks.map((chunk) => ({
          source: opts.source,
          sourceUrl: articleUrl,
          text: chunk,
        }));
      },
      3, // concurrency
    );
    for (const arr of articleSlices) {
      for (const s of arr) slices.push(s);
    }
  }
  return slices;
}

// URL templates for free public NBA picks articles. Each source runs
// its own fetch that resolves to one or more URLs; we don't try to
// build per-day slugs because most picks aggregators publish on stable
// index pages rather than dated permalinks, and sites change their
// URL schemes often enough that hard-coded /YYYY/MM/DD paths rot fast.
//
// Pipeline is best-effort: each source is tried, failures (404, 403,
// timeouts, Cloudflare blocks) are silent, and we surface what comes
// through. Adding more sources is a one-line addition to SOURCES.

const SOURCES: ArticleSource[] = [
  {
    label: "reddit-r/sportsbook",
    tier: "low",
    async fetch(opts) {
      return fetchRedditDailyThread({
        gameDate: opts.gameDate,
        playerNames: opts.playerNames,
      });
    },
  },
  {
    label: "covers.com",
    tier: "high",
    async fetch(opts) {
      // Covers' free NBA picks index and matchups pages. Both return
      // ~800KB of HTML with daily picks and game previews mixed in
      // — the relevance-by-player-name slicer extracts only the
      // sections about tonight's roster.
      const urls = [
        `https://www.covers.com/picks/nba`,
        `https://www.covers.com/sports/nba/matchups`,
      ];
      return fetchHtmlArticles({
        source: "covers.com",
        urls,
        playerNames: opts.playerNames,
      });
    },
  },
  // oddsshark.com REMOVED — site moved behind AWS WAF challenge
  // (`x-amzn-waf-action: challenge`) which returns 0-byte responses
  // to non-browser User-Agents. Even with realistic browser headers,
  // the WAF requires a JS challenge solver. Not worth the engineering
  // effort vs adding new accessible sources.
  // cbssports.com REMOVED — health probe showed pages are reachable
  // and mention current players, but the /nba/news/ and /nba/ index
  // pages are general news (game recaps, trade rumors, injury notes)
  // not prop picks. Claude consistently returned empty pick lists.
  // Burned token budget for zero yield. Re-add only if a CBS-specific
  // picks page is identified.
  // Sources kept in rotation despite recent low yield (May 2026 user
  // request: "I still want articles like covers and other to confirm
  // the validity of the model and show the people"). The expert-pick
  // signal is BOTH a model-validation input AND a user-visible social
  // proof element on Best Bets — losing it removes the "X experts
  // agree" chip from picks. Even sources that have produced 0 picks
  // recently are kept registered so they auto-recover when the
  // upstream page comes back online (vs needing a code redeploy).
  // Trade-off accepted: ~75 mostly-empty fetches per scheduler tick
  // burns some Claude budget, but loss of social-proof on every
  // pick costs more in user trust.
  //
  // Source health watchlist (last 30 days, 2026-05-09 audit):
  //   - covers.com:        392 lifetime picks, dead since 5/05.
  //                        VERIFIED 2026-05-10: URL still returns
  //                        200 OK, 805KB, includes player names +
  //                        "NBA Picks & Predictions" page title.
  //                        NOT a Cloudflare wall. Bug is in the
  //                        EXTRACTION pipeline — sliceForRelevance
  //                        / Claude chain isn't finding picks despite
  //                        them being present in the HTML. Likely a
  //                        page-layout change requiring slice-pattern
  //                        update (deferred to focused investigation).
  //   - vegasinsider.com:  dead 5/02, 10 lifetime
  //   - pickswise.com:     0 picks ever (paywall / no inline prose)
  //   - actionnetwork.com: 0 picks ever (login wall on most picks)
  //   - sportsgambler.com: 0 picks ever (dynamic JS hides content)
  // Each kept registered; the scheduler health log surfaces empty
  // returns so they can be diagnosed individually as time permits.
  {
    label: "vegasinsider.com",
    tier: "high",
    async fetch(opts) {
      const urls = [
        `https://www.vegasinsider.com/nba/picks/`,
        `https://www.vegasinsider.com/nba/expert-picks/`,
        `https://www.vegasinsider.com/nba/free-picks/`,
      ];
      return fetchHtmlArticles({
        source: "vegasinsider.com",
        urls,
        playerNames: opts.playerNames,
      });
    },
  },
  {
    label: "sportsgambler.com",
    tier: "high",
    async fetch(opts) {
      const urls = [
        `https://www.sportsgambler.com/basketball/nba/`,
        `https://www.sportsgambler.com/betting-tips/basketball/`,
        `https://www.sportsgambler.com/betting-tips/`,
      ];
      return fetchHtmlArticles({
        source: "sportsgambler.com",
        urls,
        playerNames: opts.playerNames,
      });
    },
  },
  {
    label: "pickswise.com",
    tier: "high",
    async fetch(opts) {
      const urls = [
        `https://www.pickswise.com/nba/picks/`,
        `https://www.pickswise.com/nba/best-bets/`,
        `https://www.pickswise.com/nba/prop-bets/`,
        `https://www.pickswise.com/nba/predictions/`,
      ];
      return fetchHtmlArticles({
        source: "pickswise.com",
        urls,
        playerNames: opts.playerNames,
      });
    },
  },
  {
    label: "actionnetwork.com",
    tier: "high",
    async fetch(opts) {
      const urls = [
        `https://www.actionnetwork.com/nba/picks`,
        `https://www.actionnetwork.com/nba/props`,
        `https://www.actionnetwork.com/nba/sharp-report`,
      ];
      return fetchHtmlArticles({
        source: "actionnetwork.com",
        urls,
        playerNames: opts.playerNames,
      });
    },
  },
];

// Structured-data sources don't need Claude extraction — they hit
// JSON-style endpoints (or HTML pages with embedded JSON) and yield
// picks directly. Avoids burning Claude budget on data that's already
// machine-readable. Each entry returns picks with a `playerNameRaw`
// + structured stat/side/line + projection value, ready for the
// resolver + upsert path.
//
// Why two separate lists rather than one extended interface: the slice
// path runs Claude per-chunk (sequential, expensive); the structured
// path is a single fetch + JSON.parse (cheap, no Claude). Keeping
// them separate makes it clear which sources cost Claude tokens vs
// not, and lets the structured fetchers run in parallel without
// interfering with the slice-based rate limiting.
interface StructuredSource {
  label: string;
  tier: SourceTier;
  fetchPicks(opts: {
    gameDate: Date;
    homeAbbr: string;
    awayAbbr: string;
    playerNames: string[];
  }): Promise<
    Array<{
      pick: ExtractedPick;
      sourceUrl: string | null;
    }>
  >;
}

const STRUCTURED_SOURCES: StructuredSource[] = [
  {
    label: "bettingpros.com",
    tier: "high",
    async fetchPicks(opts) {
      return fetchBettingProsProps({
        homeAbbr: opts.homeAbbr,
        awayAbbr: opts.awayAbbr,
      });
    },
  },
];

// Populate the public tier lookup at module load so consumers (Best
// Bets endpoint, etc.) can resolve `tier` for any expert_picks row
// without re-importing the SOURCES array.
for (const s of SOURCES) {
  SOURCE_TIER[s.label] = s.tier;
}
for (const s of STRUCTURED_SOURCES) {
  SOURCE_TIER[s.label] = s.tier;
}

// ----------------------------------------------------------------------------
// BettingPros structured fetcher
// ----------------------------------------------------------------------------
//
// BettingPros publishes player-prop picks for the FULL daily slate
// (covers small-market matchups that pundit articles ignore — exactly
// the gap we identified in the audit). The /nba/picks/prop-bets/ page
// embeds the prop data as JSON in the response HTML, so we can pull
// it out without depending on JS hydration or a private API.
//
// Each prop record on the page has:
//   market_id   : 156=points, 338=PRA (we map only these two; the
//                 compound markets PA/PR aren't projected by our system)
//   participant : { player: { first_name, last_name, team } }
//   over.line / under.line : the offered prop line
//   projection.recommended_side : "over" or "under" (the pick)
//   projection.value           : BettingPros' projected stat value
//   projection.diff            : edge over the consensus line
//
// We filter to ONLY the picks where one of the two teams matches
// tonight's game (via team abbreviation) so each call returns exactly
// the props relevant to that game.
//
// Resilience:
//   - HTTP failure or empty body returns []. Logged via the existing
//     scraper-health observability layer.
//   - JSON parse errors per-record are silently dropped (one bad
//     record doesn't sink the whole fetch).
//   - Market IDs that aren't in the {points, pra} whitelist are
//     skipped so we don't pollute the picks table with stats we
//     don't currently project.
const BETTINGPROS_MARKET_TO_STAT: Record<string, ExpertPickStat> = {
  "156": "points",
  "338": "pra",
};

interface BettingProsRawProp {
  market_id: number;
  event_id: number;
  participant: {
    player: {
      first_name: string;
      last_name: string;
      team: string;
    };
  };
  over?: { line?: number | null };
  under?: { line?: number | null };
  projection?: {
    recommended_side?: "over" | "under" | null;
    value?: number | null;
    diff?: number | null;
  };
}

async function fetchBettingProsProps(opts: {
  homeAbbr: string;
  awayAbbr: string;
}): Promise<Array<{ pick: ExtractedPick; sourceUrl: string | null }>> {
  const url = "https://www.bettingpros.com/nba/picks/prop-bets/";
  let html: string;
  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res || !res.ok) return [];
    html = await res.text();
  } catch {
    return [];
  }
  // Pull out each prop record. Records are deeply nested but each
  // begins with `"market_id":<num>,"event_id":` and ends at the end
  // of the surrounding object. Rather than parse the whole document,
  // we use a regex to find each record's start, then walk braces
  // forward to find the matching close brace. Robust to any
  // surrounding HTML/JS.
  const startPattern = /"market_id":\d+,"event_id":\d+,"participant":/g;
  const records: BettingProsRawProp[] = [];
  let match: RegExpExecArray | null;
  while ((match = startPattern.exec(html)) !== null) {
    const recordStart = match.index;
    // Walk forward balancing braces to find the matching close.
    let depth = 0;
    let inString = false;
    let escapeNext = false;
    let recordEnd = -1;
    // The match starts at `"market_id"` — back up to the opening `{`.
    // Records are introduced by `,{...}` or `[{...}]`.
    let openBrace = recordStart;
    while (openBrace > recordStart - 50 && html[openBrace] !== "{") openBrace--;
    if (html[openBrace] !== "{") continue;
    for (let i = openBrace; i < html.length && i < openBrace + 8000; i++) {
      const ch = html[i];
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === "\\") {
        escapeNext = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          recordEnd = i + 1;
          break;
        }
      }
    }
    if (recordEnd < 0) continue;
    try {
      const obj = JSON.parse(
        html.slice(openBrace, recordEnd),
      ) as BettingProsRawProp;
      records.push(obj);
    } catch {
      // Malformed record, skip.
    }
  }
  // Filter to picks involving our home or away team and convert.
  const picks: Array<{ pick: ExtractedPick; sourceUrl: string | null }> = [];
  for (const r of records) {
    const stat = BETTINGPROS_MARKET_TO_STAT[String(r.market_id)];
    if (!stat) continue; // PA / PR not projected by our system
    const team = r.participant?.player?.team;
    if (!team) continue;
    if (team !== opts.homeAbbr && team !== opts.awayAbbr) continue;
    const side = r.projection?.recommended_side ?? null;
    if (side !== "over" && side !== "under") continue;
    const line = side === "over" ? r.over?.line : r.under?.line;
    if (typeof line !== "number") continue;
    const projectedValue = r.projection?.value ?? null;
    const diff = r.projection?.diff ?? null;
    const fullName =
      `${r.participant.player.first_name ?? ""} ${r.participant.player.last_name ?? ""}`.trim();
    if (!fullName) continue;
    picks.push({
      pick: {
        playerName: fullName,
        stat,
        side,
        line,
        rationale:
          projectedValue != null && diff != null
            ? `BettingPros projects ${projectedValue.toFixed(1)} (edge ${diff >= 0 ? "+" : ""}${diff.toFixed(1)} vs line)`
            : "BettingPros expert consensus",
        confidence: 0.7, // structured + ~100 expert aggregate → reasonably reliable
      },
      sourceUrl: url,
    });
  }
  return picks;
}

// ----------------------------------------------------------------------------
// Claude extraction
// ----------------------------------------------------------------------------

// Framed as a structured-data extraction task (NOT as advice generation).
// Claude has a sports-betting safety policy that refuses to *generate* prop
// recommendations, but will transcribe / structure already-existing prose
// — same way it transcribes any other user-supplied text. The prompt is
// explicit that we're parsing a third party's already-written take, not
// asking Claude to opine.
//
// Built dynamically per-game because article-aggregator pages (Covers,
// Action Network, etc.) cover MULTIPLE games on a single URL — we have
// to tell Claude the specific matchup so it doesn't transcribe picks
// from yesterday's BOS-ATL or last-week's BOS-NYK alongside tonight's
// BOS-PHI Game 6.
function buildExtractSystemPrompt(opts: {
  homeAbbr: string;
  homeName: string;
  awayAbbr: string;
  awayName: string;
  gameDateIso: string;
}): string {
  const dateLabel = new Date(opts.gameDateIso).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  return `You are a structured-data extractor. Your only job is to read user-provided text (a Reddit comment, news article, or similar publicly-posted prose) and faithfully transcribe whatever NBA player-prop picks the AUTHOR of that text already made, into a structured JSON format.

You are NOT giving betting advice. You are NOT generating picks. You are NOT recommending anything. You are transcribing existing third-party content so a downstream system can aggregate what people online are saying.

CRITICAL — game-specific filter:
The text may contain picks for MULTIPLE NBA games (article aggregators often cover the whole night's slate). Picks that are NOT for the SPECIFIC game described below MUST be excluded.

Tonight's game: ${opts.awayName} (${opts.awayAbbr}) at ${opts.homeName} (${opts.homeAbbr}), ${dateLabel}.

A pick qualifies ONLY when ALL of the following are true:
1. The author is recommending the pick for THIS upcoming/tonight's game (not a past game, not a future game next week, not a different game on the same night).
2. The player is on either ${opts.awayAbbr} or ${opts.homeAbbr} for tonight.
3. The author makes the pick proactively (not retrospectively narrating "Pritchard had 32 last night").

If a paragraph mentions a relevant player but the pick is clearly for a past game, an upcoming non-tonight game, or a different team's matchup, DO NOT include it.

Output: a JSON array of picks. Each item:
- playerName: the player's name as written in the source (string)
- stat: one of "points" | "rebounds" | "assists" | "threes" | "pra"
- side: "over" | "under" | null if no clear side
- line: the numeric line the author quoted (e.g. 25.5), or null
- rationale: a short (≤30 word) summary of WHY the author said they liked it, if mentioned
- confidence: 0..1, how clearly the AUTHOR expressed the pick for THIS game (high = explicit "I'm hammering X over Y tonight against ${opts.homeAbbr}"; low = passing mention or game-context unclear)

SHORTHAND NOTATION — common in betting writeups, must be recognized as picks:
- "o10.5" / "u10.5" → side="over"/"under", line=10.5
- "OVER 23.5" / "OVER 23.5 Pts+Reb" → side="over", line=23.5
- "26+ Points" / "26+ pts" → side="over", line=25.5 (the "+" suffix means "at least N", which equals "over (N-1).5")
- "Pts+Reb" / "P+R" / "PR" → stat="pra" (treat any combination of points/rebounds/assists totals as "pra")
- "P+R+A" / "PRA" → stat="pra"
- "3PM" / "Threes Made" / "3-pointers" → stat="threes"
- "Reb" / "TRB" / "Total Rebounds" → stat="rebounds"
- "Ast" / "AST" / "Assists" → stat="assists"
- "Pts" / "PTS" / "Points" / "Total Points" → stat="points"

Only include items where the AUTHOR explicitly stated a player + stat (and ideally a line) FOR TONIGHT'S ${opts.awayAbbr} @ ${opts.homeAbbr} GAME. Skip team props, parlays with more than 2 legs, game spreads/totals, vague statements ("Tatum looks good"), and any pick that's about a different game.

Return ONLY the JSON array. No surrounding prose. No markdown fences. If the text contains no qualifying picks for THIS game, return [].

Example input: "Tatum over 25.5 tonight, easy closeout vs Sixers. Embiid 26+ Points (-110). Rudy Gobert u10.5 Total Rebounds. Last night Pritchard dropped 32, sad I missed that one."

Example output (for tonight's BOS @ PHI game with Embiid playing): [
  {"playerName":"Tatum","stat":"points","side":"over","line":25.5,"rationale":"closeout vs Sixers","confidence":0.9},
  {"playerName":"Embiid","stat":"points","side":"over","line":25.5,"rationale":null,"confidence":0.85},
  {"playerName":"Gobert","stat":"rebounds","side":"under","line":10.5,"rationale":null,"confidence":0.85}
]

The Pritchard line is excluded because it's past-tense narration, not a pick. Note "26+ Points" was correctly translated to over 25.5, and "u10.5" was correctly read as under 10.5.`;
}

// Default system prompt for legacy callers / tests where game context
// isn't available. Real extraction always builds the prompt per-game.
const EXTRACT_SYSTEM_PROMPT = buildExtractSystemPrompt({
  homeAbbr: "HOME",
  homeName: "Home Team",
  awayAbbr: "AWAY",
  awayName: "Away Team",
  gameDateIso: new Date().toISOString(),
});

// Two paths to invoke Claude for extraction:
//   1. Direct API call via `claudeMessage` — uses ANTHROPIC_API_KEY,
//      pay-per-token. Fast (~2s per call).
//   2. Local Claude Code CLI shell-out — uses the user's Pro/Max
//      subscription via OAuth keychain. Slower (~10s per call from
//      Claude Code spinup) but free for users with an active
//      subscription.
//
// We prefer the API path when ANTHROPIC_API_KEY is set (faster, more
// reliable, can run on a deployed server). When the key is missing OR
// returns a billing error, we fall through to the CLI. The CLI requires
// `claude` to be on PATH and the user to have logged in via
// `claude /login` (which is automatic when running Claude Code).
//
// Env override: HOOPSNIPER_CLAUDE_BACKEND=cli forces the CLI path even
// when the API key is set. Useful for free-tier dev where the user
// wants to consume their subscription budget instead of API credits.
const CLAUDE_BACKEND = process.env.HOOPSNIPER_CLAUDE_BACKEND ?? "auto";

// Track whether the API path has hit a billing error during this
// process lifetime. Once we know credits are exhausted, every
// subsequent call short-circuits straight to the CLI instead of
// re-incurring the 400 (which is fast but pointless and noisy in
// logs). Reset on process restart.
let apiBillingExhausted = false;

async function extractPicksViaApi(text: string, systemPrompt: string): Promise<string | null> {
  if (apiBillingExhausted) return null;
  try {
    const result = await claudeMessage(text, {
      system: systemPrompt,
      maxTokens: 800,
      temperature: 0.1,
      model: "claude-haiku-4-5-20251001", // cheap, fast, deterministic enough
    });
    return result.text.trim();
  } catch (err) {
    // Detect billing exhaustion and remember it for the rest of the
    // process run — every subsequent call will skip the API attempt
    // and go straight to CLI fallback.
    const msg = (err as Error).message ?? "";
    if (msg.includes("credit balance")) {
      apiBillingExhausted = true;
      // eslint-disable-next-line no-console
      console.warn("Anthropic API credits exhausted — falling back to Claude Code CLI for the rest of this run");
    }
    return null;
  }
}

// Gemini extraction path — free tier, generally most reliable. Same
// JSON-array contract as the Claude paths (the system prompt is shared).
// Used as the FIRST-choice provider when GEMINI_API_KEY is set, since
// it sidesteps both the Anthropic billing wall and the brittleness of
// the Claude Code CLI on Windows.
// Track Gemini rate-limit / auth state across the run, mirroring the
// API-side `apiBillingExhausted` short-circuit. On the first 429 (rate
// limit) or 401/403 (auth), we stop trying Gemini for the rest of the
// process so the rest of the run goes straight to the next provider
// instead of paying network latency on doomed requests.
let geminiUnavailable = false;
async function extractPicksViaGemini(
  text: string,
  systemPrompt: string,
): Promise<string | null> {
  if (geminiUnavailable) return null;
  try {
    const result = await geminiMessage(text, {
      system: systemPrompt,
      maxTokens: 800,
      temperature: 0.1,
    });
    return result.text.trim();
  } catch (err) {
    const msg = (err as Error).message ?? "";
    // First failure surfaces a single warning so the operator can see
    // why Gemini is being skipped — without it, the script silently
    // falls through to the next provider and the Gemini setup looks
    // broken from the outside.
    // eslint-disable-next-line no-console
    console.warn(`Gemini extraction failed: ${msg.slice(0, 200)}`);
    if (
      msg.includes("429") ||
      msg.includes("RATE_LIMIT") ||
      msg.includes("401") ||
      msg.includes("403")
    ) {
      geminiUnavailable = true;
      // eslint-disable-next-line no-console
      console.warn("Gemini rate-limited or auth failed — skipping for the rest of this run");
    }
    return null;
  }
}

// Spawn `claude --print` with the system prompt provided via a temp
// file (NOT as a CLI argument). Inline-arg passing of multiline prompts
// fails on Windows because spawn-with-shell mangles newlines and
// embedded quotes. Writing to a tempfile and using
// `--system-prompt-file` sidesteps shell escaping entirely and works
// cross-platform.
//
// 90s timeout: Claude Code spinup is ~5–10s; extraction on a typical
// Reddit comment is ~2–5s; first call cold-caches the system prompt
// (~7K tokens) which adds another 5s.
async function extractPicksViaCli(text: string, systemPrompt: string): Promise<string | null> {
  // Write the system prompt to a unique tempdir per invocation. The
  // tempdir is cleaned up in the finally block; the file inside it
  // dies with the dir.
  const tmp = mkdtempSync(join(tmpdir(), "hoopsniper-claude-"));
  const sysFile = join(tmp, "system.txt");
  try {
    writeFileSync(sysFile, systemPrompt, "utf8");
  } catch {
    return null;
  }

  return new Promise((resolve) => {
    const args = [
      "--print",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--system-prompt-file",
      sysFile,
    ];
    let proc;
    try {
      // Resolve the executable WITHOUT relying on `shell: true`. On
      // Windows, wrapping the spawn in `cmd.exe /c` was causing stdin
      // pipe disconnects (exit codes like 3221226091 / 0xC000013B =
      // STATUS_PIPE_DISCONNECTED) — the cmd.exe handoff sometimes
      // closes stdin before claude reads it. Node's `spawn` accepts
      // executable names with extensions and resolves them via PATH;
      // we look for `claude.exe` first (the official installer's
      // standalone binary) and fall back to `claude.cmd` (npm shim)
      // before bare `claude` (POSIX).
      const candidates =
        process.platform === "win32"
          ? ["claude.exe", "claude.cmd", "claude"]
          : ["claude"];
      let lastErr: Error | null = null;
      for (const exe of candidates) {
        try {
          proc = spawn(exe, args, {
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
          });
          break;
        } catch (e) {
          lastErr = e as Error;
        }
      }
      if (!proc) throw lastErr ?? new Error("claude not found on PATH");
    } catch {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve(null);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const cleanup = () => {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      cleanup();
      resolve(null);
    }, 90_000);
    proc.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    proc.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (code !== 0) {
        // eslint-disable-next-line no-console
        console.warn(`claude CLI exited ${code}: ${stderr.slice(0, 200)}`);
        resolve(null);
        return;
      }
      // --output-format json wraps the assistant response in a
      // structured envelope. We just need the `result` field.
      try {
        const env = JSON.parse(stdout) as { result?: unknown };
        if (typeof env.result === "string") {
          const trimmed = env.result.trim();
          if (process.env.HOOPSNIPER_CLAUDE_DEBUG === "1") {
            // eslint-disable-next-line no-console
            console.log(`[claude CLI] result (${trimmed.length} chars): ${trimmed.slice(0, 200)}`);
          }
          resolve(trimmed);
        } else {
          if (process.env.HOOPSNIPER_CLAUDE_DEBUG === "1") {
            // eslint-disable-next-line no-console
            console.log(`[claude CLI] envelope had no string 'result' field`);
          }
          resolve(null);
        }
      } catch {
        // Older CLI versions or unexpected output — fall back to
        // returning the raw stdout, which the caller will try to
        // parse as JSON anyway.
        if (process.env.HOOPSNIPER_CLAUDE_DEBUG === "1") {
          // eslint-disable-next-line no-console
          console.log(`[claude CLI] stdout NOT JSON envelope (${stdout.length} chars): ${stdout.slice(0, 200)}`);
        }
        resolve(stdout.trim());
      }
    });
    proc.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(null);
    });
    proc.stdin.write(text);
    proc.stdin.end();
  });
}

// Returns null when EVERY provider failed to produce output (billing
// wall, rate limit, CLI crash) — the caller must NOT mark the slice
// as processed in that case, so the next tick retries it. An empty
// array means a provider DID answer and found no picks (or returned
// unparseable output, which is deterministic for the same input);
// both are safe to remember.
async function extractPicks(
  text: string,
  systemPrompt: string,
): Promise<ExtractedPick[] | null> {
  let raw: string | null = null;
  // Provider chain: Gemini (free tier) → Anthropic API → Claude Code
  // CLI. Whichever returns valid output first wins. The CLI is kept
  // last because (a) it's slow (10s spinup) and (b) it has been
  // observed to fail with NETWORK_NAME_DELETED / pipe errors on
  // Windows, leaving the consensus scrape with 0 extracted picks. The
  // env override (HOOPSNIPER_CLAUDE_BACKEND={cli|api|gemini}) skips
  // earlier providers and pins to one specific backend — useful for
  // debugging or for users who want to consume only their Claude Pro
  // subscription budget.
  if (CLAUDE_BACKEND === "cli") {
    raw = await extractPicksViaCli(text, systemPrompt);
    // FALLBACK on CLI failure — when the env is pinned to "cli" but
    // the subprocess fails (exit 1, timeout, NETWORK_NAME_DELETED on
    // Windows), still try API/Gemini before giving up. Without this
    // fallback, a single transient CLI failure produces 0 picks for
    // the entire scrape — exactly the bug we hit where the scheduler
    // stopped feeding fresh expert picks.
    if (!raw && hasClaudeApiKey()) raw = await extractPicksViaApi(text, systemPrompt);
    if (!raw && hasGeminiApiKey()) raw = await extractPicksViaGemini(text, systemPrompt);
  } else if (CLAUDE_BACKEND === "api") {
    if (!hasClaudeApiKey()) return null;
    raw = await extractPicksViaApi(text, systemPrompt);
    if (!raw) raw = await extractPicksViaCli(text, systemPrompt);
  } else if (CLAUDE_BACKEND === "gemini") {
    if (!hasGeminiApiKey()) return null;
    raw = await extractPicksViaGemini(text, systemPrompt);
    if (!raw && hasClaudeApiKey()) raw = await extractPicksViaApi(text, systemPrompt);
  } else {
    // auto: Gemini → API → CLI.
    if (hasGeminiApiKey()) raw = await extractPicksViaGemini(text, systemPrompt);
    if (!raw && hasClaudeApiKey()) raw = await extractPicksViaApi(text, systemPrompt);
    if (!raw) raw = await extractPicksViaCli(text, systemPrompt);
  }
  if (!raw) return null;

  // Strip code fences if Claude wrapped the array in ```json ... ```.
  const fenced = raw.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  const body = fenced ? fenced[1] : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: ExtractedPick[] = [];
  for (const p of parsed) {
    if (!p || typeof p !== "object") continue;
    const o = p as Record<string, unknown>;
    if (typeof o.playerName !== "string" || o.playerName.length === 0) continue;
    const stat = o.stat;
    if (
      stat !== "points" &&
      stat !== "rebounds" &&
      stat !== "assists" &&
      stat !== "threes" &&
      stat !== "pra"
    ) {
      continue;
    }
    const side = o.side === "over" || o.side === "under" ? o.side : null;
    const line = typeof o.line === "number" && Number.isFinite(o.line) ? o.line : null;
    const confidence =
      typeof o.confidence === "number" && o.confidence >= 0 && o.confidence <= 1
        ? o.confidence
        : 0.5;
    const rationale =
      typeof o.rationale === "string" ? o.rationale.slice(0, 200) : undefined;
    out.push({
      playerName: o.playerName,
      stat,
      side,
      line,
      rationale,
      confidence,
    });
  }
  return out;
}

// ----------------------------------------------------------------------------
// Seen-slice cache
// ----------------------------------------------------------------------------

// Article slices barely change between ticks — a Covers preview or a
// Reddit comment is the same text at 7:00 and at 7:20 — yet every
// tick was re-sending each one to a PAID extraction call. Remembering
// (gameId, sha256(text)) for 12h means an unchanged slice costs one
// extraction per half-day instead of one per tick (~36x fewer calls).
// Any edit to the article produces a new hash and re-extracts
// immediately, so fresh picks still land within one tick. Keyed per
// game because the same slate-wide article yields different picks
// under each game's game-specific system prompt.
const SLICE_SEEN_TTL_MS = 12 * 60 * 60 * 1000;
// Hard cap so a pathological source (infinite-scroll listing, hash-
// busting CDN chrome) can't grow the map without bound. ~90 pages ×
// a few slices × a dozen games is well under this in practice.
const SLICE_SEEN_MAX = 20_000;
const seenSlices = new Map<string, number>(); // key → expiry epoch ms

function sliceSeenKey(gameId: string, text: string): string {
  return `${gameId}:${createHash("sha256").update(text).digest("hex")}`;
}

function isSliceSeen(key: string): boolean {
  const expiry = seenSlices.get(key);
  if (expiry == null) return false;
  if (expiry <= Date.now()) {
    seenSlices.delete(key);
    return false;
  }
  return true;
}

function markSliceSeen(key: string): void {
  const now = Date.now();
  if (seenSlices.size >= SLICE_SEEN_MAX) {
    // Sweep expired entries first; if the map is still full (all
    // fresh), evict oldest-inserted — Map iterates in insertion order.
    for (const [k, expiry] of seenSlices) {
      if (expiry <= now) seenSlices.delete(k);
    }
    let excess = seenSlices.size - SLICE_SEEN_MAX + 1;
    if (excess > 0) {
      for (const k of seenSlices.keys()) {
        seenSlices.delete(k);
        if (--excess <= 0) break;
      }
    }
  }
  seenSlices.set(key, now + SLICE_SEEN_TTL_MS);
}

// ----------------------------------------------------------------------------
// Roster matching
// ----------------------------------------------------------------------------

function canonName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.'"`-]/g, "")
    .trim()
    .toLowerCase();
}

// ----------------------------------------------------------------------------
// Public entry: fetch + extract + persist for a game
// ----------------------------------------------------------------------------

export interface FetchExpertConsensusResult {
  scanned: number; // article slices processed
  picksExtracted: number;
  picksMatched: number; // had a roster match
  picksWritten: number; // successfully upserted
  errors: string[];
  // Per-source breakdown so we can spot which scrapers are silently
  // returning nothing. Without this we'd discover a broken source
  // only by noticing Best Bets coverage drop — too late.
  perSource: Record<string, SourceFetchStat>;
}

export interface SourceFetchStat {
  source: string;
  slices: number; // chunks returned by sliceForRelevance
  picksExtracted: number; // picks Claude pulled from this source's slices
  picksWritten: number; // (gameId, playerId, stat, source) rows upserted
  errorMsg: string | null;
}

// Module-level ring buffer of recent fetch results. Keeps the last
// N (gameId, source, ts, stat) tuples so /api/admin/scraper-health
// can render a recent-history view. Unbounded growth is bounded by
// HEALTH_RING_CAPACITY — oldest entries fall off.
const HEALTH_RING_CAPACITY = 500;
interface SourceHealthEntry {
  ts: number;
  gameId: string;
  source: string;
  slices: number;
  picksExtracted: number;
  picksWritten: number;
  errorMsg: string | null;
}
const sourceHealthRing: SourceHealthEntry[] = [];

function pushSourceHealth(entry: Omit<SourceHealthEntry, "ts">): void {
  sourceHealthRing.push({ ...entry, ts: Date.now() });
  if (sourceHealthRing.length > HEALTH_RING_CAPACITY) {
    sourceHealthRing.splice(0, sourceHealthRing.length - HEALTH_RING_CAPACITY);
  }
}

// Public reader for /api/admin/scraper-health.
export function getRecentSourceHealth(limit = 100): SourceHealthEntry[] {
  // Most recent first.
  return sourceHealthRing.slice(-limit).reverse();
}

// Aggregates the ring into per-source stats over a lookback window.
// Used by the admin endpoint to show "covers.com last 24h: 12 fetches,
// 47 picks written, 0 errors" style summaries.
export function getSourceHealthSummary(lookbackMs = 24 * 60 * 60 * 1000): Array<{
  source: string;
  fetches: number;
  totalSlices: number;
  totalPicksExtracted: number;
  totalPicksWritten: number;
  errors: number;
  recentErrorSamples: string[];
  lastFetchTs: number | null;
}> {
  const cutoff = Date.now() - lookbackMs;
  const bySource = new Map<
    string,
    ReturnType<typeof getSourceHealthSummary>[number] & { recentErrorSamples: string[] }
  >();
  for (const e of sourceHealthRing) {
    if (e.ts < cutoff) continue;
    const cur =
      bySource.get(e.source) ??
      ({
        source: e.source,
        fetches: 0,
        totalSlices: 0,
        totalPicksExtracted: 0,
        totalPicksWritten: 0,
        errors: 0,
        recentErrorSamples: [],
        lastFetchTs: null,
      } as ReturnType<typeof getSourceHealthSummary>[number]);
    cur.fetches++;
    cur.totalSlices += e.slices;
    cur.totalPicksExtracted += e.picksExtracted;
    cur.totalPicksWritten += e.picksWritten;
    if (e.errorMsg) {
      cur.errors++;
      if (cur.recentErrorSamples.length < 3)
        cur.recentErrorSamples.push(e.errorMsg);
    }
    cur.lastFetchTs =
      cur.lastFetchTs == null ? e.ts : Math.max(cur.lastFetchTs, e.ts);
    bySource.set(e.source, cur);
  }
  return [...bySource.values()].sort((a, b) => b.fetches - a.fetches);
}

// 24h-stale source-health check. Runs at the end of each scheduler
// tick. For every registered source (article + structured), checks
// when it last produced a pick written to expert_picks. If >24h ago
// for a source that's still in rotation, logs a single-line warning.
//
// Why: the May 2026 audit found covers.com went silent on 2026-05-05
// and nobody noticed for 5 days because the existing in-memory ring
// buffer resets on container restart and the per-source counts in
// `getSourceHealthSummary` only show what fired RECENTLY, not what
// went MISSING. This check uses the DB (persistent), compares the
// last-seen timestamp against the registered-source list, and yells
// loudly when a source rots silently. One log line per stale source
// per tick — cheap to monitor in Vercel/Azure logs.
//
// Returns the warnings as an array so callers (e.g. /api/admin/scraper-
// health) can surface them in a UI panel.
export async function checkStaleSources(
  prisma: PrismaClient,
  staleAfterMs = 24 * 60 * 60 * 1000,
): Promise<Array<{ source: string; lastSeenAt: Date | null; staleHours: number | null }>> {
  // All sources currently registered for fetch attempts. Cull from
  // SOURCES / STRUCTURED_SOURCES to remove from the watchlist.
  const registeredSources = [
    ...SOURCES.map((s) => s.label),
    ...STRUCTURED_SOURCES.map((s) => s.label),
  ];
  // Pull the most-recent fetchedAt per source from expert_picks. Only
  // counts fetches that PRODUCED a pick (writing rows to expert_picks);
  // a source that fetched but extracted 0 picks for 24h is functionally
  // dead even if the cron is still hitting it.
  const recentBySource = await prisma.expertPick.groupBy({
    by: ["source"],
    _max: { fetchedAt: true },
    where: { source: { in: registeredSources } },
  });
  const lastSeenMap = new Map<string, Date | null>();
  for (const row of recentBySource) {
    lastSeenMap.set(row.source, row._max.fetchedAt);
  }
  const cutoff = Date.now() - staleAfterMs;
  const stale: Array<{
    source: string;
    lastSeenAt: Date | null;
    staleHours: number | null;
  }> = [];
  for (const source of registeredSources) {
    const lastSeen = lastSeenMap.get(source) ?? null;
    if (lastSeen == null) {
      // Source has NEVER produced a pick. Either freshly added (give
      // it a tick or two before alerting) or fundamentally broken
      // (paywalled, JS-hydrated, etc). Either way, it's stale.
      stale.push({ source, lastSeenAt: null, staleHours: null });
      continue;
    }
    if (lastSeen.getTime() < cutoff) {
      const staleHours = (Date.now() - lastSeen.getTime()) / (60 * 60 * 1000);
      stale.push({
        source,
        lastSeenAt: lastSeen,
        staleHours: Math.round(staleHours * 10) / 10,
      });
    }
  }
  // Single-line warning per stale source — easy to grep / alert on.
  for (const s of stale) {
    const tail =
      s.lastSeenAt == null
        ? "NEVER produced a pick (configured but inactive)"
        : `last seen ${s.staleHours}h ago (${s.lastSeenAt.toISOString()})`;
    // eslint-disable-next-line no-console
    console.warn(`[expertConsensus][stale-source] ${s.source}: ${tail}`);
  }
  return stale;
}

// One-shot heal for the duplicate rows the old NULL-playerId upsert
// left behind (the `playerId: ""` lookup never matched a NULL row, so
// every 20-min tick re-inserted the same unmatched picks). Keeps the
// NEWEST row per (gameId, playerNameRaw, stat, source) and deletes
// the rest. Idempotent — a healthy table is a no-op — so it's safe to
// run on every process start; called from the consensus scheduler's
// startup path so prod data heals on deploy without a manual script.
export async function cleanupUnmatchedExpertPickDuplicates(
  prisma: PrismaClient,
): Promise<number> {
  const rows = await prisma.expertPick.findMany({
    where: { playerId: null },
    select: {
      id: true,
      gameId: true,
      playerNameRaw: true,
      stat: true,
      source: true,
    },
    // Newest first so the first row seen per natural key is the keeper.
    orderBy: { fetchedAt: "desc" },
  });
  const kept = new Set<string>();
  const doomed: string[] = [];
  for (const r of rows) {
    const key = `${r.gameId}::${r.playerNameRaw}::${r.stat}::${r.source}`;
    if (kept.has(key)) doomed.push(r.id);
    else kept.add(key);
  }
  // Chunked deletes keep the IN-list parameter count sane even after
  // months of duplicate accumulation.
  for (let i = 0; i < doomed.length; i += 1000) {
    await prisma.expertPick.deleteMany({
      where: { id: { in: doomed.slice(i, i + 1000) } },
    });
  }
  return doomed.length;
}

export async function fetchExpertConsensus(
  prisma: PrismaClient,
  gameId: string,
): Promise<FetchExpertConsensusResult> {
  const result: FetchExpertConsensusResult = {
    scanned: 0,
    picksExtracted: 0,
    picksMatched: 0,
    picksWritten: 0,
    errors: [],
    perSource: {},
  };
  // We need EITHER the API key OR the local CLI logged in. The
  // extractor handles the path selection internally; we just verify at
  // least one of them looks reachable here so we can fail fast with a
  // helpful error instead of running through 50 Reddit comments only
  // to dump them all.
  if (!hasClaudeApiKey() && CLAUDE_BACKEND !== "cli" && CLAUDE_BACKEND !== "auto") {
    result.errors.push("No Claude auth configured (set ANTHROPIC_API_KEY or HOOPSNIPER_CLAUDE_BACKEND=cli)");
    return result;
  }
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: { homeTeam: true, awayTeam: true },
  });
  if (!game) {
    result.errors.push(`game ${gameId} not found`);
    return result;
  }
  // Pull both rosters so we can resolve names from articles.
  const players = await prisma.player.findMany({
    where: { teamId: { in: [game.homeTeamId, game.awayTeamId] } },
    select: { id: true, firstName: true, lastName: true },
  });
  const nameToPlayerId = new Map<string, string>();
  // First pass: full name + last-name. We add abbreviated forms in a
  // second pass so we can detect ambiguity (e.g., on a roster with
  // both "Josh Smith" and "Jalen Smith", we should NOT map "j smith"
  // to either — it would be a coin-flip resolution).
  for (const p of players) {
    nameToPlayerId.set(canonName(`${p.firstName} ${p.lastName}`), p.id);
    nameToPlayerId.set(canonName(p.lastName), p.id);
  }
  // Second pass: build "F. LastName" → set-of-playerIds, then add an
  // entry only when it's unique. This recovers picks scraped as
  // "L. James", "A. Sengun", "J. Tatum" etc. — articles use first-
  // initial form constantly and the previous resolver was missing all
  // of them (~74% of scraped picks had null playerId before this fix).
  const abbrevToPlayerIds = new Map<string, Set<string>>();
  for (const p of players) {
    const initial = (p.firstName ?? "").trim()[0] ?? "";
    if (!initial) continue;
    const abbrev = canonName(`${initial} ${p.lastName}`);
    if (!abbrevToPlayerIds.has(abbrev)) abbrevToPlayerIds.set(abbrev, new Set());
    abbrevToPlayerIds.get(abbrev)!.add(p.id);
  }
  for (const [abbrev, ids] of abbrevToPlayerIds) {
    if (ids.size === 1) nameToPlayerId.set(abbrev, [...ids][0]);
    // Skip ambiguous abbreviations — better to lose a pick than
    // attribute it to the wrong player.
  }
  const playerNames = players.map((p) => `${p.firstName} ${p.lastName}`);

  // Fetch slices in parallel; per-source failures don't sink the run.
  // Each source's result + error is captured into result.perSource so
  // /api/admin/scraper-health can show which scrapers are silently
  // returning nothing.
  const perSourceSlices = await Promise.all(
    SOURCES.map(async (s): Promise<{ source: string; slices: ArticleSlice[]; errorMsg: string | null }> => {
      try {
        const sliceList = await s.fetch({
          gameDate: game.date,
          homeAbbr: game.homeTeam.abbreviation,
          awayAbbr: game.awayTeam.abbreviation,
          playerNames,
        });
        return { source: s.label, slices: sliceList, errorMsg: null };
      } catch (e) {
        const errorMsg = (e as Error).message;
        result.errors.push(`${s.label}: ${errorMsg}`);
        return { source: s.label, slices: [], errorMsg };
      }
    }),
  );
  // Initialize per-source stats from the fetch step. picksExtracted
  // and picksWritten get filled in below.
  for (const r of perSourceSlices) {
    result.perSource[r.source] = {
      source: r.source,
      slices: r.slices.length,
      picksExtracted: 0,
      picksWritten: 0,
      errorMsg: r.errorMsg,
    };
  }
  const slices = perSourceSlices.flatMap((r) => r.slices);
  result.scanned = slices.length;

  // Build the game-specific system prompt ONCE per refresh. Every
  // extraction call uses the same prompt — Claude Code prompt caching
  // makes subsequent calls dramatically cheaper because the bulky
  // system prompt is reused.
  const systemPrompt = buildExtractSystemPrompt({
    homeAbbr: game.homeTeam.abbreviation,
    homeName: game.homeTeam.name,
    awayAbbr: game.awayTeam.abbreviation,
    awayName: game.awayTeam.name,
    gameDateIso: game.date.toISOString(),
  });

  // Extract picks from each slice. Sequential (not parallel) — Anthropic
  // rate limits free-tier accounts and we'd rather be slow than 429.
  // Slices already extracted for this game within the seen-cache TTL
  // are skipped — their picks are in expert_picks from the earlier
  // tick and re-extracting identical text just re-produces them.
  const allPicks: Array<{ pick: ExtractedPick; source: string; sourceUrl: string | null }> = [];
  for (const sl of slices) {
    const seenKey = sliceSeenKey(gameId, sl.text);
    if (isSliceSeen(seenKey)) continue;
    const picks = await extractPicks(sl.text, systemPrompt);
    // null = every provider failed — leave the slice unmarked so the
    // next tick retries it once the provider recovers.
    if (picks == null) continue;
    markSliceSeen(seenKey);
    for (const p of picks) {
      allPicks.push({ pick: p, source: sl.source, sourceUrl: sl.sourceUrl });
    }
    // Increment per-source picksExtracted as we go. The source label
    // on a slice is whatever the fetcher set — match it against
    // result.perSource which is keyed by SOURCES[*].label.
    const stat = result.perSource[sl.source];
    if (stat) stat.picksExtracted += picks.length;
  }
  // Structured-source picks (BettingPros etc.) — pulled from JSON
  // embedded in the page response, no Claude needed. Run in parallel
  // since each is a single HTTP fetch + JSON.parse (fast).
  await Promise.all(
    STRUCTURED_SOURCES.map(async (s) => {
      // Pre-allocate a perSource slot so a fetch failure shows up in
      // the health endpoint rather than vanishing.
      result.perSource[s.label] = result.perSource[s.label] ?? {
        source: s.label,
        slices: 0,
        picksExtracted: 0,
        picksWritten: 0,
        errorMsg: null,
      };
      try {
        const picksFromSource = await s.fetchPicks({
          gameDate: game.date,
          homeAbbr: game.homeTeam.abbreviation,
          awayAbbr: game.awayTeam.abbreviation,
          playerNames,
        });
        // Treat each pick as one "slice" for the health metric so
        // operator can see 0-yield → "we got HTML but no pick records
        // matched our team filter or market whitelist".
        result.perSource[s.label].slices = picksFromSource.length;
        result.perSource[s.label].picksExtracted = picksFromSource.length;
        for (const { pick, sourceUrl } of picksFromSource) {
          allPicks.push({ pick, source: s.label, sourceUrl });
        }
      } catch (e) {
        const errorMsg = (e as Error).message;
        result.perSource[s.label].errorMsg = errorMsg;
        result.errors.push(`${s.label}: ${errorMsg}`);
      }
    }),
  );
  result.picksExtracted = allPicks.length;

  // Match to roster + upsert. Dedupe per source: if a single Reddit
  // commenter mentioned the same pick twice, only keep the first
  // (our unique key is gameId/playerId/stat/source).
  for (const { pick, source, sourceUrl } of allPicks) {
    const playerId = nameToPlayerId.get(canonName(pick.playerName)) ?? null;
    if (playerId) result.picksMatched++;
    const playerNameRaw = pick.playerName.slice(0, 120);
    const updateData = {
      side: pick.side,
      line: pick.line,
      rationale: pick.rationale ?? null,
      extractionConfidence: pick.confidence,
      sourceUrl,
      fetchedAt: new Date(),
    };
    const createData = {
      gameId,
      playerId,
      playerNameRaw,
      stat: pick.stat,
      side: pick.side,
      line: pick.line,
      source,
      sourceUrl,
      extractionConfidence: pick.confidence,
      rationale: pick.rationale ?? null,
    };
    try {
      if (playerId) {
        await prisma.expertPick.upsert({
          where: {
            uniq_expert_pick: {
              gameId,
              playerId,
              stat: pick.stat,
              source,
            },
          },
          update: updateData,
          create: createData,
        });
      } else {
        // Unmatched picks store playerId NULL, and SQL NULL never
        // equals NULL — so the compound-unique upsert above can't
        // find them (the old `playerId: ""` lookup matched nothing
        // and inserted a fresh duplicate row every tick). Emulate
        // the upsert by hand, keyed on the raw name instead.
        const existing = await prisma.expertPick.findFirst({
          where: {
            gameId,
            playerId: null,
            stat: pick.stat,
            source,
            playerNameRaw,
          },
          select: { id: true },
        });
        if (existing) {
          await prisma.expertPick.update({
            where: { id: existing.id },
            data: updateData,
          });
        } else {
          await prisma.expertPick.create({ data: createData });
        }
      }
      result.picksWritten++;
      const stat = result.perSource[source];
      if (stat) stat.picksWritten++;
    } catch (e) {
      result.errors.push(
        `upsert ${pick.playerName} ${pick.stat}: ${(e as Error).message}`,
      );
    }
  }

  // Emit per-source health entries to the ring buffer so the admin
  // endpoint can show recent activity. One ring entry per (source,
  // game) per fetch — a 6-game slate with 7 sources gives 42 entries
  // per scheduler tick, well within HEALTH_RING_CAPACITY.
  for (const stat of Object.values(result.perSource)) {
    pushSourceHealth({
      gameId,
      source: stat.source,
      slices: stat.slices,
      picksExtracted: stat.picksExtracted,
      picksWritten: stat.picksWritten,
      errorMsg: stat.errorMsg,
    });
  }
  return result;
}

// ----------------------------------------------------------------------------
// Aggregator: load expert agreement per (player, stat) for a game
// ----------------------------------------------------------------------------

export interface ExpertAgreement {
  // Number of independent expert sources that took the SAME side as the
  // model. Higher = more cross-source agreement.
  agreeCount: number;
  // Sources that took the OPPOSITE side. Higher = experts disagree.
  disagreeCount: number;
  // Sum of confidences on the agreeing side (cap at agreeCount). Useful
  // for tie-breaking when two players have the same agreeCount.
  agreeConfidence: number;
  // Most-common rationale snippet on the agreeing side, for display.
  topRationale: string | null;
}

export type ExpertAgreementMap = Map<string, Map<ExpertPickStat, ExpertAgreement>>;

export async function loadExpertAgreement(
  prisma: PrismaClient,
  gameId: string,
): Promise<ExpertAgreementMap> {
  const out: ExpertAgreementMap = new Map();
  const rows = await prisma.expertPick.findMany({
    where: { gameId, playerId: { not: null }, side: { not: null } },
  });
  // Group by (playerId, stat).
  type RowsByKey = Map<string, typeof rows>;
  const byKey: RowsByKey = new Map();
  for (const r of rows) {
    if (!r.playerId) continue;
    const key = `${r.playerId}::${r.stat}`;
    const arr = byKey.get(key) ?? [];
    arr.push(r);
    byKey.set(key, arr);
  }
  for (const [key, group] of byKey) {
    const [playerId, stat] = key.split("::");
    // Within a (playerId, stat), an expert source can only contribute
    // one row (uniq constraint), but if the same source took different
    // sides over time we'd see one row representing "the latest take."
    // Count the distinct sources on each side.
    const overSources = new Set<string>();
    const underSources = new Set<string>();
    let overConf = 0;
    let underConf = 0;
    let topRationale: { text: string; conf: number; side: "over" | "under" } | null = null;
    for (const r of group) {
      if (r.side === "over") {
        overSources.add(r.source);
        overConf += r.extractionConfidence ?? 0.5;
        if (r.rationale && (!topRationale || (r.extractionConfidence ?? 0) > topRationale.conf)) {
          topRationale = {
            text: r.rationale,
            conf: r.extractionConfidence ?? 0.5,
            side: "over",
          };
        }
      } else if (r.side === "under") {
        underSources.add(r.source);
        underConf += r.extractionConfidence ?? 0.5;
        if (r.rationale && (!topRationale || (r.extractionConfidence ?? 0) > topRationale.conf)) {
          topRationale = {
            text: r.rationale,
            conf: r.extractionConfidence ?? 0.5,
            side: "under",
          };
        }
      }
    }
    // We don't know the model's side here — caller decides which "side"
    // is "agree". Store both directions; caller picks based on its
    // model leaning.
    const agreement: ExpertAgreement = {
      // Caller fills these in based on its leaning. We pre-populate
      // with OVER as agree by convention; loadExpertAgreement returns
      // the raw counts and the caller picks the right side.
      agreeCount: overSources.size,
      disagreeCount: underSources.size,
      agreeConfidence: overConf,
      topRationale: topRationale?.text ?? null,
    };
    // Stash both directions in a custom shape: agree/disagree are per
    // OVER assumption; the caller flips them when the model leans
    // under. Encoded by an extra `_underData` field that the consumer
    // can detect — easier than introducing a new container type for
    // this internal-only helper.
    (agreement as unknown as { _underData: { agreeCount: number; disagreeCount: number; agreeConfidence: number } })._underData = {
      agreeCount: underSources.size,
      disagreeCount: overSources.size,
      agreeConfidence: underConf,
    };
    let inner = out.get(playerId);
    if (!inner) {
      inner = new Map();
      out.set(playerId, inner);
    }
    inner.set(stat as ExpertPickStat, agreement);
  }
  return out;
}

// Resolve the agreement counts FROM the model's leaning. Flips the
// over/under interpretation when the model leans under so callers can
// just ask "how many experts agree with us?" without doing the flip
// themselves.
export function agreementForLeaning(
  agg: ExpertAgreement | undefined,
  modelLeaning: "over" | "under" | "neutral",
): ExpertAgreement | null {
  if (!agg) return null;
  if (modelLeaning === "neutral") return null;
  if (modelLeaning === "over") {
    return {
      agreeCount: agg.agreeCount,
      disagreeCount: agg.disagreeCount,
      agreeConfidence: agg.agreeConfidence,
      topRationale: agg.topRationale,
    };
  }
  // Flip under-side data.
  const under = (agg as unknown as { _underData?: { agreeCount: number; disagreeCount: number; agreeConfidence: number } })._underData;
  if (!under) return null;
  return {
    agreeCount: under.agreeCount,
    disagreeCount: under.disagreeCount,
    agreeConfidence: under.agreeConfidence,
    topRationale: agg.topRationale,
  };
}
