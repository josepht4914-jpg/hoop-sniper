// Sportsbook line fetcher — pulls projections from PrizePicks (free, no key)
// and (optionally) DraftKings/FanDuel/BetMGM via The Odds API (free tier
// with a key in env: ODDS_API_KEY).
//
// Public APIs we hit:
//   PrizePicks:    https://api.prizepicks.com/projections?league_id=7
//                  (league_id 7 = NBA. Returns JSON:API with projections +
//                   included player records. No auth.)
//   The Odds API:  https://api.the-odds-api.com/v4/sports/basketball_nba/odds
//                  Free tier: 500 req/month, includes spread/total/h2h.
//
// All results are normalized into a shared `BookLine` shape so the frontend
// doesn't have to care which book a line came from.

import prisma from "../../db";

const PRIZEPICKS_URL =
  "https://api.prizepicks.com/projections?league_id=7&per_page=250&single_stat=true";
// Underdog Fantasy's mobile-app backend. NBA = sport_id 6 in their schema
// (subject to occasional renumbering — `over_under_lines` accepts either
// sport_id or no filter; we filter client-side by sport_id="NBA" on the
// embedded player records as a backstop).
const UNDERDOG_URL =
  "https://api.underdogfantasy.com/beta/v6/over_under_lines";
const ODDS_API_BASE =
  "https://api.the-odds-api.com/v4/sports/basketball_nba/odds";
// DraftKings/FanDuel scraping has been consistently blocked by Cloudflare
// for server-side requests regardless of headers, host rotation, or
// timing. We've kept the DraftKings fetcher as a best-effort attempt in
// case Cloudflare relaxes for a particular endpoint, but realistically
// player props from free sources are not viable from a backend.
//
// For reliable player props, the user needs:
//   - The Odds API "Player Props" tier ($35/mo at the time of writing),
//     enabled by setting ODDS_API_PLAYER_PROPS=1 in env (used below).
//   - Or PrizePicks unblocked (works sporadically).
//
// We surface clear errors when scraping fails so the UI can hide the
// player-props section gracefully rather than show "no leans found"
// which would imply we tried and got data.
const DRAFTKINGS_HOST = "https://sportsbook.draftkings.com";
const DK_PATH =
  "/sites/US-SB/api/v5/eventgroups/42648/categories/583?format=json";

// Fetch with a timeout — PrizePicks especially likes to hang on bot UAs.
// Returns null on timeout/network error so the aggregator can move on.
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export type Market =
  | "spread"
  | "total"
  | "h2h"
  // Single-stat player markets — directly projected by the model.
  | "player_points"
  | "player_rebounds"
  | "player_assists"
  | "player_threes"
  // Single-stat player markets we CAPTURE but don't currently project
  // (model has no projection to compare). Stored anyway so users can
  // see the full set of bettable lines for each player. Admin grading
  // skips these (no model side to grade against).
  | "player_steals"
  | "player_blocks"
  | "player_turnovers"
  | "player_stocks" // steals + blocks (combo offered by Underdog/PrizePicks)
  | "player_free_throws_made"
  | "player_fantasy_score"
  // Combo markets — point totals across multiple stats.
  | "player_pra" // points + rebounds + assists (PROJECTED)
  | "player_pts_rebs"
  | "player_pts_asts"
  | "player_rebs_asts"
  // Yes/no specials.
  | "player_double_double"
  | "player_triple_double"
  | "player_first_basket";

export interface BookLine {
  book: string; // "PrizePicks" | "DraftKings" | etc.
  market: Market;
  // For team markets (spread/total/h2h):
  team?: string; // abbreviation, only for spread/h2h
  line?: number; // numeric line (spread points, total points, prop line)
  side?: "over" | "under" | "home" | "away"; // for h2h, "home" wins or "away" wins
  // For player markets:
  playerId?: string; // our internal player ID (matched from name)
  playerName?: string; // raw name from book
  playerTeam?: string; // abbreviation if known
  // Standard vs alternate line flag. PrizePicks/DK/FanDuel offer "alt" lines
  // (different points with skewed odds — e.g. over 9.5 at +400). We only
  // want the main/standard line for comparison; alternates would skew the
  // best-value picker. True = alternate, false/undefined = standard.
  isAlternate?: boolean;
  // American odds (e.g. -115) when the book provides them. Used to detect
  // alternate lines: standard lines are usually within −130 to +110.
  oddsAmerican?: number;
  // Generic metadata:
  fetchedAt: string;
  raw?: unknown; // original payload, debugging
  // Game scope tag (May 2026 audit fix). For markets that don't have
  // a per-team field (e.g. total) but came from a slate-wide source
  // (SGO returns ALL events in one fetch), this tags the line with
  // BOTH team abbreviations of its source event so the per-game
  // caller can filter cleanly. Format: "AAA|BBB" sorted alphabetically.
  // Empty/undefined for sources that already filter per-game upstream
  // (Underdog, OddsAPI, etc.).
  gameTag?: string;
}

// Build a sorted "AAA|BBB" tag from two team abbreviations. Used by
// SGO ingest to mark which slate-wide event a line came from.
// Normalizes to uppercase to defend against case drift between SGO
// (`names.short` is conventionally uppercase but not schema-enforced)
// and Prisma `Team.abbreviation`.
export function gameTagFor(home: string | undefined, away: string | undefined): string | undefined {
  if (!home || !away) return undefined;
  return [home.toUpperCase(), away.toUpperCase()].sort().join("|");
}

export interface GameLines {
  gameId: string;
  homeTeam: string; // abbreviation
  awayTeam: string;
  spread: BookLine[];
  total: BookLine[];
  h2h: BookLine[];
  playerProps: Record<string, BookLine[]>; // playerId → lines (potentially across multiple stats/books)
  fetchedAt: string;
  errors: string[]; // per-source error notes (so we can show partial data)
}

// ----------------------------------------------------------------------------
// PrizePicks
// ----------------------------------------------------------------------------

interface PrizePicksProjection {
  type: "projection";
  id: string;
  attributes: {
    stat_type: string; // "Points", "Rebounds", "Assists", "Pts+Rebs+Asts", ...
    line_score: number;
    description?: string; // often "vs LAL" — opponent abbrev
    is_promo?: boolean;
    odds_type?: string; // "standard" | "demon" | "goblin"
    flash_sale_line_score?: number | null;
  };
  relationships: {
    new_player?: { data?: { id: string } };
  };
}

interface PrizePicksPlayer {
  type: "new_player";
  id: string;
  attributes: {
    name: string;
    team?: string; // abbreviation
    league?: string;
    position?: string;
  };
}

interface PrizePicksResponse {
  data: PrizePicksProjection[];
  included?: Array<PrizePicksPlayer | { type: string; id: string; attributes: unknown }>;
}

const PP_STAT_TO_MARKET: Record<string, Market> = {
  Points: "player_points",
  Rebounds: "player_rebounds",
  Assists: "player_assists",
  "3-PT Made": "player_threes",
  "3-Pointers Made": "player_threes",
  "Pts+Rebs+Asts": "player_pra",
};

// Cloudflare on PrizePicks intermittently 403s server-side traffic. Once
// blocked, every subsequent request in a short window will get the same
// response — there's no point hammering. We back off for an hour and
// surface a single calm error sentinel that the frontend can translate.
const PRIZEPICKS_BLOCK_MS = 60 * 60 * 1000;
let prizepicksBlockedUntil = 0;
function isPrizepicksBlocked(): boolean {
  return Date.now() < prizepicksBlockedUntil;
}
function blockPrizepicks(): void {
  prizepicksBlockedUntil = Date.now() + PRIZEPICKS_BLOCK_MS;
}
// Fix (May 2026 review): the prior implementation never cleared
// `prizepicksBlockedUntil` on a successful response. A transient
// Cloudflare 403 followed by recovery within minutes still locked
// PrizePicks out for the full hour. Mirror Underdog's `resetUnderdogBlock`
// pattern: clear the breaker as soon as a 200 response materializes.
function resetPrizepicksBlock(): void {
  prizepicksBlockedUntil = 0;
}

