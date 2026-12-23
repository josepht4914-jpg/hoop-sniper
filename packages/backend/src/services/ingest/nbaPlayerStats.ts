// NBA.com Stats — per-player season + recent averages.
//
// Replaces the "rough PPG from shot makes" approximation that was driving
// player-prop projections. Real PPG from NBA.com includes free throws and
// uses the league's own gamesPlayed denominator, so projections track
// actual scoring instead of being miscalibrated by sparse PBP coverage.
//
// Same endpoint family as nbaAdvancedStats (leaguedashplayerstats), three
// scopes: season, last 15, last 5.

import prisma from "../../db";
import { readStatsTable, toFloat } from "./nbaStatsFeed";

const STATS_URL = "https://stats.nba.com/stats/leaguedashplayerstats";

const STATS_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
  Connection: "keep-alive",
};

export interface PlayerStatsResult {
  scope: string;
  playersUpdated: number;
  errors: string[];
}

const SCOPES: Array<{ scope: string; lastN: number }> = [
  { scope: "season", lastN: 0 },
  { scope: "last15", lastN: 15 },
  { scope: "last5", lastN: 5 },
];

export async function ingestNbaPlayerStats(opts: {
  fetchImpl?: typeof fetch;
  season?: string;
} = {}): Promise<{ results: PlayerStatsResult[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const season = opts.season ?? currentSeason();
  const results: PlayerStatsResult[] = [];
  for (const { scope, lastN } of SCOPES) {
    const r = await fetchAndStoreScope(fetchImpl, season, scope, lastN);
    results.push(r);
  }
  return { results };
}

// Build the full param set for leaguedashplayerstats. The endpoint is
// strict — every "filter slot" must be present even when blank or it
// 500s. We parameterize MeasureType so the same builder can request
// the Base box-score columns AND the Advanced columns (USG_PCT, AST_PCT)
// in two separate calls per scope.
function buildParams(season: string, lastN: number, measureType: "Base" | "Advanced"): URLSearchParams {
  return new URLSearchParams({
    LastNGames: String(lastN),
    LeagueID: "00",
    MeasureType: measureType,
    PerMode: "PerGame",
    Period: "0",
    PaceAdjust: "N",
    PlusMinus: "N",
    Rank: "N",
    Season: season,
    SeasonType: "Regular Season",
    TeamID: "0",
    PlayerExperience: "",
    PlayerPosition: "",
    StarterBench: "",
    DraftYear: "",
    DraftPick: "",
    College: "",
    Country: "",
    Height: "",
    Weight: "",
    GameSegment: "",
    Period_2: "",
    SeasonSegment: "",
    Outcome: "",
    Location: "",
    Month: "0",
    OpponentTeamID: "0",
    VsConference: "",
    VsDivision: "",
  });
}

// Standard shooting and usage rates are fractions. Missing and invalid
// optional measurements should both use the consumer's null fallback.
function optionalStat(value: unknown, maximum = Infinity): number | null {
  const n = toFloat(value);
  return n !== null && n >= 0 && n <= maximum ? n : null;
}

// Fetch the Advanced MeasureType for a scope and return a map of
// PLAYER_ID → usagePct (0..100). Best-effort: a failure here returns
// an empty map and the Base ingest still runs without usagePct rather
// than failing the whole scope.
async function fetchAdvancedUsage(
  fetchImpl: typeof fetch,
  season: string,
  lastN: number,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const params = buildParams(season, lastN, "Advanced");
  const url = `${STATS_URL}?${params.toString()}`;
  const res = await fetchWithTimeout(url, fetchImpl, 15_000);
  if (!res || !res.ok) return out;
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return out;
  }
  const dash = readStatsTable(json, "LeagueDashPlayerStats");
  if (!dash) return out;
  const playerIdIdx = dash.headers.indexOf("PLAYER_ID");
  const usgIdx = dash.headers.indexOf("USG_PCT");
  if (playerIdIdx < 0 || usgIdx < 0) return out;
  for (const row of dash.rowSet) {
    const pid = String(row[playerIdIdx] ?? "");
    if (!pid) continue;
    const raw = optionalStat(row[usgIdx], 1);
    if (raw === null) continue;
    // NBA returns USG_PCT as a fraction (0..1). The archetype gates
    // and downstream consumers expect a percentage (0..100), so scale
    // here once at the ingest boundary.
    out.set(pid, raw * 100);
  }
  return out;
}

