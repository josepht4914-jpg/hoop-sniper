import { checkedBoard, checkedLines, scheduleGame, isRow } from "./lib/boardPayload";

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

// Admin token (operator console only). The site is free and has no
// user accounts; the sole credential is the shared ADMIN_TOKEN the
// operator pastes into the Admin page, persisted in localStorage and
// sent as the x-admin-token header. Public endpoints ignore it.
const ADMIN_TOKEN_KEY = "hoopsniper.adminToken";

export function getAdminToken(): string | null {
  try {
    return localStorage.getItem(ADMIN_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAdminToken(token: string | null): void {
  try {
    if (token && token.trim().length > 0) {
      localStorage.setItem(ADMIN_TOKEN_KEY, token.trim());
    } else {
      localStorage.removeItem(ADMIN_TOKEN_KEY);
    }
  } catch {
    /* private-mode storage failures are fine — admin just re-enters */
  }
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
//
// `?refresh=true` (or `refresh=1`) bypasses the cache entirely AND
// invalidates the entry, so the explicit "regenerate" button in the UI
// always hits the network and seeds fresh data for the next caller.
type CacheEntry = { value: unknown; expiresAt: number };
const CACHE_MEM = new Map<string, CacheEntry>();
const CACHE_INFLIGHT = new Map<string, Promise<unknown>>();
const SS_PREFIX = "hoopsniper.api.cache:v2:";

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
  // 30s (down from 60s): post-game box scores land within seconds of
  // ingest, and the server now sends Cache-Control on this endpoint —
  // the shorter client TTL keeps the two layers from compounding.
  if (path.includes("/recent-games")) return 30_000;
  // /elo and /source-accuracy are aggregate snapshots that change
  // only when scores ingest (every 5 min via score-fast-poll) — a
  // 60s cache is safe.
  if (path.startsWith("/elo")) return 60_000;
  if (path.startsWith("/games/source-accuracy")) return 120_000;
  // Roster and profile views share requests on duplicate mounts and
  // short back/forward visits. Do not persist free-text search queries.
  if (path.startsWith("/players?") && !path.includes("search=")) return 60_000;
  if (/^\/players\/[^/?]+(?:\/(?:shotchart|onoff)(?:\?|$)|$)/.test(path)) return 30_000;
  return 0; // not cacheable
}

// The primary API uses Central calendar days. Partition the browser HTTP
// cache, session storage and in-flight requests at the same boundary.
const slateDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
});
export function centralSlateDay(now: Date): string {
  return slateDate.format(now);
}

function cacheKeyFor(path: string): string {
  return `GET ${path}`;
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

export function apiTimeout(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

export function requestBudget(path: string, method = "GET"): number {
  if (method !== "GET" || path.startsWith("/picks/analysis") || path.startsWith("/form/") ||
      path === "/games/best-bets" || /^\/games\/[^/]+\/matchup(?:\?|$)/.test(path)) return 45_000;
  if (path.startsWith("/matchups?") || path.includes("/lines")) return 25_000;
  return 12_000;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const isBoard = path.startsWith("/games/upcoming?") || path === "/games/best-bets";
  const resource = isBoard
    ? path + (path.includes("?") ? "&" : "?") + "slateDay=" + centralSlateDay(new Date())
    : path;
  // Keep simple public GETs free of JSON / admin headers. Both trigger
  // cross-origin OPTIONS. The operator pages send their own credentials.
  const doFetch = (): Promise<Response> => {
    const headers = new Headers(init?.headers);
    if (init?.body != null && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    // Apply timeouts only to network requests. A cached hit shouldn't
    // allocate a timer. Analysis and external provider calls can take
    // longer than a database read, especially on the first visit.
    return fetch(`${BASE}${resource}`, {
      ...init,
      headers,
      signal: init?.signal ?? apiTimeout(requestBudget(path, method)),
    });
  };

  // Inner: actually run the network round-trip with error-envelope
  // handling. Hoisted so the cache wrapper below can call it both for
  // cold reads and background revalidation.
  const isMatchup = /^\/games\/[^/]+\/matchup(?:\?|$)/.test(path);
  const isLines = /^\/games\/[^/]+\/lines(?:\?|$)/.test(path);
  const checkedPayload = (body: unknown): T => {
    // Validate the same fields on network and cached reads. An HTTP 200
    // with a bad row should activate the independent NBA view, never crash it.
    if (path === "/elo" || path.startsWith("/players?")) {
      const invalid = () => new Error("Invalid data feed");
      if (!isRow(body) || body.error || !Array.isArray(body.data)) throw invalid();
      if (path.startsWith("/players?") && body.pagination != null) {
        if (!isRow(body.pagination)) throw invalid();
        for (const field of ["totalPages", "page", "limit", "total"]) {
          const value = body.pagination[field];
          if (value != null && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) throw invalid();
        }
      }
      for (const item of body.data) {
        if (!isRow(item)) throw invalid();
        if (path === "/elo") {
          if (typeof item.teamId !== "string" || !item.teamId || typeof item.teamName !== "string" ||
              typeof item.abbreviation !== "string" || !Number.isFinite(item.rating) ||
              !Number.isFinite(item.trend5) || !Number.isInteger(item.gamesPlayed)) throw invalid();
        } else if (typeof item.id !== "string" || !item.id || typeof item.firstName !== "string" ||
                   typeof item.lastName !== "string" ||
                   (item.externalId != null && typeof item.externalId !== "string") ||
                   (item.position != null && typeof item.position !== "string") ||
                   (item.jersey != null && !Number.isSafeInteger(item.jersey)) ||
                   (item.team != null &&
                   (!isRow(item.team) || typeof item.team.abbreviation !== "string" ||
                    typeof item.team.name !== "string"))) throw invalid();
      }
    }
    if (/^\/elo\/[^/]+\/history(?:\?|$)/.test(path)) {
      if (!isRow(body) || body.error || !isRow(body.data) || !isRow(body.data.team) ||
          body.data.team.id !== path.split("/")[2] || typeof body.data.team.abbreviation !== "string" ||
          typeof body.data.team.name !== "string" || !Array.isArray(body.data.history) ||
          !body.data.history.every(row => isRow(row) && typeof row.gameId === "string" &&
            typeof row.gameDate === "string" && Number.isFinite(Date.parse(row.gameDate)) &&
            isRow(row.opponent) && typeof row.opponent.abbreviation === "string" &&
            Number.isFinite(row.delta) && Number.isFinite(row.expectedWinProb) &&
            Number.isFinite(row.opponentRating) && Number.isFinite(row.postRating) &&
            (row.espnLookup == null || typeof row.espnLookup === "string"))) {
        throw new Error("Invalid rating history");
      }
    }
    if (isBoard) return checkedBoard(body, path.startsWith("/games/upcoming?")) as T;
    if (isMatchup) {
      if (!isRow(body) || !isRow(body.data) || !isRow(body.data.game) || body.error ||
          body.data.game.id !== path.split("/")[2] || typeof body.data.summary !== "string") {
        throw new Error("Matchup unavailable");
      }
      const model = body.data.modelProjection;
      if (model != null && (!isRow(model) || !Number.isFinite(model.impliedTotal) ||
          !Number.isFinite(model.impliedMargin) || !Number.isFinite(model.homeWinProb) ||
          !Number.isFinite(model.favoriteWinProb))) throw new Error("Matchup unavailable");
      return { ...body, data: { ...body.data, game: scheduleGame(body.data.game) } } as T;
    }
    if (isLines) return checkedLines(body, path.split("/")[2]) as T;
    return body as T;
  };
  const performFetch = async (): Promise<T> => {
    const res = await doFetch();

    // Older API releases sometimes return internal provider and database
    // diagnostics. Do not render them, including in expanded analysis.
    if (res.status >= 500) throw new Error("Data temporarily unavailable. Please try again shortly.");
    if (!res.ok) {
      // Backend routes are split between two error envelope styles:
      //   { error: "..." }           — most routes (picks, feedback)
      //   { error: true, message: "..." }  — older routes (matchups, analytics)
      // Try BOTH keys before falling back to a generic message. Without
      // this fallback, every 4xx response from the first style of routes
      // surfaced as the unhelpful "Request failed: 401" instead of the
      // actual reason ("invalid admin token", etc.)
      const body = await res.json().catch(() => ({}));
      const reason =
        (typeof body.error === "string" && body.error) ||
        body.message ||
        `Request failed: ${res.status}`;
      throw new Error(reason);
    }
    return checkedPayload(await res.json());
  };

  // ---- Cache layer (GET only) -----------------------------------------
  const ttl = ttlForPath(path);
  const isCacheable = method === "GET" && ttl > 0;

  if (!isCacheable) {
    return performFetch();
  }

  // A refresh updates the same entry as a normal read. Invalidate any
  // prior request's right to populate the cache if it settles afterwards.
  const params = new URLSearchParams(resource.split("?")[1]);
  const force = hasRefreshFlag(path);
  if (force) params.delete("refresh");
  const key = cacheKeyFor(path.split("?")[0] + (params.toString() ? "?" + params : ""));
  if (force) {
    CACHE_MEM.delete(key);
    deleteSessionStorage(key);
    CACHE_INFLIGHT.delete(key);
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
        if (CACHE_INFLIGHT.get(key) !== inflight) return value;
        if (isLines) {
          const lines = (value as { data: GameLines }).data;
          // Recheck empty markets on the next visit. A transient provider
          // outage can also arrive as an ordinary, empty 200 response.
          if (![lines.spread, lines.total, lines.h2h, ...Object.values(lines.playerProps ?? {})]
              .some(market => Array.isArray(market) && market.length)) return value;
        }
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
        if (CACHE_INFLIGHT.get(key) === inflight) CACHE_INFLIGHT.delete(key);
      });
    CACHE_INFLIGHT.set(key, inflight);
    return inflight;
  };

  if (cached && cached.expiresAt > Date.now()) {
    // The session can contain entries from a previous, less strict client.
    try {
      return checkedPayload(cached.value);
    } catch {
      CACHE_MEM.delete(key);
      deleteSessionStorage(key);
      cached = null;
    }
  }

  // A stale schedule, Elo rating or prop list can present yesterday's results
  // as current, and silently mask an outage. Wait for the latest response.
  if (cached && !isBoard && !isMatchup && !isLines && !path.startsWith("/players") && !path.startsWith("/elo")) {
    // Stale-while-revalidate: serve the stale value NOW, kick off a
    // background refetch so the next caller sees fresh data.
    void revalidate().catch(() => undefined);
    return cached.value as T;
  }

  // Cold miss — must wait for the network. Dedupe via the same
  // inflight map so concurrent first-callers share the round trip.
  return revalidate() as Promise<T>;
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
  // Supplied only when the roster service verified the player's ESPN identity.
  espnId?: string | null;
  directoryOnly?: boolean;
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

export function fetchPlayers(page = 1, search?: string, limit = 25, directory = false) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (search) params.set("search", search);
  if (directory) params.set("directory", "1");
  return request<PaginatedResponse<Player> & { rosterChecked?: string; rosterUnmatched?: number }>(`/players?${params}`);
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
  isHome: boolean | null; // Unresolved team affiliation after a trade.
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
  before?: string,
) {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  if (before) params.set("before", before);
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
  trackedPoints?: number;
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
  espnLookup?: string;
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
  return request<EloHistoryResponse>(`/elo/${teamId}/history${q}`).then(({ data }) => ({
    data: {
      ...data,
      history: data.history.map(row => row.espnLookup?.startsWith("/elo/espn/")
        ? { ...row, espnUrl: BASE + row.espnLookup }
        : row),
    },
  }));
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
  projectionVersion?: string;
  observedAt?: string;
  generatedAt?: string;
  isPregame?: boolean;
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
  observedAt?: string;
  generatedAt?: string;
  isPregame?: boolean;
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
    _source?: string;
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
    source?: Pick<BestBet, "gameDate" | "generatedAt" | "observedAt" | "projectionVersion" |
      "bookSource" | "bookLine" | "modelLow" | "modelMid" | "modelHigh">;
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
  issuedTip?: string;
  markets?: { observedAt: string; homeSpread?: number; spreadBook?: string; total?: number; totalBook?: string };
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
    generatedAt?: string;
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
  tip?: string;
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
  adaptiveMode?: "diagnostic-only";
  projectionVersion?: string;
  reconciledCount: number;
  rollingSampleSize?: number;
  rollingTotalMae: number;
  rollingMarginMae: number;
  rollingBrier: number;
  rollingPickCount?: number;
  rollingWinPct: number | null;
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
    pickedWinner: boolean | null;
  }>;
}
export function fetchCalibration() {
  return request<{ data: CalibrationSummary }>("/games/calibration");
}