export async function fetchPrizePicksNba(opts: { fetchImpl?: typeof fetch } = {}): Promise<{
  lines: BookLine[];
  errors: string[];
}> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  if (isPrizepicksBlocked()) {
    return { lines: [], errors: ["prizepicks_blocked"] };
  }
  // PrizePicks Cloudflare frequently rate-limits or hangs server requests.
  // Hard-cap at 5 seconds and fail fast — the page should never block on
  // them. DraftKings provides a fallback for player props.
  const res = await fetchWithTimeout(
    PRIZEPICKS_URL,
    {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "application/json",
      },
    },
    5_000,
    fetchImpl,
  );
  if (!res) {
    blockPrizepicks();
    errors.push("prizepicks_blocked");
    return { lines: [], errors };
  }
  try {
    if (!res.ok) {
      // Any 4xx from PrizePicks usually means Cloudflare is blocking us;
      // back off so we stop spamming the upstream.
      if (res.status >= 400 && res.status < 500) {
        blockPrizepicks();
        errors.push("prizepicks_blocked");
        return { lines: [], errors };
      }
      errors.push(`PrizePicks ${res.status}: ${res.statusText}`);
      return { lines: [], errors };
    }
    // Successful 200 → clear the breaker so a transient earlier
    // Cloudflare block doesn't persist for the full hour.
    resetPrizepicksBlock();
    const json = (await res.json()) as PrizePicksResponse;
    const playerById = new Map<string, PrizePicksPlayer>();
    for (const inc of json.included ?? []) {
      if (inc.type === "new_player") playerById.set(inc.id, inc as PrizePicksPlayer);
    }
    const lines: BookLine[] = [];
    const fetchedAt = new Date().toISOString();
    for (const p of json.data) {
      const market = PP_STAT_TO_MARKET[p.attributes.stat_type];
      if (!market) continue; // skip combo / specialty stats we don't model
      const playerRel = p.relationships.new_player?.data?.id;
      const player = playerRel ? playerById.get(playerRel) : null;
      if (!player) continue;
      // Flag alt-style PrizePicks projections so the frontend can filter
      // them out when comparing to "standard" book lines:
      //   - demon/goblin picks (skewed line vs payout)
      //   - flash-sale lines (temporary boosted odds)
      //   - is_promo specials
      const oddsType = (p.attributes.odds_type ?? "standard").toLowerCase();
      const isAlternate =
        oddsType !== "standard" ||
        p.attributes.flash_sale_line_score != null ||
        p.attributes.is_promo === true;
      lines.push({
        book: "PrizePicks",
        market,
        line: p.attributes.line_score,
        playerName: player.attributes.name,
        playerTeam: player.attributes.team,
        isAlternate,
        fetchedAt,
        raw: {
          ppId: p.id,
          statType: p.attributes.stat_type,
          oddsType,
          description: p.attributes.description,
        },
      });
    }
    return { lines, errors };
  } catch (err) {
    errors.push(`PrizePicks fetch error: ${(err as Error).message}`);
    return { lines: [], errors };
  }
}

// ----------------------------------------------------------------------------
// Underdog Fantasy
//
// Underdog's mobile/web frontend hits api.underdogfantasy.com directly.
// `/beta/v6/over_under_lines` returns the full slate of "Higher / Lower"
// player props across all sports — we filter to NBA client-side. The
// response shape follows their domain model: `over_under_lines` rows
// reference `over_under` titles, which reference `appearances` (a
// player-in-a-match), which reference `players`. We rebuild the join
// in JS so the output looks like our standard BookLine shape.
//
// Why Underdog: PrizePicks's Cloudflare blocks server-side requests
// almost daily; Underdog's surface has been more stable. Skip rate is
// low and the data shape is similar enough that the rest of the
// aggregator doesn't have to know the difference.
// ----------------------------------------------------------------------------

interface UnderdogPlayer {
  id: string;
  first_name?: string;
  last_name?: string;
  sport_id?: string; // "NBA" for the slate we want
  team_id?: string;
}
interface UnderdogAppearance {
  id: string;
  player_id?: string;
  match_id?: string;
}
interface UnderdogTeam {
  id: string;
  abbr?: string;
}
interface UnderdogOverUnder {
  id: string;
  appearance_stat?: { stat: string; appearance_id?: string };
}
interface UnderdogOverUnderLine {
  id: string;
  stat_value: string | number;
  status?: string; // active | suspended
  over_under?: UnderdogOverUnder;
  options?: Array<{ id: string; choice?: string; payout_multiplier?: string | number }>;
}
interface UnderdogResponse {
  over_under_lines?: UnderdogOverUnderLine[];
  appearances?: UnderdogAppearance[];
  players?: UnderdogPlayer[];
  teams?: UnderdogTeam[];
}

// Underdog's stat names → our market keys. They use lowercased plain
// nouns like "points" and "made_threes" / "three_pointers_made"; we
// accept several variants because the field has changed naming a few
// times over the years.
//
// Expanded May 2026 to capture EVERY stat type Underdog publishes,
// not just the 5 the model projects. Even uncovered-by-model stats
// (steals, blocks, fantasy_points, combo markets) get captured into
// the lines layer so the UI can show the full slate of bettable
// numbers per player. Admin grading still operates only on stats
// the model projects (points/rebounds/assists/threes/pra), but the
// underlying line data is all available.
const UD_STAT_TO_MARKET: Record<string, Market> = {
  // Core single stats (projected)
  points: "player_points",
  rebounds: "player_rebounds",
  assists: "player_assists",
  three_points_made: "player_threes",
  three_pointers_made: "player_threes",
  made_threes: "player_threes",
  threes_made: "player_threes",
  // PRA (projected)
  pts_rebs_asts: "player_pra",
  points_rebounds_assists: "player_pra",
  pra: "player_pra",
  // Single stats (captured, not projected)
  steals: "player_steals",
  blocks: "player_blocks",
  turnovers: "player_turnovers",
  stocks: "player_stocks",
  steals_blocks: "player_stocks",
  blocks_steals: "player_stocks",
  free_throws_made: "player_free_throws_made",
  freethrows_made: "player_free_throws_made",
  fantasy_points: "player_fantasy_score",
  fantasy_score: "player_fantasy_score",
  // Combo markets (captured, not projected)
  points_rebounds: "player_pts_rebs",
  pts_rebs: "player_pts_rebs",
  points_assists: "player_pts_asts",
  pts_asts: "player_pts_asts",
  rebounds_assists: "player_rebs_asts",
  rebs_asts: "player_rebs_asts",
  // Yes/no specials
  double_double: "player_double_double",
  triple_double: "player_triple_double",
  first_basket: "player_first_basket",
  first_field_goal: "player_first_basket",
};

// Underdog backoff. Originally a flat 1-hour cool-off on any 4xx
// — way too aggressive. Underdog's transient blocks usually clear
// within seconds (rate-limit) or a couple minutes (CDN hiccup); a
// 60-min blanket lockout was making the source LOOK permanently
// dead even though it was healthy 95% of the time.
//
// New behavior: exponential backoff starting at 60s, doubling on
// each consecutive failure, capped at 15 min. Reset to 0 on the
// first successful response. So:
//   1st fail → block 60s
//   2nd consecutive fail → block 2m
//   3rd → 4m
//   4th+ → 15m (cap)
//   Any success → reset to 60s base
const UNDERDOG_MIN_BLOCK_MS = 60 * 1000;
const UNDERDOG_MAX_BLOCK_MS = 15 * 60 * 1000;
let underdogBlockedUntil = 0;
let underdogConsecutiveFails = 0;
function isUnderdogBlocked(): boolean {
  return Date.now() < underdogBlockedUntil;
}
function blockUnderdog(): void {
  underdogConsecutiveFails++;
  // Exponential: 60s × 2^(fails-1), capped at 15m.
  const ms = Math.min(
    UNDERDOG_MAX_BLOCK_MS,
    UNDERDOG_MIN_BLOCK_MS * Math.pow(2, underdogConsecutiveFails - 1),
  );
  underdogBlockedUntil = Date.now() + ms;
}
function resetUnderdogBlock(): void {
  underdogConsecutiveFails = 0;
  underdogBlockedUntil = 0;
}

// Two caches:
//
//   underdogCache (FRESH, 60s TTL): the standard positive cache. Within
//   60s of a successful fetch, we serve from memory — protects against
//   request fan-out when the upcoming-games page pre-warms then the
//   user clicks through several games.
//
//   underdogLastGood (STALE-WHILE-ERROR, 30 min TTL): a SEPARATE long-
//   lived snapshot of the most recent SUCCESSFUL fetch. When the live
//   request fails (rate-limit, timeout, 4xx-blocked), we fall back to
//   this snapshot rather than returning empty lines. May 2026 fix —
//   prior behavior left users staring at "no picks" the entire time
//   the circuit-breaker held the block, even though we had a perfectly
//   serviceable slate from 2 minutes ago. The stale flag lets callers
//   surface "lines may be slightly stale" if they care; for projection
//   the difference between a 60-second-old line and a 4-minute-old line
//   is rarely material.
//
// Positive cache for the Underdog slate. The endpoint returns the full
// NBA slate in one call; if multiple games get analyzed in quick
// succession (e.g., the upcoming-games page pre-warms then the user
// clicks through several games), they should share one response
// rather than each issuing a fresh HTTP request. 60s TTL is short
// enough that line moves still flow through within the user's normal
// click cadence.
const UNDERDOG_CACHE_MS = 60 * 1000;
let underdogCache: { lines: BookLine[]; errors: string[]; fetchedAt: number } | null = null;
// Stale-while-error fallback. Refreshed on every successful fetch.
// Served when the fresh path fails AND a recent good snapshot exists.
// 30 min TTL — anything older isn't worth showing as "lines"; the user
// is better off knowing the slate isn't published yet.
const UNDERDOG_STALE_MAX_AGE_MS = 30 * 60 * 1000;
let underdogLastGood: { lines: BookLine[]; fetchedAt: number } | null = null;
let underdogInflight: Promise<{ lines: BookLine[]; errors: string[] }> | null = null;