async function fetchAndStoreScope(
  fetchImpl: typeof fetch,
  season: string,
  scope: string,
  lastN: number,
): Promise<PlayerStatsResult> {
  const errors: string[] = [];
  // Pull usagePct from the Advanced MeasureType in parallel with the
  // Base fetch. usagePct is a Tier-1 archetype gate (alpha-volume-scorer
  // requires usagePct ≥ 30) so leaving it null had pushed every star
  // into `role` / `defensive-wing` fallbacks.
  // Observe failures immediately, including when the Base request exits early.
  const usageByPlayerIdPromise = fetchAdvancedUsage(fetchImpl, season, lastN)
    .catch(() => new Map<string, number>());
  const params = buildParams(season, lastN, "Base");
  const url = `${STATS_URL}?${params.toString()}`;
  const res = await fetchWithTimeout(url, fetchImpl, 15_000);
  if (!res) {
    errors.push(`${scope}: NBA Stats timeout`);
    return { scope, playersUpdated: 0, errors };
  }
  if (!res.ok) {
    errors.push(`${scope}: NBA Stats ${res.status}`);
    return { scope, playersUpdated: 0, errors };
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch (err) {
    errors.push(`${scope}: parse error ${(err as Error).message}`);
    return { scope, playersUpdated: 0, errors };
  }
  const dash = readStatsTable(json, "LeagueDashPlayerStats");
  if (!dash) {
    errors.push(`${scope}: no LeagueDashPlayerStats result set`);
    return { scope, playersUpdated: 0, errors };
  }
  // Resolve the parallel Advanced fetch now that the Base response is in
  // hand. If it failed, we get an empty map and proceed with usagePct=null
  // for this scope — the calibration tier will fall back to the position-
  // only safety net rather than blocking the whole ingest.
  const usageByPlayerId = await usageByPlayerIdPromise;
  const idx = (col: string) => dash.headers.indexOf(col);
  const i = {
    playerId: idx("PLAYER_ID"),
    gp: idx("GP"),
    min: idx("MIN"),
    pts: idx("PTS"),
    reb: idx("REB"),
    ast: idx("AST"),
    fg3m: idx("FG3M"),
    fgPct: idx("FG_PCT"),
    fg3Pct: idx("FG3_PCT"),
    ftPct: idx("FT_PCT"),
  };
  if ([i.playerId, i.gp, i.min, i.pts, i.reb, i.ast].some((index) => index < 0)) {
    errors.push(`${scope}: missing required columns`);
    return { scope, playersUpdated: 0, errors };
  }

  // Same prefix dance as nbaAdvancedStats — our players table uses
  // `nba_player_<id>`, but the API returns raw IDs.
  const rawIds = dash.rowSet.map((r) => String(r[i.playerId] ?? "")).filter(Boolean);
  if (!rawIds.length) return { scope, playersUpdated: 0, errors };
  const externalIds = rawIds.map((id) => `nba_player_${id}`);
  const ourPlayers = await prisma.player.findMany({
    where: { externalId: { in: externalIds } },
    select: { id: true, externalId: true },
  });
  const playerIdByExternal = new Map(ourPlayers.map((p) => [p.externalId, p.id]));

  let updated = 0;
  for (const row of dash.rowSet) {
    const rawId = String(row[i.playerId] ?? "");
    const playerId = playerIdByExternal.get(`nba_player_${rawId}`);
    if (!playerId) continue;
    // Skip incomplete rows so missing measurements cannot replace a usable
    // snapshot with invented zeros. Actual scoreless appearances are valid.
    const gamesPlayed = toFloat(row[i.gp]);
    const minutesPerGame = toFloat(row[i.min]);
    const pointsPerGame = toFloat(row[i.pts]);
    const reboundsPerGame = toFloat(row[i.reb]);
    const assistsPerGame = toFloat(row[i.ast]);
    if (
      gamesPlayed === null || !Number.isInteger(gamesPlayed) || gamesPlayed <= 0 ||
      minutesPerGame === null || minutesPerGame < 0 ||
      pointsPerGame === null || pointsPerGame < 0 ||
      reboundsPerGame === null || reboundsPerGame < 0 ||
      assistsPerGame === null || assistsPerGame < 0
    ) continue;
    const data = {
      gamesPlayed,
      minutesPerGame,
      pointsPerGame,
      reboundsPerGame,
      assistsPerGame,
      threesMadePerGame: optionalStat(row[i.fg3m]),
      fieldGoalPct: optionalStat(row[i.fgPct], 1),
      threePct: optionalStat(row[i.fg3Pct], 1),
      freeThrowPct: optionalStat(row[i.ftPct], 1),
      // usagePct comes from the Advanced MeasureType fetch above —
      // already scaled to 0..100 by fetchAdvancedUsage().
      usagePct: usageByPlayerId.get(rawId) ?? null,
    };
    await prisma.playerStats.upsert({
      select: { id: true },
      where: { playerId_season_scope: { playerId, season, scope } },
      create: { playerId, season, scope, ...data, fetchedAt: new Date() },
      update: { ...data, fetchedAt: new Date() },
    });
    updated++;
  }
  return { scope, playersUpdated: updated, errors };
}

function currentSeason(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const startYear = m >= 10 ? y : y - 1;
  const endYear = (startYear + 1) % 100;
  return `${startYear}-${String(endYear).padStart(2, "0")}`;
}

async function fetchWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Response | null> {
  // Keep the deadline active through body consumption, even after headers arrive.
  try {
    return await fetchImpl(url, { headers: STATS_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
}
