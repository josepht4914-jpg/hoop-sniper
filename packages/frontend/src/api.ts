// API base URL.
//
// Production: `VITE_API_URL` is baked into the bundle by Vite at build
// time and points at the Azure App Service backend
// (e.g. https://hoopsniper-api-xxxxx.azurewebsites.net). All fetches go
// cross-origin from the Vercel frontend → Azure backend. The trailing
// /api suffix is appended below since every backend route is prefixed.
//
// Local dev: VITE_API_URL is unset so we fall back to "/api" — Vite's
// dev server proxies that to localhost:3001 (see vite.config.ts).
//
// Docker compose: same as local — nginx proxies /api/* to the backend
// container.
const BASE = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL.replace(/\/$/, "")}/api`
  : "/api";

// Pull a Clerk session token if one's available. Clerk's JS SDK
// exposes itself as `window.Clerk` after init; if the user is signed
// in, getToken() resolves to a fresh JWT. If they're not (or Clerk
// hasn't initialized yet), we resolve to null and skip the
// Authorization header — public endpoints don't care.
//
// Retry loop: right after a sign-in modal closes, Clerk needs ~100-500ms
// to populate window.Clerk.session. Without retries the FIRST authed
// request after sign-in often goes out with no token, gets 401, and the
// user sees a red "Failed to load" banner on what should be a smooth
// transition. We retry up to 5× with 300ms backoff (matches the
// LandingPage post-signup pattern). After the loop, if there's still no
// token we resolve null and the caller decides whether to fail loudly.
//
// `skipCache` forces Clerk to mint a brand-new JWT instead of returning
// a cached one. Used by request() on 401-retry to handle mid-session
// token expiration without bothering the user.
async function getClerkToken(skipCache = false): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (w.Clerk?.session?.getToken) {
        const tok = await w.Clerk.session.getToken(
          skipCache ? { skipCache: true } : undefined,
        );
        if (tok) return tok;
      }
    } catch {
      // Clerk not ready / session expired — keep retrying.
    }
    // Skip the wait on the last iteration so we return promptly.
    if (attempt < 4) await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

// --- Client-side cache (in-memory + sessionStorage) ---------------------
//
// Stale-while-revalidate cache for GET requests. The first call to a URL
// populates both an in-memory map and (best-effort) sessionStorage; later
// calls return the cached value INSTANTLY while a background refetch
// updates the cache for the next caller. TTL is keyed off the URL path
// so frequently-refreshed slate endpoints (60s) don't get pinned for as
// long as expensive AI-generated matchup payloads (300s).
//
// Cache key includes METHOD + full URL + Authorization header presence
// so a signed-out → signed-in transition doesn't accidentally serve a
// stale anonymous response to a paid user (or vice versa).
//
// `?refresh=true` (or `refresh=1`) bypasses the cache entirely AND
// invalidates the entry, so the explicit "regenerate" button in the UI
// always hits the network and seeds fresh data for the next caller.
type CacheEntry = { value: unknown; expiresAt: number };
const CACHE_MEM = new Map<string, CacheEntry>();
const CACHE_INFLIGHT = new Map<string, Promise<unknown>>();
const SS_PREFIX = "hoopsniper.api.cache:";

function ttlForPath(path: string): number {
  // Path here is the post-BASE portion (e.g. "/games/upcoming?limit=20").
  if (path.startsWith("/games/upcoming") || path.startsWith("/games?")) {
    return 60_000;
  }
  if (path.startsWith("/games/calibration")) return 300_000;
  if (path.endsWith("/matchup") || path.includes("/matchup?")) return 300_000;
  if (path.endsWith("/lines") || path.includes("/lines?")) return 300_000;
  // Added May 2026 perf audit. /best-bets is one of the costliest
  // endpoints — Dashboard ↔ Best Bets navigation triggered a refetch
  // on every visit. /recent-games is fired twice on each player page
  // (limit=15 for summary, limit=20 for table) — caching dedups the
  // overlap. Both stat-stable on the second-to-second timescale.
  if (path.startsWith("/games/best-bets")) return 60_000;
  if (path.includes("/recent-games")) return 60_000;
  // /elo and /source-accuracy are aggregate snapshots that change
  // only when scores ingest (every 5 min via score-fast-poll) — a
  // 60s cache is safe.
  if (path.startsWith("/elo")) return 60_000;
  if (path.startsWith("/games/source-accuracy")) return 120_000;
  return 0; // not cacheable
}

function cacheKeyFor(path: string, hasAuth: boolean): string {
  return `GET ${path} ${hasAuth ? "auth" : "anon"}`;
}

function readSessionStorage(key: string): CacheEntry | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(SS_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEntry;
    if (typeof parsed.expiresAt !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeSessionStorage(key: string, entry: CacheEntry): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(SS_PREFIX + key, JSON.stringify(entry));
  } catch {
    // QuotaExceededError or similar — drop silently. In-memory cache
    // still works.
  }
}

function deleteSessionStorage(key: string): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.removeItem(SS_PREFIX + key);
  } catch {
    /* ignore */
  }
}

function hasRefreshFlag(path: string): boolean {
  const qs = path.split("?")[1];
  if (!qs) return false;
  const params = new URLSearchParams(qs);
  const v = params.get("refresh");
  return v === "true" || v === "1";
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Global 45s timeout per request. Without this, a wedged Azure
  // backend (Prisma pool exhausted, network blip) hangs ANY page
  // (player detail, ELO, matchups) indefinitely with no error.
  //
  // Why 45s instead of 30s (May 2026 audit): the original 30s budget
  // was tuned for warm Azure B1 (~500ms typical) plus a single 5-30s
  // cold-start tax. In practice the worst-case stack — App Service
  // worker wake (5-15s) + Postgres connection pool re-establishment
  // (1-3s) + serial queries (200-500ms × 2) — could push 30s on a
  // double-cold scenario, producing the recurring "signal timed out"
  // on /elo. 45s adds 15s of headroom without making the bad-case
  // user wait noticeably longer (they'd already be staring at a
  // spinner). Caller can override via `init.signal` if needed.
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? // Modern browsers (Chrome 103+, Firefox 100+, Safari 16+).
        // Falls back below for older user agents.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (AbortSignal as any).timeout(45_000)
      : (() => {
          const c = new AbortController();
          setTimeout(() => c.abort(), 45_000);
          return c.signal;
        })();

  const doFetch = async (token: string | null): Promise<Response> => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...((init?.headers as Record<string, string>) ?? {}),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${BASE}${path}`, {
      ...init,
      headers,
      signal: init?.signal ?? timeoutSignal,
    });
  };

  // Inner: actually run the network round-trip (with the 401 retry &
  // error-envelope handling). Hoisted so the cache wrapper below can
  // call it both for cold reads and background revalidation.
  const performFetch = async (): Promise<T> => {
    let token = await getClerkToken();
    let res = await doFetch(token);

    // 401 retry — Clerk session JWTs expire ~60s; if a request races the
    // expiry, a single skipCache=true refresh almost always recovers
    // invisibly. Without this retry, the user sees "Request failed: 401"
    // on what's actually a transient token race.
    if (res.status === 401) {
      token = await getClerkToken(true);
      if (token) res = await doFetch(token);
    }

    if (!res.ok) {
      // Backend routes are split between two error envelope styles:
      //   { error: "..." }           — most routes (billing, picks, feedback)
      //   { error: true, message: "..." }  — older routes (matchups, analytics)
      // Try BOTH keys before falling back to a generic message. Without
      // this fallback, every 4xx response from the first style of routes
      // surfaced as the unhelpful "Request failed: 401" instead of the
      // actual reason ("subscription required", "auth required", etc.)
      const body = await res.json().catch(() => ({}));
      const reason =
        (typeof body.error === "string" && body.error) ||
        body.message ||
        `Request failed: ${res.status}`;
      throw new Error(reason);
    }
    return res.json() as Promise<T>;
  };

  // ---- Cache layer (GET only) -----------------------------------------
  const method = (init?.method ?? "GET").toUpperCase();
  const ttl = ttlForPath(path);
  const isCacheable = method === "GET" && ttl > 0;

  if (!isCacheable) {
    return performFetch();
  }

  // hasAuth is approximated by Clerk presence — we don't need to mint
  // a token here just to compute the cache key (the actual fetch will).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hasAuth = !!(window as any).Clerk?.session;
  const key = cacheKeyFor(path, hasAuth);

  // Force-refresh: invalidate cache, run fresh, repopulate.
  if (hasRefreshFlag(path)) {
    CACHE_MEM.delete(key);
    deleteSessionStorage(key);
    const value = await performFetch();
    const entry: CacheEntry = { value, expiresAt: Date.now() + ttl };
    CACHE_MEM.set(key, entry);
    writeSessionStorage(key, entry);
    return value;
  }

  // Look up — prefer in-memory; fall back to sessionStorage so soft
  // navigations (back/forward, tab open) hit warm cache instead of
  // refetching everything cold.
  let cached = CACHE_MEM.get(key) ?? null;
  if (!cached) {
    const ss = readSessionStorage(key);
    if (ss) {
      cached = ss;
      CACHE_MEM.set(key, ss);
    }
  }

  // Background revalidation — fire-and-forget. Dedupe per key so a
  // page with two parallel components both reading /api/games/upcoming
  // doesn't double-fetch.
  const revalidate = (): Promise<unknown> => {
    let inflight = CACHE_INFLIGHT.get(key);
    if (inflight) return inflight;
    inflight = performFetch()
      .then((value) => {
        const entry: CacheEntry = { value, expiresAt: Date.now() + ttl };
        CACHE_MEM.set(key, entry);
        writeSessionStorage(key, entry);
        return value;
      })
      .catch((err) => {
        // Don't poison the cache on background failure; just propagate
        // for any awaiter and let the next request retry.
        throw err;
      })
      .finally(() => {
        CACHE_INFLIGHT.delete(key);
      });
    CACHE_INFLIGHT.set(key, inflight);
    return inflight;
  };

  if (cached && cached.expiresAt > Date.now()) {
    // Fresh cache hit — return immediately, no revalidation needed.
    return cached.value as T;
  }

  if (cached) {
    // Stale-while-revalidate: serve the stale value NOW, kick off a
    // background refetch so the next caller sees fresh data.
    void revalidate().catch(() => undefined);
    return cached.value as T;
  }

  // Cold miss — must wait for the network. Dedupe via the same
  // inflight map so concurrent first-callers share the round trip.
  return revalidate() as Promise<T>;
}