export async function fetchUnderdogNba(opts: {
  fetchImpl?: typeof fetch;
  // Bypass the positive cache. Used by pre-warm callers that want to
  // force a fresh slate read regardless of the last fetch's age.
  forceRefresh?: boolean;
} = {}): Promise<{
  lines: BookLine[];
  errors: string[];
}> {
  const now = Date.now();
  if (
    !opts.forceRefresh &&
    underdogCache &&
    now - underdogCache.fetchedAt < UNDERDOG_CACHE_MS
  ) {
    return { lines: underdogCache.lines, errors: underdogCache.errors };
  }
  // Coalesce concurrent callers onto a single in-flight fetch so a
  // burst of analyze calls doesn't fan out into N parallel HTTP
  // requests against Underdog.
  if (underdogInflight) return underdogInflight;
  underdogInflight = doFetchUnderdog(opts).finally(() => {
    underdogInflight = null;
  });
  return underdogInflight;
}

// Helper: serve the stale-while-error snapshot when a live fetch fails.
// Returns null if no usable stale snapshot exists. Logs the fall-through
// so we can monitor how often the circuit-breaker actually saves picks.
function serveStaleUnderdog(reason: string): {
  lines: BookLine[];
  errors: string[];
} | null {
  if (!underdogLastGood) return null;
  const ageMs = Date.now() - underdogLastGood.fetchedAt;
  if (ageMs > UNDERDOG_STALE_MAX_AGE_MS) return null;
  // eslint-disable-next-line no-console
  console.warn(
    `[underdog] live fetch failed (${reason}); serving stale snapshot ${Math.round(ageMs / 1000)}s old (${underdogLastGood.lines.length} lines)`,
  );
  return {
    lines: underdogLastGood.lines,
    errors: [`underdog_stale_${reason}`, `stale_age_ms=${ageMs}`],
  };
}

async function doFetchUnderdog(opts: { fetchImpl?: typeof fetch }): Promise<{
  lines: BookLine[];
  errors: string[];
}> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  if (isUnderdogBlocked()) {
    // Circuit-breaker is open. Try stale snapshot first — keeps picks
    // visible during the cooldown period.
    const stale = serveStaleUnderdog("blocked");
    if (stale) return stale;
    return { lines: [], errors: ["underdog_blocked"] };
  }
  const res = await fetchWithTimeout(
    UNDERDOG_URL,
    {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "application/json",
        "client-type": "web",
        "client-request-id": cryptoRandom(),
        Origin: "https://underdogfantasy.com",
        Referer: "https://underdogfantasy.com/",
      },
    },
    8_000,
    fetchImpl,
  );
  if (!res) {
    blockUnderdog();
    // Serve stale before returning empty — network timeout doesn't
    // invalidate the previous slate read.
    const stale = serveStaleUnderdog("timeout");
    if (stale) return stale;
    errors.push("underdog_blocked");
    return { lines: [], errors };
  }
  try {
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) {
        blockUnderdog();
        const stale = serveStaleUnderdog(`${res.status}`);
        if (stale) return stale;
        errors.push("underdog_blocked");
        return { lines: [], errors };
      }
      errors.push(`Underdog ${res.status}: ${res.statusText}`);
      const stale = serveStaleUnderdog(`${res.status}`);
      if (stale) return stale;
      return { lines: [], errors };
    }
    const json = (await res.json()) as UnderdogResponse;
    const players = new Map<string, UnderdogPlayer>();
    for (const p of json.players ?? []) {
      // Skip anyone not in the NBA slate. Underdog's API is multi-sport.
      if (p.sport_id && p.sport_id !== "NBA") continue;
      players.set(p.id, p);
    }
    const appearances = new Map<string, UnderdogAppearance>();
    for (const a of json.appearances ?? []) appearances.set(a.id, a);

    const lines: BookLine[] = [];
    const fetchedAt = new Date().toISOString();
    for (const oul of json.over_under_lines ?? []) {
      // Skip suspended lines — they're not bettable.
      if (oul.status && oul.status !== "active") continue;
      const stat = oul.over_under?.appearance_stat?.stat;
      if (!stat) continue;
      const market = UD_STAT_TO_MARKET[stat.toLowerCase()];
      if (!market) continue; // unhandled stat type (e.g. "stocks")
      const appId = oul.over_under?.appearance_stat?.appearance_id;
      if (!appId) continue;
      const app = appearances.get(appId);
      if (!app?.player_id) continue;
      const player = players.get(app.player_id);
      if (!player) continue; // not NBA, or roster mismatch
      const lineNum =
        typeof oul.stat_value === "number" ? oul.stat_value : parseFloat(String(oul.stat_value));
      if (!Number.isFinite(lineNum)) continue;
      // Underdog's standard pick is 1.0x payout multiplier — anything else
      // is a "boost" or "special" with skewed odds. Treat those as alt
      // lines so the value comparison stays honest.
      const isAlternate = (oul.options ?? []).some((o) => {
        const m = typeof o.payout_multiplier === "string"
          ? parseFloat(o.payout_multiplier)
          : o.payout_multiplier;
        return typeof m === "number" && Math.abs(m - 1) > 0.01;
      });
      const fullName = `${player.first_name ?? ""} ${player.last_name ?? ""}`.trim();
      lines.push({
        book: "Underdog",
        market,
        line: lineNum,
        playerName: fullName,
        playerTeam: undefined, // Underdog doesn't always include team abbr; matched by name
        isAlternate,
        fetchedAt,
        raw: { udLineId: oul.id, statType: stat },
      });
    }
    // Cache the slate for the TTL window. Even an empty `lines` (slate
    // hasn't been published yet) gets cached — it's a real signal, not
    // an error.
    underdogCache = { lines, errors, fetchedAt: Date.now() };
    // Refresh the stale-while-error snapshot ONLY when we got real
    // lines back. Empty arrays mean the slate isn't published yet
    // (early morning, off-day) — that's a valid live response, NOT a
    // useful fallback for the next failure cycle. Persisting an empty
    // here would defeat the whole point of the stale fallback.
    if (lines.length > 0) {
      underdogLastGood = { lines, fetchedAt: Date.now() };
    }
    // Reset the consecutive-failure counter on any successful response.
    // This is what makes the exponential backoff actually exponential —
    // a single transient 4xx no longer scales to a 15-min blackout if
    // the next call succeeds.
    resetUnderdogBlock();
    return { lines, errors };
  } catch (err) {
    errors.push(`Underdog fetch error: ${(err as Error).message}`);
    // Same fall-through as transport errors — JSON parse failure
    // (Cloudflare HTML interstitial, partial response) shouldn't
    // blank the slate when we have a fresh-enough snapshot.
    const stale = serveStaleUnderdog("parse_error");
    if (stale) return stale;
    return { lines: [], errors };
  }
}

function cryptoRandom(): string {
  // Underdog's web client passes a UUID-ish header on every request. They
  // don't validate strict UUID format — any unique string works for the
  // duration of a single call.
  return (
    Math.random().toString(36).slice(2, 10) +
    "-" +
    Math.random().toString(36).slice(2, 10)
  );
}

// ----------------------------------------------------------------------------
// SportsGameOdds (SGO) — official documented API
// ----------------------------------------------------------------------------
//
// Why this is the new primary source for player props:
//   - Free "Amateur" tier returns 5 major US books: DraftKings, FanDuel,
//     BetMGM, ESPN BET, Caesars (verified by probeSgoBooks.ts on 2026-05).
//     Plus Bovada, PointsBet, Unibet, William Hill — 9 books total.
//   - Real API with X-Api-Key header — no Cloudflare drama, no scraping.
//   - One slate-wide call returns 10 NBA events × ~80 prop lines each.
//   - 2.5K objects/month free; 1 event = 1 object. With 6 calls/day that's
//     ~600 events/month — well under the cap.
//
// Limits to design around:
//   - 10 req/min rate limit on Amateur tier. We hit the slate endpoint
//     once per ~5 min via the existing book-line capture pipeline; well
//     under cap. If a burst happens (multiple analyze calls in a row),
//     the positive cache below coalesces them.
//   - 10-min update frequency (Amateur tier). Lines lag behind real-time
//     by up to 10 min. Acceptable for pre-tip projection use; not
//     suitable for live in-game adjustment.
//
// Setup: SGO_API_KEY must be set in env. If absent, the fetcher returns
// empty cleanly and the rest of the pipeline falls back to Underdog +
// OddsAPI as before.
const SGO_URL =
  "https://api.sportsgameodds.com/v2/events/?leagueID=NBA&oddsAvailable=true";

