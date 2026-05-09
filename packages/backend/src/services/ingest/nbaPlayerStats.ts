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

interface StatsResponse {
  resultSets: Array<{
    name: string;
    headers: string[];
    rowSet: Array<Array<string | number | null>>;
  }>;
}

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
  let json: StatsResponse;
  try {
    json = (await res.json()) as StatsResponse;
  } catch {
    return out;
  }
  const dash = json.resultSets?.find((s) => s.name === "LeagueDashPlayerStats");
  if (!dash) return out;
  const playerIdIdx = dash.headers.indexOf("PLAYER_ID");
  const usgIdx = dash.headers.indexOf("USG_PCT");
  if (playerIdIdx < 0 || usgIdx < 0) return out;
  for (const row of dash.rowSet) {
    const pid = String(row[playerIdIdx] ?? "");
    if (!pid) continue;
    const raw = Number(row[usgIdx]);
    if (!Number.isFinite(raw)) continue;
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
  const usageByPlayerIdPromise = fetchAdvancedUsage(fetchImpl, season, lastN);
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
  let json: StatsResponse;
  try {
    json = (await res.json()) as StatsResponse;
  } catch (err) {
    errors.push(`${scope}: parse error ${(err as Error).message}`);
    return { scope, playersUpdated: 0, errors };
  }
  const dash = json.resultSets?.find((s) => s.name === "LeagueDashPlayerStats");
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
  if (i.playerId < 0 || i.pts < 0) {
    errors.push(`${scope}: missing required columns`);
    return { scope, playersUpdated: 0, errors };
  }

  // Same prefix dance as nbaAdvancedStats — our players table uses
  // `nba_player_<id>`, but the API returns raw IDs.
  const rawIds = dash.rowSet.map((r) => String(r[i.playerId] ?? "")).filter(Boolean);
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
    // M6 (May 2026 audit): use `toFloat` (which returns null for
    // non-finite / undefined / missing) for every numeric so we can
    // distinguish "field absent" from "actual 0". Then drop only when
    // the row is unusable (gp missing or 0; pts missing). Previously
    // `Number(row[i.gp]) || 0` mapped both undefined and "0" to 0 and
    // the `gamesPlayed === 0` filter kicked the row — but a real 0
    // (e.g. DNP-CD season totals row) is ALSO a legitimate skip; the
    // problem was just that we couldn't tell them apart for logging.
    const gpRaw = toFloat(row[i.gp]);
    const ptsRaw = toFloat(row[i.pts]);
    if (gpRaw === null || gpRaw === 0 || ptsRaw === null) continue;
    const data = {
      gamesPlayed: Math.round(gpRaw),
      minutesPerGame: toFloat(row[i.min]) ?? 0,
      pointsPerGame: ptsRaw,
      reboundsPerGame: toFloat(row[i.reb]) ?? 0,
      assistsPerGame: toFloat(row[i.ast]) ?? 0,
      threesMadePerGame: i.fg3m >= 0 ? toFloat(row[i.fg3m]) : null,
      fieldGoalPct: i.fgPct >= 0 ? toFloat(row[i.fgPct]) : null,
      threePct: i.fg3Pct >= 0 ? toFloat(row[i.fg3Pct]) : null,
      freeThrowPct: i.ftPct >= 0 ? toFloat(row[i.ftPct]) : null,
      // usagePct comes from the Advanced MeasureType fetch above —
      // already scaled to 0..100 by fetchAdvancedUsage().
      usagePct: usageByPlayerId.get(rawId) ?? null,
    };
    await prisma.playerStats.upsert({
      where: { playerId_season_scope: { playerId, season, scope } },
      create: { playerId, season, scope, ...data, fetchedAt: new Date() },
      update: { ...data, fetchedAt: new Date() },
    });
    updated++;
  }
  return { scope, playersUpdated: updated, errors };
}

function toFloat(v: string | number | null): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { headers: STATS_HEADERS, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