// --- Email gate ---
export interface SubscriberSnapshot {
  id: string;
  email: string;
  firstSeenAt: string;
  visits: number;
}
export function postSubscriber(email: string, source?: string) {
  return request<{ data: SubscriberSnapshot }>("/subscribers", {
    method: "POST",
    body: JSON.stringify({ email, source }),
  });
}
export function identifySubscriber(email: string) {
  return request<{ data: { id: string } | null }>("/subscribers/identify", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

// --- Players ---
export interface Player {
  id: string;
  firstName: string;
  lastName: string;
  position: string | null;
  jersey: number | null;
  team: { name: string; abbreviation: string } | null;
  // NBA.com player ID, kept around so the frontend can derive a
  // headshot URL via nbaHeadshotUrl() in components/PlayerAvatar.
  externalId?: string | null;
  _count?: { shots: number };
}

export interface PlayerDetail extends Player {
  seasonTotals: {
    totalShots: number;
    shotsMade: number;
    fgPct: number;
    totalPoints: number;
    totalRebounds: number;
    totalAssists: number;
    totalThrees: number;
    made2pt: number;
    made3pt: number;
    gamesLogged: number;
    // Indicates which data source produced the totals — used by the
    // UI to add a small badge ("season avg" / "shots only") when we
    // couldn't pull real box-score logs.
    pointsSource: "game_logs" | "season_avg" | "shots_fallback";
  };
}

interface PaginatedResponse<T> {
  data: T[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export function fetchPlayers(page = 1, search?: string, limit = 25) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (search) params.set("search", search);
  return request<PaginatedResponse<Player>>(`/players?${params}`);
}

export function fetchPlayer(id: string) {
  return request<{ data: PlayerDetail }>(`/players/${id}`);
}

// --- Shot Chart ---
export interface ShotBin {
  binKey: string;
  centerX: number;
  centerY: number;
  attempts: number;
  makes: number;
  fgPct: number;
  expectedPoints: number;
  sampleSize: number;
}

export interface ZoneBin {
  zone: string;
  attempts: number;
  makes: number;
  fgPct: number;
  expectedPoints: number;
  sampleSize: number;
}

interface ShotChartMeta {
  filteredByDefender?: boolean;
  // Number of Shot rows the API found for this player in the matchup
  // games. NOT the number of shots taken vs the chosen defender —
  // NBA PBP doesn't tag shots with defenders. Use matchupFga/Fgm
  // below for the authoritative shots-against-this-defender numbers.
  defenderShotCount?: number;
  matchupGameCount?: number;
  // Authoritative matchup totals from PlayerDefenderMatchup
  // (NBA boxscorematchupsv3 — shots taken specifically when this
  // defender was the primary on this shooter).
  matchupFga?: number;
  matchupFgm?: number;
  matchupThreesAttempted?: number;
  matchupThreesMade?: number;
  matchupPoints?: number;
  matchupMinutes?: number;
  // Raw shot coordinates returned only in defender-filter mode so the
  // chart can render individual dots. May contain FEWER shots than
  // matchupFga if PBP coverage is incomplete for some matchup games.
  rawShots?: RawShot[];
}

type ShotChartResponse =
  | { data: { mode: "hex"; bins: ShotBin[] } & ShotChartMeta }
  | { data: { mode: "zone"; zones: ZoneBin[] } & ShotChartMeta };

export function fetchShotChart(
  playerId: string,
  zone: "hex" | "zone" = "hex",
  defenderId?: string,
) {
  const qs = new URLSearchParams({ zone });
  if (defenderId) qs.set("defenderId", defenderId);
  return request<ShotChartResponse>(`/players/${playerId}/shotchart?${qs.toString()}`);
}

// --- On/Off ---
export interface OnOffData {
  playerId: string;
  on: { stints: number; teamPoints: number; opponentPoints: number; netPoints: number; netRatingPer100: number };
  off: { stints: number; teamPoints: number; opponentPoints: number; netPoints: number; netRatingPer100: number };
  delta: number;
  sampleSize: number;
}

export function fetchOnOff(playerId: string) {
  return request<{ data: OnOffData }>(`/players/${playerId}/onoff`);
}

// --- Recent games (per-game stat breakdown) ---
//
// Shape: full ESPN-style box-score row for each of the player's most
// recent N games. Required base stats (points, rebounds, assists,
// threes, minutes, fg/ft) are always populated; the extended fields
// (steals, blocks, turnovers, fouls, oreb/dreb, +/-, 3PA) are nullable
// because older PlayerGameLog rows pre-date the richer ingestion.
// Newer rows have all fields filled.
export interface PlayerRecentGame {
  gameId: string;
  date: string;
  opponent: string;
  isHome: boolean;
  result: "W" | "L" | null;
  teamScore: number | null;
  opponentScore: number | null;
  minutes: number;
  points: number;
  rebounds: number;
  assists: number;
  steals: number | null;
  blocks: number | null;
  turnovers: number | null;
  personalFouls: number | null;
  offensiveReb: number | null;
  defensiveReb: number | null;
  fgMade: number;
  fgAttempted: number;
  threesMade: number;
  threesAttempted: number | null;
  ftMade: number;
  ftAttempted: number;
  plusMinus: number | null;
  // Derived shorthand kept for backwards compat with existing consumers
  // (the X-card chart on pickSelector reads `threes` and `pra`).
  threes: number;
  pra: number;
}
// Window summary — averages over the same N games being returned in
// `games`. Lets the player page show "last 5 / 10 / 15 / 20" rich
// stat cards (TS%, 2P%, 3P%, FT%, FGA, FTA, +/-, etc.) without a
// second round-trip. Stats sourced from extended fields that aren't
// populated on every row come back null when the sample doesn't
// cover the full window — `coverage` reports how many rows
// contributed to each so the UI can flag thin samples.
export interface PlayerWindowSummary {
  windowSize: number;
  ppg: number;
  rpg: number;
  apg: number;
  spg: number | null;
  bpg: number | null;
  topg: number | null;
  pfpg: number | null;
  plusMinus: number | null;
  mpg: number;
  threesMadePerGame: number;
  threesAttPerGame: number | null;
  twosMadePerGame: number | null;
  twosAttPerGame: number | null;
  fgMadePerGame: number;
  fgAttPerGame: number;
  ftMadePerGame: number;
  ftAttPerGame: number;
  fgPct: number | null;
  threePct: number | null;
  twoPct: number | null;
  ftPct: number | null;
  truShootingPct: number | null;
  // Whole-number window totals — the UI shows these on the splits
  // cards because per-game decimals like "0.6/0.7 FT" read as a bug
  // even though they're correct averages. Totals are unambiguous.
  totals: {
    fgMade: number;
    fgAttempted: number;
    threesMade: number;
    threesAttempted: number | null;
    twosMade: number | null;
    twosAttempted: number | null;
    ftMade: number;
    ftAttempted: number;
    fgGames: number;
    threesGames: number;
    ftGames: number;
  };
  coverage: {
    steals: number;
    blocks: number;
    turnovers: number;
    personalFouls: number;
    plusMinus: number;
    threesAttempted: number;
  };
}
export interface PlayerRecentGamesResponse {
  data: {
    player: { id: string; name: string };
    games: PlayerRecentGame[];
    summary: PlayerWindowSummary;
    pagination?: {
      offset: number;
      limit: number;
      total: number;
      hasMore: boolean;
    };
  };
}
export function fetchPlayerRecentGames(
  playerId: string,
  limit = 20,
  offset = 0,
) {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  return request<PlayerRecentGamesResponse>(
    `/players/${playerId}/recent-games?${params.toString()}`,
  );
}

// --- Single-game raw shots (for click-to-isolate on the player page) ---
export interface RawShot {
  x: number;
  y: number;
  made: boolean;
  shotType: string;
  shotZone: string | null;
  shotDistance: number | null;
}
export interface GameShotsResponse {
  data: { gameId: string; shots: RawShot[]; source?: "db" | "fetched" };
}
export function fetchPlayerGameShots(playerId: string, gameId: string) {
  return request<GameShotsResponse>(
    `/players/${playerId}/game-shots?gameId=${encodeURIComponent(gameId)}`,
  );
}
// On-demand re-fetch from NBA.com when the DB has no shot data for
// a game. Called when the user explicitly asks to "try fetching"
// after seeing the empty-chart placeholder.
export function triggerPlayerGameShotsFetch(playerId: string, gameId: string) {
  return request<GameShotsResponse>(
    `/players/${playerId}/game-shots/fetch?gameId=${encodeURIComponent(gameId)}`,
    { method: "POST" },
  );
}

// --- WOWY ---
export interface WowySplit {
  stints: number;
  teamPoints: number;
  opponentPoints: number;
  netPoints: number;
  netRatingPer100: number;
}

export interface WowyData {
  playerA: string;
  playerB: string;
  bothOn: WowySplit;
  aOnBOff: WowySplit;
  aOffBOn: WowySplit;
  bothOff: WowySplit;
  synergy: number;
  sampleSize: number;
}

export function fetchWowy(playerA: string, playerB: string) {
  return request<{ data: WowyData }>(`/analytics/wowy?playerA=${playerA}&playerB=${playerB}`);
}

// --- Matchups ---
export interface MatchupData {
  offPlayerId: string;
  defPlayerId: string;
  totalContestedShots: number;
  contestedMakes: number;
  contestedFgPct: number;
  pointsScored: number;
  pointsPerShot: number;
  zoneBreakdown: Array<{ zone: string; attempts: number; makes: number; fgPct: number; pointsScored: number }>;
  shotTypeDistribution: Record<string, number>;
  source?: "local" | "local-aggregate" | "nba-live" | "empty";
  gamesPlayed?: number;
  partialPoss?: number;
  matchupMinutes?: number;
  // When source === "local-aggregate", which seasons our local
  // PlayerDefenderMatchup data covered for the pair.
  seasons?: string[];
  // When source === "nba-live", which season the live API actually
  // hit (might be a fallback older season if the current season
  // returned no rows for the pair).
  liveSeason?: string;
  reason?: string;
}

export function fetchMatchup(offPlayer: string, defPlayer: string) {
  return request<{ data: MatchupData }>(`/matchups?offPlayer=${offPlayer}&defPlayer=${defPlayer}`);
}

// --- Estimator ---
export interface EstimateResult {
  metric: string;
  mean: number;
  median: number;
  stdDev: number;
  confidenceInterval: [number, number];
  threshold?: number;
  probabilityOverThreshold?: number;
  expectedValue: number;
}

export function fetchEstimate(payload: {
  playerId: string;
  opponentTeamId?: string;
  metric: "points" | "3pm" | "fg%";
  threshold?: number;
}) {
  return request<{ data: EstimateResult; disclaimer: string }>("/analytics/estimate", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

// --- ELO ---
export interface EloRow {
  teamId: string;
  teamName: string;
  abbreviation: string;
  rating: number;
  gamesPlayed: number;
  lastGameDate: string | null;
  trend5: number;
  trendDirection: "up" | "down" | "flat";
}
export function fetchElo() {
  return request<{ data: EloRow[] }>("/elo");
}
export interface EloHistoryRow {
  gameId: string;
  gameDate: string;
  season: string | null;
  isHome: boolean;
  opponent: { id: string; abbreviation: string; name: string };
  selfScore: number | null;
  oppScore: number | null;
  won: boolean;
  marginOfVictory: number;
  preRating: number;
  postRating: number;
  delta: number;
  opponentRating: number;
  expectedWinProb: number;
  reason: string;
  espnGameId: string | null;
  espnUrl: string;
}
export interface EloHistoryResponse {
  data: {
    team: { id: string; name: string; abbreviation: string };
    currentRating: number | null;
    gamesPlayed: number;
    history: EloHistoryRow[];
  };
}
export function fetchEloHistory(teamId: string, season?: string) {
  const q = season ? `?season=${encodeURIComponent(season)}` : "";
  return request<EloHistoryResponse>(`/elo/${teamId}/history${q}`);
}

// --- Form ---
export interface FormSummaryResponse {
  data: {
    teamId?: string;
    teamName?: string;
    summary: string;
    generatedBy?: string;
    stats?: {
      wins: number;
      losses: number;
      weightedWinPct: number;
      avgMargin: number;
      avgOpponentRating: number;
      tags: string[];
    };
    injuryNotes?: string[];
  };
  cached?: boolean;
}
export function fetchTeamForm(teamId: string, refresh = false) {
  return request<FormSummaryResponse>(`/form/${teamId}${refresh ? "?refresh=1" : ""}`);
}

// (Markets / Drift / Bot endpoints removed — predictions-only product.)

// --- Upcoming Games ---
export interface SeriesContext {
  // 1-indexed position of this game within the playoff series.
  gameNumber: number;
  homeWins: number;
  awayWins: number;
  leaderAbbr: string | null;
  // "CLE LEADS 3-2" / "TIED 2-2" / "" (Game 1, no prior). Caller
  // typically pairs with "GAME N" for the full chip.
  description: string;
}

export interface UpcomingGame {
  id: string;
  date: string;
  homeTeam: { id: string; name: string; abbreviation: string };
  awayTeam: { id: string; name: string; abbreviation: string };
  homeScore: number | null;
  awayScore: number | null;
  isFinal: boolean;
  hasAnalysis: boolean;
  mismatchScoreHome: number | null;
  mismatchScoreAway: number | null;
  summaryPreview?: string;
  // Present only for playoff games. Null for regular-season games and
  // for playoff games where the team-pair has no recent H2H history
  // in the DB.
  series?: SeriesContext | null;
}
export function fetchUpcomingGames(limit = 20) {
  return request<{ data: UpcomingGame[] }>(`/games/upcoming?limit=${limit}`);
}

// One row in the curated Best Bets list. Server-side filtered to only
// include picks where the model edge ≥ "strong" threshold AND at least
// one independent confirmation (sharp money OR ≥1 editorial expert
// source) agrees. Picks where signals fade the model are excluded.
export interface BestBet {
  gameId: string;
  gameLabel: string; // e.g. "BOS @ PHI"
  gameDate: string; // ISO
  playerId: string;
  playerName: string;
  headshotUrl: string | null;
  teamAbbr: string;
  stat: StatKind;
  side: "over" | "under";
  bookLine: number;
  bookSource: string;
  modelMid: number;
  modelLow: number;
  modelHigh: number;
  edge: number; // signed: positive → model says over
  sharpAgreement: boolean;
  expertAgree: number;
  expertDisagree: number;
  expertTopRationale: string | null;
  score: number; // composite ranking, higher = better
  rationale: string; // concatenated signal summary
  // Strength tier from edge magnitude. Drives the primary sort order
  // — STRONG always ranks above MODERATE, regardless of signal stack
  // or composite score.
  strengthTier: "strong" | "moderate" | "lean";
}

// Game-level best bets (totals / spreads / moneyline). Surfaced
// alongside player props in the same Best Bets view.
export interface BestGameBet {
  gameId: string;
  gameLabel: string;
  gameDate: string;
  market: "total" | "spread" | "moneyline";
  side: "over" | "under" | "home" | "away";
  bookLine: number; // for moneyline this is implied probability
  bookSource: string;
  modelValue: number;
  edge: number;
  score: number;
  rationale: string;
}

export function fetchBestBets() {
  return request<{
    data: BestBet[];
    totalQualifying: number;
    gameBets: BestGameBet[];
    totalQualifyingGames: number;
  }>(`/games/best-bets`);
}

// One expert source's pick on the same prop, surfaced inside the
// per-pick analysis dropdown so the user can see WHO is agreeing /
// disagreeing and WHY (their rationale snippet, link to the article).
export interface PickExpertEntry {
  source: string;
  side: "over" | "under" | "unknown";
  rationale: string | null;
  url: string | null;
  agrees: boolean;
  capturedAt: string;
}

// Cross-stat expert coverage — same player, different stat. Useful
// when no expert wrote about the exact (player, stat) the model
// picked but several covered the player on other markets.
export interface PickRelatedExpertEntry {
  source: string;
  stat: StatKind;
  side: "over" | "under" | "unknown";
  line: number | null;
  rationale: string | null;
  url: string | null;
  capturedAt: string;
}

// On-demand long-form analysis for a single pick (drives the dropdown
// on Today's Best Bets). The `analysis` field is multiple paragraphs
// of plain text — split on `\n\n+` for rendering. `experts` lists every
// independent source that took a side on this exact prop;
// `relatedExperts` lists picks on the same player but different stats
// (informational only — not in agree/fade tally).
export function fetchPickAnalysis(args: {
  gameId: string;
  playerId: string;
  stat: StatKind;
  side: "over" | "under";
}) {
  const qs = new URLSearchParams({
    gameId: args.gameId,
    playerId: args.playerId,
    stat: args.stat,
    side: args.side,
  }).toString();
  return request<{
    analysis: string;
    experts: PickExpertEntry[];
    relatedExperts: PickRelatedExpertEntry[];
    cached: boolean;
  }>(`/picks/analysis?${qs}`);
}

export type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

export interface StatProjection {
  stat: StatKind;
  baseline: number;
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Per-stat last-N averages from per-game logs. Present for non-points
  // stats so the rationale can show stat-relevant recents (APG/RPG/3PG)
  // instead of always-PPG when the headline pick isn't points.
  last10?: number;
  last5?: number;
  last3?: number;
  // Best-priority book line currently offering this prop. The user pays
  // attention to this value as their wagering target.
  bookLine?: {
    value: number;
    book: string;
    capturedAt: string;
    // True when the line is the FROZEN PREGAME value (first capture
    // before tipoff). False/missing when it's a live in-game line
    // that has drifted from the pregame value. Frontend uses this to
    // render pregame lines normally and live lines in a distinct
    // (warning) color so the user knows which they're looking at.
    isPregame?: boolean;
  } | null;
  // ALL books currently offering this prop. Powers the multi-book
  // consensus signal in the strength badge.
  bookLines?: Array<{ book: string; line: number; oddsAmerican?: number | null }>;
  // First-captured line for this prop, locked at the player's first
  // PlayerPropPrediction snapshot. Used to detect line movement.
  firstBookLine?: { value: number; book: string; capturedAt: string } | null;
  // Derived market signal — multi-book consensus + line movement +
  // expert article consensus. Powers the strength upgrade/downgrade
  // beyond the raw edge band.
  marketSignal?: {
    bookCount: number;
    booksAtConsensus: number;
    medianLine: number;
    spread: number;
    movementDelta: number | null;
    sharpAgreement: boolean | null;
    // Number of independent expert sources (Reddit r/sportsbook etc.)
    // that took the SAME side as the model. Counts as confirmation;
    // strength upgrade fires when this is ≥ 2 alongside a real edge.
    expertAgree?: number;
    // Number of expert sources taking the OPPOSITE side. When this
    // exceeds expertAgree by 2+ we downgrade tier — the experts are
    // collectively fading the model's read.
    expertDisagree?: number;
    expertTopRationale?: string | null;
  } | null;
}

export interface UsageBoost {
  points: number;
  rebounds: number;
  assists: number;
  threes: number;
  reason: string;
}

export interface PlayerScoringProjection {
  playerId: string;
  name: string;
  headshotUrl?: string | null;
  team: "home" | "away";
  teamAbbr?: string;
  recentPpg: number;
  baselinePpg: number;
  ppgSeason: number;
  ppgLast10: number;
  ppgLast5: number;
  ppgLast3: number;
  primaryZone: string | null;
  primaryZoneShare: number;
  // Points projection (kept at top level for backwards compat).
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  rationaleSummary: string;
  projectionVersion: string;
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Multi-stat projections (points/rebounds/assists/threes/PRA).
  projections?: StatProjection[];
  usageBoost?: UsageBoost;
}

export interface ModelProjectionSummary {
  favoredTeam: "home" | "away";
  favoriteName: string;
  homeWinProb: number;
  favoriteWinProb: number;
  impliedMargin: number;
  impliedTotal: number;
  marginRange: { low: number; high: number };
  totalRange: { low: number; high: number };
  notes: string[];
}

export interface MatchupFullResponse {
  data: {
    summary: string;
    homeMismatchScore: number;
    awayMismatchScore: number;
    homeOffenseTendencies: { zone: string; share: number; ePts: number; attempts: number }[];
    awayOffenseTendencies: { zone: string; share: number; ePts: number; attempts: number }[];
    homeDefenseTendencies: { zone: string; share: number; ePts: number; attempts: number }[];
    awayDefenseTendencies: { zone: string; share: number; ePts: number; attempts: number }[];
    injuryAdjustedNotes?: string | null;
    playerProjections?: PlayerScoringProjection[] | null;
    modelProjection?: ModelProjectionSummary | null;
    game?: {
      id: string;
      date: string;
      homeTeam: { id: string; name: string; abbreviation: string };
      awayTeam: { id: string; name: string; abbreviation: string };
      homeScore: number | null;
      awayScore: number | null;
      isFinal: boolean;
    } | null;
  };
  cached: boolean;
}
export function fetchGameMatchup(id: string, refresh = false) {
  return request<MatchupFullResponse>(`/games/${id}/matchup${refresh ? "?refresh=1" : ""}`);
}

// --- Sportsbook lines ---
export type LineMarket =
  | "spread"
  | "total"
  | "h2h"
  | "player_points"
  | "player_rebounds"
  | "player_assists"
  | "player_threes"
  | "player_pra";

export interface BookLine {
  book: string;
  market: LineMarket;
  team?: string;
  line?: number;
  side?: "over" | "under" | "home" | "away";
  playerId?: string;
  playerName?: string;
  playerTeam?: string;
  isAlternate?: boolean;
  oddsAmerican?: number;
  fetchedAt: string;
}

export interface GameLines {
  gameId: string;
  homeTeam: string;
  awayTeam: string;
  spread: BookLine[];
  total: BookLine[];
  h2h: BookLine[];
  playerProps: Record<string, BookLine[]>;
  fetchedAt: string;
  errors: string[];
}

export function fetchGameLines(id: string, refresh = false) {
  return request<{ data: GameLines | null; cached: boolean }>(
    `/games/${id}/lines${refresh ? "?refresh=1" : ""}`,
  );
}

// --- Calibration ---
export interface CalibrationSummary {
  reconciledCount: number;
  rollingTotalMae: number;
  rollingMarginMae: number;
  rollingBrier: number;
  rollingWinPct: number;
  totalOffsetActive: number;
  marginScaleActive: number;
  winProbBlendActive: number;
  // Per-feature context coefficients fitted from reconciled games.
  // Each game's actual correction is composed from these slopes
  // applied to the game's specific context — so the displayed
  // calibration is no longer a single rigid scalar.
  contextSlopes?: {
    paceTotal: number;
    paceMargin: number;
    b2bTotal: number;
    b2bMargin: number;
    offRatingTotal: number;
    offRatingMargin: number;
    defRatingTotal: number;
    defRatingMargin: number;
    starOutTotal: number;
    starOutMargin: number;
    restDiffTotal: number;
    restDiffMargin: number;
    h2hTotal: number;
    h2hMargin: number;
    formDiffTotal: number;
    formDiffMargin: number;
  };
  contextSamples?: {
    pace: number;
    b2b: number;
    offRating: number;
    defRating: number;
    starOut: number;
    restDiff: number;
    h2h: number;
    formDiff: number;
  };
  recentGames: Array<{
    gameId: string;
    predictedTotal: number;
    actualTotal: number;
    predictedMargin: number;
    actualMargin: number;
    pickedWinner: boolean;
  }>;
}
export function fetchCalibration() {
  return request<{ data: CalibrationSummary }>("/games/calibration");
}