// Backoff state — same pattern as Underdog. SGO returns 401 on bad key,
// 429 on rate-limit, otherwise 5xx is rare. 10-min cool-off is a sweet
// spot: long enough to not hammer, short enough to recover quickly.
const SGO_BLOCK_MS = 10 * 60 * 1000;
let sgoBlockedUntil = 0;
function isSgoBlocked(): boolean {
  return Date.now() < sgoBlockedUntil;
}
function blockSgo(): void {
  sgoBlockedUntil = Date.now() + SGO_BLOCK_MS;
}

// Positive cache for slate response. SGO Amateur tier updates every 10
// min upstream, so a 60s local cache is harmless (we'd see at most 9
// stale seconds of an already-stale line). Coalescing concurrent
// callers via inflight promise prevents the 10/min limit from being
// hit by a burst of analyze calls.
// SGO free tier = 2.5K objects/month, 1 event = 1 object. With ~10
// events per fetch, that's ~250 fetches/month before exhaustion. A
// 30-min TTL caps us at 48 fetches/day = 480/month, comfortably
// below quota. The previous 60s TTL was tuned for paid-tier usage
// and would have burned the free quota in ~5 days under steady load.
const SGO_CACHE_MS = 30 * 60 * 1000; // 30 min
let sgoCache: { lines: BookLine[]; errors: string[]; fetchedAt: number } | null = null;
let sgoInflight: Promise<{ lines: BookLine[]; errors: string[] }> | null = null;

// SGO statID → our internal market name. Captures EVERY stat SGO
// publishes (May 2026 free-tier returns 12+ stat types per slate).
// Admin grading still only operates on stats the model projects
// (points/rebounds/assists/threes/pra), but capturing the rest
// gives the UI a full list of bettable lines per player and lets
// future model expansions plug in without re-running line ingest.
const SGO_STAT_TO_MARKET: Record<string, Market> = {
  // Core single stats (projected)
  points: "player_points",
  rebounds: "player_rebounds",
  assists: "player_assists",
  threePointersMade: "player_threes",
  // PRA (projected)
  "points+rebounds+assists": "player_pra",
  // Single stats (captured, not projected)
  steals: "player_steals",
  blocks: "player_blocks",
  turnovers: "player_turnovers",
  "blocks+steals": "player_stocks",
  freeThrowsMade: "player_free_throws_made",
  fantasyScore: "player_fantasy_score",
  // Combo markets (captured, not projected)
  "points+rebounds": "player_pts_rebs",
  "points+assists": "player_pts_asts",
  "rebounds+assists": "player_rebs_asts",
  // Yes/no specials
  doubleDouble: "player_double_double",
  tripleDouble: "player_triple_double",
  firstBasket: "player_first_basket",
};

// SGO bookmaker ID → display name. Only major US books listed; the
// fetcher accepts any book ID but normalizes the display label so
// downstream code can groupBy `book` consistently.
const SGO_BOOKMAKER_LABELS: Record<string, string> = {
  draftkings: "DraftKings",
  fanduel: "FanDuel",
  betmgm: "BetMGM",
  caesars: "Caesars",
  espnbet: "ESPN BET",
  pinnacle: "Pinnacle",
  bovada: "Bovada",
  pointsbet: "PointsBet",
  unibet: "Unibet",
  williamhill: "William Hill",
  betrivers: "BetRivers",
};

// SGO odds-entry shape. Pulled from the live response — see
// scripts/probeSgoShape.ts for the raw dump.
interface SgoOddEntry {
  oddID: string;
  marketName?: string;
  statID?: string;
  statEntityID?: string;
  periodID?: string;
  betTypeID?: string;
  sideID?: string;
  playerID?: string;
  bookOverUnder?: string;
  bookSpread?: string;
  byBookmaker?: Record<
    string,
    {
      odds?: string;
      overUnder?: string;
      spread?: string;
      lastUpdatedAt?: string;
      available?: boolean;
    }
  >;
}

interface SgoEvent {
  eventID?: string;
  teams?: {
    home?: { names?: { short?: string } };
    away?: { names?: { short?: string } };
  };
  odds?: Record<string, SgoOddEntry>;
}

// Strip the trailing stat-type from "Player Name <Stat> Over/Under"
// to recover the player's full name. More robust than parsing the
// underscore-formatted playerID (which mangles "RJ", "Jr", "III",
// initials, and accented characters). Falls back to playerID parse
// if marketName isn't present.
function sgoExtractPlayerName(odd: SgoOddEntry): string | null {
  if (odd.marketName) {
    let name = odd.marketName.replace(/\s+Over\/Under$/i, "").trim();
    // Strip the stat type from the end. Order from longest to
    // shortest so "Three Pointers Made" matches before "Points".
    const statTrails = [
      /\s+Points\s*\+\s*Rebounds\s*\+\s*Assists$/i,
      /\s+Pts\+Rebs\+Asts$/i,
      /\s+Three Pointers Made$/i,
      /\s+Threes Made$/i,
      /\s+Threes$/i,
      /\s+Points$/i,
      /\s+Rebounds$/i,
      /\s+Assists$/i,
      /\s+Steals$/i,
      /\s+Blocks$/i,
      /\s+Turnovers$/i,
      /\s+Fantasy Score$/i,
      /\s+Field Goals Made$/i,
      /\s+Free Throws Made$/i,
    ];
    for (const re of statTrails) {
      const m = name.match(re);
      if (m && m.index != null) {
        return name.slice(0, m.index).trim();
      }
    }
    return name;
  }
  // Fallback: parse playerID like "DONOVAN_MITCHELL_1_NBA"
  if (odd.playerID) {
    const parts = odd.playerID.split("_");
    if (parts.length >= 3 && parts[parts.length - 1].toUpperCase() === "NBA") {
      const nameParts = parts.slice(0, parts.length - 2);
      return nameParts
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
        .join(" ");
    }
  }
  return null;
}

// Heuristic: is the odds value within "standard juice" range? Used
// to flag alternate lines (e.g. over 30.5 at +400) so they don't
// pollute the consensus median. Mirrors isStandardJuice() below.
function sgoIsStandardJuice(oddsStr: string | undefined): boolean {
  if (!oddsStr) return true; // no odds → treat as standard
  const n = parseInt(oddsStr.replace(/^\+/, ""), 10);
  if (!Number.isFinite(n)) return true;
  return n >= -130 && n <= 110;
}

export async function fetchSportsGameOddsNba(
  opts: { fetchImpl?: typeof fetch; forceRefresh?: boolean } = {},
): Promise<{ lines: BookLine[]; errors: string[] }> {
  const apiKey = process.env.SGO_API_KEY;
  if (!apiKey) {
    return { lines: [], errors: ["sgo_no_api_key"] };
  }
  const now = Date.now();
  if (!opts.forceRefresh && sgoCache && now - sgoCache.fetchedAt < SGO_CACHE_MS) {
    return { lines: sgoCache.lines, errors: sgoCache.errors };
  }
  if (sgoInflight) return sgoInflight;
  sgoInflight = doFetchSgo({ apiKey, fetchImpl: opts.fetchImpl }).finally(() => {
    sgoInflight = null;
  });
  return sgoInflight;
}

async function doFetchSgo(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<{ lines: BookLine[]; errors: string[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  if (isSgoBlocked()) {
    return { lines: [], errors: ["sgo_blocked"] };
  }
  // 8s timeout — SGO typically responds in 200-500ms; longer means
  // their API is degraded and we should fall back to Underdog rather
  // than block the analyze pipeline.
  const res = await fetchWithTimeout(
    SGO_URL,
    {
      headers: {
        "X-Api-Key": opts.apiKey,
        Accept: "application/json",
      },
    },
    8_000,
    fetchImpl,
  );
  if (!res) {
    blockSgo();
    errors.push("sgo timeout");
    return { lines: [], errors };
  }
  if (res.status === 429 || res.status === 401 || res.status === 403) {
    blockSgo();
    errors.push(`sgo HTTP ${res.status} (rate-limited or unauthorized)`);
    return { lines: [], errors };
  }
  if (!res.ok) {
    errors.push(`sgo HTTP ${res.status}`);
    return { lines: [], errors };
  }
  let json: { data?: SgoEvent[] };
  try {
    json = (await res.json()) as { data?: SgoEvent[] };
  } catch (e) {
    errors.push(`sgo parse: ${(e as Error).message}`);
    return { lines: [], errors };
  }
  const events = json.data ?? [];
  const fetchedAt = new Date().toISOString();
  const lines: BookLine[] = [];
  for (const ev of events) {
    // Extract home/away abbreviations once per event so the game-level
    // entries below can stamp the right `team` field.
    const homeAbbr = ev.teams?.home?.names?.short;
    const awayAbbr = ev.teams?.away?.names?.short;
    const odds = ev.odds ?? {};
    for (const odd of Object.values(odds)) {
      // Period must be the full game ("game"); skip 1q/2q/half splits
      // since our system projects game-level only.
      if (odd.periodID && odd.periodID !== "game") continue;

      // ─── Player props (over/under with playerID) ─────────────────
      if (odd.betTypeID === "ou" && odd.playerID) {
        if (odd.sideID !== "over" && odd.sideID !== "under") continue;
        const market = SGO_STAT_TO_MARKET[odd.statID ?? ""];
        if (!market) continue;
        const playerName = sgoExtractPlayerName(odd);
        if (!playerName) continue;
        for (const [bookId, bm] of Object.entries(odd.byBookmaker ?? {})) {
          if (bm.available === false) continue;
          const lineStr = bm.overUnder ?? odd.bookOverUnder;
          if (!lineStr) continue;
          const line = parseFloat(lineStr);
          if (!Number.isFinite(line)) continue;
          const oddsAmerican = parseAmerican(bm.odds);
          const isAlt = !sgoIsStandardJuice(bm.odds);
          lines.push({
            book: SGO_BOOKMAKER_LABELS[bookId] ?? bookId,
            market,
            line,
            side: odd.sideID,
            playerName,
            isAlternate: isAlt,
            oddsAmerican,
            fetchedAt,
          });
        }
        continue;
      }

      // ─── Game total (over/under with statEntityID="all") ──────────
      // SGO total entries: oddID like "points-all-game-ou-over"; the
      // line lives on byBookmaker[bid].overUnder. Emit one entry per
      // book per side (over/under) so the frontend can show book
      // diversity. NOT alt — game totals are always standard juice.
      if (
        odd.betTypeID === "ou" &&
        !odd.playerID &&
        odd.statEntityID === "all" &&
        odd.statID === "points"
      ) {
        if (odd.sideID !== "over" && odd.sideID !== "under") continue;
        // Tag with the source event's team abbreviations so the per-
        // game caller can filter cleanly. Without this tag, a single
        // getLinesForGame call would receive totals for ALL slate
        // events (10+) and the consensus mean would be massively
        // contaminated.
        const tag = gameTagFor(homeAbbr, awayAbbr);
        for (const [bookId, bm] of Object.entries(odd.byBookmaker ?? {})) {
          if (bm.available === false) continue;
          const lineStr = bm.overUnder ?? odd.bookOverUnder;
          if (!lineStr) continue;
          const line = parseFloat(lineStr);
          if (!Number.isFinite(line)) continue;
          const oddsAmerican = parseAmerican(bm.odds);
          lines.push({
            book: SGO_BOOKMAKER_LABELS[bookId] ?? bookId,
            market: "total",
            line,
            side: odd.sideID,
            fetchedAt,
            oddsAmerican,
            gameTag: tag,
          });
        }
        continue;
      }

      // ─── Game spread (betTypeID="sp", per-team) ──────────────────
      // SGO spread entries: oddID like "points-home-game-sp-home";
      // statEntityID identifies the team and byBookmaker[bid].spread
      // carries a string like "+7.5" or "-7.5". Stamp `team` so the
      // frontend's per-side filter still works.
      if (odd.betTypeID === "sp" && !odd.playerID && odd.statID === "points") {
        const teamSide = odd.statEntityID; // "home" | "away"
        const teamAbbr =
          teamSide === "home" ? homeAbbr : teamSide === "away" ? awayAbbr : null;
        if (!teamAbbr) continue;
        for (const [bookId, bm] of Object.entries(odd.byBookmaker ?? {})) {
          if (bm.available === false) continue;
          const spreadStr = bm.spread ?? odd.bookSpread;
          if (!spreadStr) continue;
          const line = parseFloat(spreadStr);
          if (!Number.isFinite(line)) continue;
          const oddsAmerican = parseAmerican(bm.odds);
          lines.push({
            book: SGO_BOOKMAKER_LABELS[bookId] ?? bookId,
            market: "spread",
            team: teamAbbr,
            line,
            fetchedAt,
            oddsAmerican,
          });
        }
        continue;
      }

      // ─── Moneyline / h2h (betTypeID="ml", per-team) ──────────────
      if (odd.betTypeID === "ml" && !odd.playerID && odd.statID === "points") {
        const teamSide = odd.statEntityID;
        const teamAbbr =
          teamSide === "home" ? homeAbbr : teamSide === "away" ? awayAbbr : null;
        if (!teamAbbr) continue;
        for (const [bookId, bm] of Object.entries(odd.byBookmaker ?? {})) {
          if (bm.available === false) continue;
          const oddsAmerican = parseAmerican(bm.odds);
          if (oddsAmerican == null) continue;
          lines.push({
            book: SGO_BOOKMAKER_LABELS[bookId] ?? bookId,
            market: "h2h",
            team: teamAbbr,
            side: teamSide === "home" ? "home" : "away",
            fetchedAt,
            oddsAmerican,
          });
        }
        continue;
      }
    }
  }
  sgoCache = { lines, errors, fetchedAt: Date.now() };
  return { lines, errors };
}

// ----------------------------------------------------------------------------
// DraftKings player props (unofficial, no auth)
//
// Hits DraftKings' public sportsbook backend. Returns NBA player props
// (Points, Rebounds, Assists, Threes) across all currently-listed games.
// We then narrow to just the players in the matchup we care about.
//
// The endpoint occasionally returns a CAPTCHA HTML page instead of JSON
// when DK's Cloudflare gets twitchy — we handle that by surfacing the error
// rather than crashing.
// ----------------------------------------------------------------------------

interface DkOutcome {
  label: string; // "Over" | "Under"
  line?: number;
  participant?: string; // player name
  participantId?: number;
  oddsAmerican?: string;
  oddsDecimal?: string;
}
interface DkOffer {
  label: string;
  outcomes: DkOutcome[];
  participant?: string;
}
interface DkSubcategory {
  subcategoryId: number;
  name: string; // "Points", "Rebounds", "Assists", "3-Pointers Made"
  offerSubcategory?: { offers?: DkOffer[][] };
}
interface DkOfferCategory {
  name: string;
  offerSubcategoryDescriptors?: DkSubcategory[];
}
interface DkEvent {
  eventId: string;
  name: string; // e.g. "Boston Celtics @ Philadelphia 76ers"
  teamName1?: string;
  teamName2?: string;
}
interface DkEventGroupResponse {
  eventGroup?: {
    events?: DkEvent[];
    offerCategories?: DkOfferCategory[];
  };
}

const DK_STAT_TO_MARKET: Record<string, Market> = {
  Points: "player_points",
  Rebounds: "player_rebounds",
  Assists: "player_assists",
  "3-Pointers Made": "player_threes",
  Threes: "player_threes",
  "Pts + Reb + Ast": "player_pra",
};

// Browser-shaped headers — DraftKings/FanDuel Cloudflare WAF blocks bare
// fetches. Matching a real Chrome 124 fingerprint gets us through the
// majority of the time; behind a clean residential IP, virtually always.
const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-site",
};

// American odds → "is this within standard juice range?". Standard lines
// usually price between −130 and +110 on each side. Anything outside is an
// alternate (skewed) line. PrizePicks calls these "alt picks"; DK calls
// them "Alt" markets.
function isStandardJuice(odds?: number): boolean {
  if (typeof odds !== "number") return true; // unknown → assume standard
  return odds >= -130 && odds <= 110;
}

export async function fetchDraftKingsPlayerProps(
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<{ lines: BookLine[]; errors: string[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  // Single-shot attempt with a tight timeout. DK's Cloudflare consistently
  // 403s server-side requests; we keep the call so that if their policy
  // ever relaxes, we'll start getting data automatically — but we don't
  // burn 30+ seconds rotating dead hosts.
  const res = await fetchWithTimeout(
    `${DRAFTKINGS_HOST}${DK_PATH}`,
    { headers: BROWSER_HEADERS },
    4_000,
    fetchImpl,
  );
  let parsed: DkEventGroupResponse | null = null;
  if (!res) {
    errors.push("DraftKings timed out (Cloudflare blocks server requests).");
    return { lines: [], errors };
  }
  if (!res.ok) {
    errors.push(`DraftKings ${res.status} (Cloudflare blocked).`);
    return { lines: [], errors };
  }
  const text = await res.text().catch(() => "");
  if (!text.startsWith("{")) {
    errors.push("DraftKings returned a Cloudflare challenge page.");
    return { lines: [], errors };
  }
  try {
    parsed = JSON.parse(text) as DkEventGroupResponse;
  } catch (err) {
    errors.push(`DraftKings parse error: ${(err as Error).message}`);
    return { lines: [], errors };
  }
  if (!parsed) return { lines: [], errors };

  const lines: BookLine[] = [];
  const fetchedAt = new Date().toISOString();
  const offerCategories = parsed.eventGroup?.offerCategories ?? [];
  for (const cat of offerCategories) {
    for (const sub of cat.offerSubcategoryDescriptors ?? []) {
      // Skip alternates entirely — DK names them "Alt Points", "Alt Rebounds", etc.
      const subName = sub.name ?? "";
      const isAltCategory = /^alt /i.test(subName);
      const market = DK_STAT_TO_MARKET[subName];
      if (!market) continue;
      const offers = sub.offerSubcategory?.offers ?? [];
      for (const offerGroup of offers) {
        for (const offer of offerGroup) {
          const playerName = offer.participant ?? offer.outcomes[0]?.participant;
          if (!playerName) continue;
          // Each offer has Over and Under outcomes for the same line.
          // Use the average of the two odds to judge whether it's standard.
          const overOut = offer.outcomes.find(
            (o) => typeof o.line === "number" && /over/i.test(o.label),
          );
          const underOut = offer.outcomes.find(
            (o) => typeof o.line === "number" && /under/i.test(o.label),
          );
          const out = overOut ?? offer.outcomes.find((o) => typeof o.line === "number");
          if (!out || typeof out.line !== "number") continue;
          const overOdds = parseAmerican(overOut?.oddsAmerican);
          const underOdds = parseAmerican(underOut?.oddsAmerican);
          const isStandard =
            !isAltCategory && isStandardJuice(overOdds) && isStandardJuice(underOdds);
          lines.push({
            book: "DraftKings",
            market,
            line: out.line,
            playerName,
            isAlternate: !isStandard,
            oddsAmerican: overOdds,
            fetchedAt,
          });
        }
      }
    }
  }
  return { lines, errors };
}

function parseAmerican(s?: string): number | undefined {
  if (!s) return undefined;
  const n = parseInt(s.replace(/^\+/, ""), 10);
  return Number.isFinite(n) ? n : undefined;
}

// ----------------------------------------------------------------------------
// The Odds API (DraftKings/FanDuel/BetMGM/etc.)
// ----------------------------------------------------------------------------

interface OddsApiOutcome {
  name: string; // team name OR "Over" / "Under"
  price: number; // American odds
  point?: number; // line value
}
interface OddsApiMarket {
  key: string; // "h2h" | "spreads" | "totals"
  outcomes: OddsApiOutcome[];
}
interface OddsApiBookmaker {
  key: string; // "draftkings" | "fanduel" | "betmgm" | ...
  title: string;
  markets: OddsApiMarket[];
}
interface OddsApiGame {
  id: string;
  commence_time: string;
  home_team: string;
  away_team: string;
  bookmakers: OddsApiBookmaker[];
}

// Optional: if the user's Odds API plan includes player props (Tournament
// tier, $35+/mo), fetch player_points for the specific event. Free tier
// silently returns 422 — we surface that as an info note rather than an
// error so the UI doesn't make a fuss.
export async function fetchOddsApiPlayerProps(
  eventId: string,
  opts: { apiKey?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ lines: BookLine[]; errors: string[] }> {
  const apiKey = opts.apiKey ?? process.env.ODDS_API_KEY;
  const errors: string[] = [];
  if (!apiKey) return { lines: [], errors: ["ODDS_API_KEY not set."] };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `https://api.the-odds-api.com/v4/sports/basketball_nba/events/${encodeURIComponent(eventId)}/odds?apiKey=${encodeURIComponent(apiKey)}&regions=us&markets=player_points&oddsFormat=american`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 8_000, fetchImpl);
  if (!res) {
    errors.push("OddsAPI player_points timed out.");
    return { lines: [], errors };
  }
  if (res.status === 422) {
    errors.push("OddsAPI: player props require the Player Props add-on plan ($35/mo). Free tier returns 422.");
    return { lines: [], errors };
  }
  if (!res.ok) {
    errors.push(`OddsAPI player_points ${res.status}: ${res.statusText}`);
    return { lines: [], errors };
  }
  try {
    const json = (await res.json()) as { bookmakers?: OddsApiBookmaker[] };
    const lines: BookLine[] = [];
    const fetchedAt = new Date().toISOString();
    for (const bm of json.bookmakers ?? []) {
      for (const mk of bm.markets) {
        if (mk.key !== "player_points") continue;
        // Each player has Over and Under outcomes; both share the line.
        // Take the over (with line) as the standard entry.
        const seen = new Set<string>();
        for (const oc of mk.outcomes) {
          if (oc.point == null) continue;
          const playerName = (oc as { description?: string }).description ?? oc.name;
          if (!playerName || seen.has(`${bm.title}::${playerName}`)) continue;
          seen.add(`${bm.title}::${playerName}`);
          // Standard juice check.
          const odds = oc.price;
          const isStandard = isStandardJuice(odds);
          lines.push({
            book: bm.title,
            market: "player_points",
            line: oc.point,
            playerName,
            isAlternate: !isStandard,
            oddsAmerican: odds,
            fetchedAt,
          });
        }
      }
    }
    return { lines, errors };
  } catch (err) {
    errors.push(`OddsAPI player_points parse error: ${(err as Error).message}`);
    return { lines: [], errors };
  }
}

// When OddsAPI returns 401 OUT_OF_USAGE_CREDITS, every subsequent request
// in the same session is wasted — the quota is account-wide and resets at
// the start of the next billing month. We cache the "out of credits" state
// in-memory for an hour so we stop hammering the endpoint and stop pushing
// the same alarming error to the UI on every page load.
const ODDS_API_QUOTA_BACKOFF_MS = 60 * 60 * 1000;
let oddsApiQuotaBlockedUntil = 0;
function isOddsApiQuotaBlocked(): boolean {
  return Date.now() < oddsApiQuotaBlockedUntil;
}
function blockOddsApiForQuota(): void {
  oddsApiQuotaBlockedUntil = Date.now() + ODDS_API_QUOTA_BACKOFF_MS;
}

// Positive cache for the OddsAPI slate. One request returns EVERY NBA
// game's spreads/totals/h2h, so a per-game-view fetch was pure quota
// burn: 500 free credits/month is ~16/day, which a handful of users
// browsing the slate exhausted in hours. Game lines move slowly
// pregame, so 45 min of staleness is invisible next to losing the
// source entirely mid-month. Inflight coalescing mirrors the SGO
// cache above — a burst of concurrent game views costs one credit.
const ODDS_API_CACHE_MS = 45 * 60 * 1000;
let oddsApiCache: { games: OddsApiGame[]; errors: string[]; fetchedAt: number } | null = null;
let oddsApiInflight: Promise<{ games: OddsApiGame[]; errors: string[] }> | null = null;

export async function fetchOddsApiLines(opts: {
  apiKey?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ games: OddsApiGame[]; errors: string[] }> {
  const apiKey = opts.apiKey ?? process.env.ODDS_API_KEY;
  if (!apiKey) {
    return {
      games: [],
      errors: ["odds_api_unconfigured"],
    };
  }
  if (isOddsApiQuotaBlocked()) {
    return { games: [], errors: ["odds_api_quota_exhausted"] };
  }
  const now = Date.now();
  if (oddsApiCache && now - oddsApiCache.fetchedAt < ODDS_API_CACHE_MS) {
    return { games: oddsApiCache.games, errors: oddsApiCache.errors };
  }
  if (oddsApiInflight) return oddsApiInflight;
  oddsApiInflight = doFetchOddsApi({
    apiKey,
    fetchImpl: opts.fetchImpl ?? fetch,
  }).finally(() => {
    oddsApiInflight = null;
  });
  return oddsApiInflight;
}

async function doFetchOddsApi(opts: {
  apiKey: string;
  fetchImpl: typeof fetch;
}): Promise<{ games: OddsApiGame[]; errors: string[] }> {
  const errors: string[] = [];
  const url = `${ODDS_API_BASE}?apiKey=${encodeURIComponent(opts.apiKey)}&regions=us&markets=spreads,totals,h2h&oddsFormat=american`;
  const res = await fetchWithTimeout(
    url,
    { headers: { Accept: "application/json" } },
    8_000,
    opts.fetchImpl,
  );
  if (!res) {
    errors.push("OddsAPI fetch timed out.");
    return { games: [], errors };
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // Detect the "quota exhausted" case explicitly. The body either
    // includes OUT_OF_USAGE_CREDITS or the status itself is 401 — either
    // way, mark this key as blocked for the backoff window so we don't
    // spam the same error on every page load.
    if (
      res.status === 401 ||
      res.status === 429 ||
      /out_of_usage_credits|usage quota/i.test(body)
    ) {
      blockOddsApiForQuota();
      errors.push("odds_api_quota_exhausted");
    } else {
      errors.push(`OddsAPI ${res.status}: ${body.slice(0, 200)}`);
    }
    return { games: [], errors };
  }
  try {
    const json = (await res.json()) as OddsApiGame[];
    // Empty slate is a real signal (nothing bookable in the window) —
    // cache it too so off-hours traffic doesn't drip credits away.
    oddsApiCache = { games: json, errors, fetchedAt: Date.now() };
    return { games: json, errors };
  } catch (err) {
    errors.push(`OddsAPI parse error: ${(err as Error).message}`);
    return { games: [], errors };
  }
}

// ----------------------------------------------------------------------------
// Aggregator — pull all sources, narrow to one game, normalize.
// ----------------------------------------------------------------------------

export async function getLinesForGame(gameId: string): Promise<GameLines | null> {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      homeTeam: { select: { id: true, name: true, abbreviation: true } },
      awayTeam: { select: { id: true, name: true, abbreviation: true } },
    },
  });
  if (!game) return null;

  const errors: string[] = [];
  const fetchedAt = new Date().toISOString();

  const result: GameLines = {
    gameId,
    homeTeam: game.homeTeam.abbreviation,
    awayTeam: game.awayTeam.abbreviation,
    spread: [],
    total: [],
    h2h: [],
    playerProps: {},
    fetchedAt,
    errors,
  };

  // POST-TIPOFF: skip live sportsbook fetches (they return drifting
  // in-game lines that aren't placeable) but HYDRATE the spread/total
  // arrays from the locked pregame snapshot stored on MatchupPrediction.
  // That way the user still sees the pregame line they would have
  // bet against — just frozen, not live. playerProps stays empty
  // because per-player pregame lines are handled separately by the
  // matchup analyzer's bookLine logic.
  const tipped =
    game.homeScore != null ||
    game.awayScore != null ||
    game.date.getTime() <= Date.now();
  if (tipped) {
    const pregame = await prisma.matchupPrediction
      .findUnique({
        where: { gameId },
        select: {
          bookSpreadHome: true,
          bookSpreadBook: true,
          bookTotal: true,
          bookTotalBook: true,
          bookCapturedAt: true,
        },
      })
      .catch(() => null);
    if (pregame?.bookSpreadHome != null) {
      // bookSpreadHome is from home team's perspective (negative = home is
      // the favorite "give X points"). Express two BookLine entries: one
      // from the favorite's POV (with a negative line) and one from the
      // dog's POV (positive line) so the frontend's existing per-side
      // grouping logic still works.
      const spreadBook = pregame.bookSpreadBook ?? "Unknown";
      const homeSpread = pregame.bookSpreadHome;
      const favTeam =
        homeSpread <= 0 ? game.homeTeam.abbreviation : game.awayTeam.abbreviation;
      const dogTeam =
        favTeam === game.homeTeam.abbreviation
          ? game.awayTeam.abbreviation
          : game.homeTeam.abbreviation;
      const favLine = -Math.abs(homeSpread); // favorite is negative
      result.spread.push({
        book: spreadBook,
        market: "spread",
        team: favTeam,
        line: favLine,
        fetchedAt: pregame.bookCapturedAt?.toISOString() ?? fetchedAt,
      });
      result.spread.push({
        book: spreadBook,
        market: "spread",
        team: dogTeam,
        line: -favLine,
        fetchedAt: pregame.bookCapturedAt?.toISOString() ?? fetchedAt,
      });
    }
    if (pregame?.bookTotal != null) {
      const totalBook = pregame.bookTotalBook ?? "Unknown";
      // Totals don't need a side; the frontend renders the over/under
      // off the same line value.
      result.total.push({
        book: totalBook,
        market: "total",
        line: pregame.bookTotal,
        fetchedAt: pregame.bookCapturedAt?.toISOString() ?? fetchedAt,
      });
    }
    return result;
  }

  // ---- Player props sources (May 2026 layout) ----
  //
  // PRIMARY: Underdog Fantasy. Free, no quota, real API. DFS-style
  // "pick'em" lines (single line, no juice). Coverage is one book deep
  // but spans most rotation players + the new expanded stat mappings
  // (steals, blocks, combos, etc). Now uses exponential backoff that
  // recovers in ≤15 min on transient 4xx instead of the previous flat
  // 1-hour lockout.
  //
  // OPTIONAL: SportsGameOdds. Real multi-book API with 5 major US
  // books (DK, FanDuel, BetMGM, ESPN BET, Caesars) — but the free
  // Amateur tier is capped at 2.5K objects/month and 10 req/min, which
  // burns fast under steady traffic. Disabled by default to preserve
  // the quota for ad-hoc use; flip FETCH_SGO=1 in env to re-enable.
  //
  // OPTIONAL: The Odds API. Free 500 credits/mo, paid tier needed for
  // player props. We always call it for game lines (spreads, totals);
  // player_points only flows when an upgraded key is present.
  //
  // DROPPED: PrizePicks (permanent Cloudflare-403, dead since 2025-Q3)
  // and DraftKings direct scrape (same story). Both gated behind
  // opt-in env flags so they don't burn seconds on guaranteed failures.
  // Set FETCH_PRIZEPICKS=1 / FETCH_DRAFTKINGS=1 only when probing
  // whether either has come back.
  const enableSgoForce = process.env.FETCH_SGO === "1";
  const enablePrizePicks = process.env.FETCH_PRIZEPICKS === "1";
  const enableDraftKings = process.env.FETCH_DRAFTKINGS === "1";

  // Game-level lines: try OddsAPI first (free 500/mo, has 45-min
  // cache). If OddsAPI returns nothing or hits its quota cooldown,
  // auto-fall-back to SGO. SGO has a 30-min cache + 2.5K objects/month
  // quota, and one fetch returns BOTH game-level (spread/total/h2h)
  // AND player props at no extra cost — so the fallback also fills the
  // player_props gap. The user doesn't have to set FETCH_SGO=1
  // manually for this fallback to fire.
  //
  // The SGO decision depends on the OddsAPI outcome, so it chains off
  // that promise — but everything else (Underdog etc.) has no such
  // dependency and runs concurrently with OddsAPI instead of behind it.
  const oddsPromise = fetchOddsApiLines();
  const sgoPromise = oddsPromise.then((odds) => {
    const oddsExhausted = odds.errors.some((e) => /quota|exhausted|429/i.test(e));
    const oddsGotData = (odds.games?.length ?? 0) > 0;
    const useSgoFallback = enableSgoForce || oddsExhausted || !oddsGotData;
    return useSgoFallback
      ? fetchSportsGameOddsNba()
      : { lines: [] as BookLine[], errors: [] as string[] };
  });
  const [oddsResult, sgoResult, udResult, ppResult, dkResult] = await Promise.all([
    oddsPromise,
    sgoPromise,
    fetchUnderdogNba(),
    enablePrizePicks
      ? fetchPrizePicksNba()
      : Promise.resolve({ lines: [], errors: [] as string[] }),
    enableDraftKings
      ? fetchDraftKingsPlayerProps()
      : Promise.resolve({ lines: [], errors: [] as string[] }),
  ]);
  errors.push(...sgoResult.errors);
  errors.push(...udResult.errors);
  errors.push(...ppResult.errors);
  errors.push(...dkResult.errors);

  // Pre-load roster once so all sources can map player names → IDs.
  const players = await prisma.player.findMany({
    where: { teamId: { in: [game.homeTeamId, game.awayTeamId] } },
    select: { id: true, firstName: true, lastName: true },
  });
  const byName = new Map<string, string>();
  for (const p of players) {
    byName.set(canon(`${p.firstName} ${p.lastName}`), p.id);
  }
  const teamAbbrs = new Set([game.homeTeam.abbreviation, game.awayTeam.abbreviation]);

  // SportsGameOdds — slate-wide fetch returning ~10 events. No team
  // field per line; filter by player name match against the matchup's
  // two-team roster. Each player typically has 4–8 lines (one per stat
  // per book), giving us a real consensus across DK / FanDuel / BetMGM
  // / etc rather than a single-source DFS line.
  if (sgoResult.lines.length > 0) {
    for (const l of sgoResult.lines) {
      // Game-level markets (spread / total / h2h) — route to the
      // appropriate top-level array. Filter by team match so we
      // only keep lines for THIS game (SGO returns slate-wide).
      if (l.market === "spread") {
        if (l.team && teamAbbrs.has(l.team)) result.spread.push(l);
        continue;
      }
      if (l.market === "total") {
        // Filter by gameTag (May 2026 audit fix). The SGO ingest now
        // stamps each total with the source event's "AAA|BBB" team
        // abbreviation tag. Skip totals that don't match THIS game
        // — without this filter, the consensus average was being
        // computed across ~10 unrelated NBA games' totals (avg
        // contamination ~80%), which could flip the model's lean
        // direction on close totals. Legacy untagged totals fall
        // through to the old "accept all" behavior — those will
        // age out as caches expire.
        const ourTag = gameTagFor(game.homeTeam.abbreviation, game.awayTeam.abbreviation);
        if (l.gameTag && ourTag && l.gameTag !== ourTag) continue;
        result.total.push(l);
        continue;
      }
      if (l.market === "h2h") {
        if (l.team && teamAbbrs.has(l.team)) result.h2h.push(l);
        continue;
      }
      // Player-prop markets — route by player-name resolution.
      if (!l.playerName) continue;
      const pid = byName.get(canon(l.playerName));
      if (!pid) continue;
      l.playerId = pid;
      const list = result.playerProps[pid] ?? (result.playerProps[pid] = []);
      list.push(l);
    }
  }

  // Underdog — no team field on the line itself; we filter by name match
  // against the matchup's roster (byName is already team-scoped above).
  if (udResult.lines.length > 0) {
    for (const l of udResult.lines) {
      if (!l.playerName) continue;
      const pid = byName.get(canon(l.playerName));
      if (!pid) continue;
      l.playerId = pid;
      const list = result.playerProps[pid] ?? (result.playerProps[pid] = []);
      list.push(l);
    }
  }

  // PrizePicks — has playerTeam, so we can pre-filter by team abbreviation.
  if (ppResult.lines.length > 0) {
    const candidates = ppResult.lines.filter((l) => l.playerTeam && teamAbbrs.has(l.playerTeam));
    for (const l of candidates) {
      if (!l.playerName) continue;
      const pid = byName.get(canon(l.playerName));
      if (!pid) continue;
      l.playerId = pid;
      const list = result.playerProps[pid] ?? (result.playerProps[pid] = []);
      list.push(l);
    }
  }

  // DraftKings — no team field, so we accept any player whose name maps
  // into our roster. Since byName is already filtered to the two matchup
  // teams, players from other games will silently fail to resolve.
  if (dkResult.lines.length > 0) {
    for (const l of dkResult.lines) {
      if (!l.playerName) continue;
      const pid = byName.get(canon(l.playerName));
      if (!pid) continue;
      l.playerId = pid;
      const list = result.playerProps[pid] ?? (result.playerProps[pid] = []);
      list.push(l);
    }
  }

  // ---- Odds API (spread/total/h2h) ----------------------------------------
  errors.push(...oddsResult.errors);

  if (oddsResult.games.length > 0) {
    const homeName = game.homeTeam.name;
    const awayName = game.awayTeam.name;
    // OddsAPI uses full team names ("Boston Celtics"). Match by either side
    // since their home/away may not perfectly match ours (rarely off, but
    // safer to compare both ways).
    const matched = oddsResult.games.find(
      (g) =>
        (g.home_team === homeName && g.away_team === awayName) ||
        (g.home_team === awayName && g.away_team === homeName),
    );
    if (matched) {
      const sameOrientation = matched.home_team === homeName;
      const fetched = new Date().toISOString();
      // Dedupe by book. OddsAPI returns both Over+Under for totals (same line
      // value) and both home+away for spreads (mirror values) — we want one
      // entry per book per market to avoid "DraftKings DraftKings" duplicates
      // in the UI.
      const totalsByBook = new Map<string, BookLine>();
      const spreadsByBook = new Map<string, BookLine>(); // keyed by book — we keep the FAVORITE side (negative line) only
      const h2hByBook = new Map<string, BookLine>(); // keyed by book — keep the favorite (more negative price) only

      for (const bm of matched.bookmakers) {
        for (const mk of bm.markets) {
          for (const oc of mk.outcomes) {
            if (mk.key === "spreads" && oc.point != null) {
              const teamName = oc.name;
              const isHome = sameOrientation
                ? teamName === homeName
                : teamName === awayName;
              const teamAbbr = isHome ? game.homeTeam.abbreviation : game.awayTeam.abbreviation;
              // Keep only the favorite (negative-line) side per book.
              const existing = spreadsByBook.get(bm.title);
              if (oc.point < 0) {
                if (!existing || (existing.line ?? 0) >= 0) {
                  spreadsByBook.set(bm.title, {
                    book: bm.title,
                    market: "spread",
                    team: teamAbbr,
                    line: oc.point,
                    fetchedAt: fetched,
                  });
                }
              } else if (!existing) {
                // Pick-em / unusual: store the absolute, treat home as fav.
                spreadsByBook.set(bm.title, {
                  book: bm.title,
                  market: "spread",
                  team: teamAbbr,
                  line: oc.point,
                  fetchedAt: fetched,
                });
              }
            } else if (mk.key === "totals" && oc.point != null) {
              // Over and Under share the same line value per book — store
              // exactly one entry per book.
              if (!totalsByBook.has(bm.title)) {
                totalsByBook.set(bm.title, {
                  book: bm.title,
                  market: "total",
                  line: oc.point,
                  fetchedAt: fetched,
                });
              }
            } else if (mk.key === "h2h") {
              const teamName = oc.name;
              const isHome = sameOrientation
                ? teamName === homeName
                : teamName === awayName;
              const teamAbbr = isHome ? game.homeTeam.abbreviation : game.awayTeam.abbreviation;
              // Keep the favorite (most-negative odds, i.e. lowest price)
              // per book.
              const existing = h2hByBook.get(bm.title);
              if (!existing || oc.price < (existing.line ?? Infinity)) {
                h2hByBook.set(bm.title, {
                  book: bm.title,
                  market: "h2h",
                  team: teamAbbr,
                  side: isHome ? "home" : "away",
                  line: oc.price,
                  fetchedAt: fetched,
                });
              }
            }
          }
        }
      }
      result.total = Array.from(totalsByBook.values());
      result.spread = Array.from(spreadsByBook.values());
      result.h2h = Array.from(h2hByBook.values());

      // Try to pull OddsAPI player props using the matched event id. This
      // only works on paid plans; on free tier it returns 422 silently.
      // When it works, this is the most reliable player-props source we
      // have because Cloudflare doesn't block the OddsAPI gateway.
      const ppResult2 = await fetchOddsApiPlayerProps(matched.id);
      errors.push(...ppResult2.errors);
      if (ppResult2.lines.length > 0) {
        for (const l of ppResult2.lines) {
          if (!l.playerName) continue;
          const pid = byName.get(canon(l.playerName));
          if (!pid) continue;
          l.playerId = pid;
          const list = result.playerProps[pid] ?? (result.playerProps[pid] = []);
          list.push(l);
        }
      }
    } else {
      errors.push(`No matching game on Odds API for ${homeName} vs ${awayName}.`);
    }
  }

  return result;
}

// ----------------------------------------------------------------------------
// Best-value finder
//
// For each market, given a model midpoint, pick the book whose line gives the
// player the largest edge on the side the model points to. Examples:
//   - Total: model says 222. Books: DK 224.5, FD 223, MGM 220.5.
//     Model is UNDER the books → smallest line (220.5, MGM) is the worst
//     under bet, largest (224.5, DK) is the best under bet (because under
//     224.5 means anything ≤ 224 wins).
//   - Player points: model midpoint 22.5. PrizePicks 19.5, Sleeper 20.
//     Model is OVER → choose the LOWEST line (PrizePicks 19.5) since
//     anything ≥ 20 wins.
//
// "Best value" book = the one whose line maximizes the edge (model_value −
// line) when model leans over, or (line − model_value) when leans under.
// ----------------------------------------------------------------------------

export interface BestValueResult {
  bestLine: BookLine;
  bestEdge: number; // signed: positive = book line is favorable for the lean
  side: "over" | "under";
  alternatives: BookLine[]; // other books, sorted by edge desc
}

export function findBestValue(
  modelValue: number,
  lines: BookLine[],
): BestValueResult | null {
  if (lines.length === 0) return null;
  // Determine direction by majority: if model > avg(book), lean over.
  const avg = lines.reduce((s, l) => s + (l.line ?? 0), 0) / lines.length;
  const side: "over" | "under" = modelValue >= avg ? "over" : "under";
  // For OVER lean: lower line = better edge (you need points to clear less).
  // For UNDER lean: higher line = better edge (you need points to stay below more).
  const ranked = [...lines].sort((a, b) => {
    const la = a.line ?? 0;
    const lb = b.line ?? 0;
    return side === "over" ? la - lb : lb - la;
  });
  const best = ranked[0];
  const bestEdge =
    side === "over" ? modelValue - (best.line ?? 0) : (best.line ?? 0) - modelValue;
  return {
    bestLine: best,
    bestEdge,
    side,
    alternatives: ranked.slice(1),
  };
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function canon(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip combining diacritical marks
    .replace(/[.'"`\-]/g, "")
    .trim()
    .toLowerCase();
}
