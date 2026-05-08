// NBA.com Stats — team advanced stats ingest.
//
// This is the upstream source that basketball-reference, Cleaning the Glass,
// Dunks & Threes, DataBallR, and most public analytics sites build on top
// of. The endpoint is undocumented but has been stable for a decade.
//
// Why this matters for us: we currently project totals/spreads using raw
// PPG and a shot-count proxy for pace. Real advanced stats give us
// per-100-possession ratings (the gold standard for matchup modeling) plus
// true pace, eFG%, TS%, AST%, TOV%, and rebound rates.
//
// We pull three scopes per team to capture both stability and recency:
//   - "season"  — full-season averages (LastNGames=0)
//   - "last15"  — most recent 15 games (LastNGames=15) for hot/cold streaks
//   - "last5"   — last 5 games for sharp recency
//
// All three from the same endpoint, different params. A single ingest pass
// is one fetch per scope (3 total) and one DB upsert per team-scope.

import prisma from "../../db";

const STATS_URL = "https://stats.nba.com/stats/leaguedashteamstats";

// NBA.com Stats requires these exact headers or it returns a 403/empty body.
// Acts like a real browser request originating from nba.com.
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

export interface AdvancedStatsResult {
  scope: string;
  teamsUpdated: number;
  errors: string[];
}

export interface IngestResult {
  results: AdvancedStatsResult[];
}

const SCOPES: Array<{ scope: string; lastN: number }> = [
  { scope: "season", lastN: 0 },
  { scope: "last15", lastN: 15 },
  { scope: "last5", lastN: 5 },
];

export async function ingestNbaAdvancedStats(opts: {
  fetchImpl?: typeof fetch;
  season?: string;
} = {}): Promise<IngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const season = opts.season ?? currentSeason();
  const results: AdvancedStatsResult[] = [];

  for (const { scope, lastN } of SCOPES) {
    const r = await fetchAndStoreScope(fetchImpl, season, scope, lastN);
    results.push(r);
  }
  return { results };
}

async function fetchAndStoreScope(
  fetchImpl: typeof fetch,
  season: string,
  scope: string,
  lastN: number,
): Promise<AdvancedStatsResult> {
  const errors: string[] = [];
  // The full param set required by leaguedashteamstats. Missing GameSegment /
  // Month / OpponentTeamID was causing the endpoint to return 500 — NBA's
  // dashboard endpoints are strict about every "filter slot" being present
  // even when blank. Mirroring the param shape that works for the player
  // stats endpoint.
  const params = new URLSearchParams({
    LastNGames: String(lastN),
    LeagueID: "00",
    Location: "",
    MeasureType: "Advanced",
    Outcome: "",
    PaceAdjust: "N",
    PerMode: "PerGame",
    Period: "0",
    PlusMinus: "N",
    Rank: "N",
    Season: season,
    SeasonSegment: "",
    SeasonType: "Regular Season",
    TeamID: "0",
    VsConference: "",
    VsDivision: "",
    GameSegment: "",
    Month: "0",
    OpponentTeamID: "0",
    Conference: "",
    Division: "",
    DateFrom: "",
    DateTo: "",
    PORound: "0",
    ShotClockRange: "",
    TwoWay: "0",
  });
  const url = `${STATS_URL}?${params.toString()}`;
  const res = await fetchWithTimeout(url, fetchImpl, 12_000);
  if (!res) {
    errors.push(`${scope}: NBA Stats timeout`);
    return { scope, teamsUpdated: 0, errors };
  }
  if (!res.ok) {
    errors.push(`${scope}: NBA Stats ${res.status}`);
    return { scope, teamsUpdated: 0, errors };
  }
  let json: StatsResponse;
  try {
    json = (await res.json()) as StatsResponse;
  } catch (err) {
    errors.push(`${scope}: parse error ${(err as Error).message}`);
    return { scope, teamsUpdated: 0, errors };
  }
  const dash = json.resultSets?.find((s) => s.name === "LeagueDashTeamStats");
  if (!dash) {
    errors.push(`${scope}: no LeagueDashTeamStats result set`);
    return { scope, teamsUpdated: 0, errors };
  }
  const idx = (col: string) => dash.headers.indexOf(col);
  const i = {
    teamId: idx("TEAM_ID"),
    teamName: idx("TEAM_NAME"),
    gp: idx("GP"),
    offRating: idx("OFF_RATING"),
    defRating: idx("DEF_RATING"),
    netRating: idx("NET_RATING"),
    pace: idx("PACE"),
    tsPct: idx("TS_PCT"),
    efgPct: idx("EFG_PCT"),
    astPct: idx("AST_PCT"),
    tovPct: idx("TM_TOV_PCT"),
    orebPct: idx("OREB_PCT"),
    drebPct: idx("DREB_PCT"),
  };
  if (i.teamId < 0 || i.offRating < 0 || i.defRating < 0 || i.pace < 0) {
    errors.push(`${scope}: missing required columns in response`);
    return { scope, teamsUpdated: 0, errors };
  }

  // Look up our internal team IDs by NBA externalId. Our teams table
  // stores IDs with the canonical `nba_<personOrTeamId>` prefix (see
  // nbaStats.ts), but the API returns the raw numeric id, so we have to
  // prepend the prefix or every lookup misses and the table stays empty.
  const rawTeamIds = dash.rowSet
    .map((r) => String(r[i.teamId] ?? ""))
    .filter(Boolean);
  const externalIds = rawTeamIds.map((id) => `nba_${id}`);
  const ourTeams = await prisma.team.findMany({
    where: { externalId: { in: externalIds } },
    select: { id: true, externalId: true },
  });
  const teamIdByExternal = new Map(ourTeams.map((t) => [t.externalId, t.id]));

  let updated = 0;
  for (const row of dash.rowSet) {
    const rawId = String(row[i.teamId] ?? "");
    const teamId = teamIdByExternal.get(`nba_${rawId}`);
    if (!teamId) continue;
    const data = {
      gamesPlayed: Number(row[i.gp]) || 0,
      offRating: Number(row[i.offRating]),
      defRating: Number(row[i.defRating]),
      netRating: Number(row[i.netRating]),
      pace: Number(row[i.pace]),
      tsPct: i.tsPct >= 0 ? toFloat(row[i.tsPct]) : null,
      efgPct: i.efgPct >= 0 ? toFloat(row[i.efgPct]) : null,
      astPct: i.astPct >= 0 ? toFloat(row[i.astPct]) : null,
      tovPct: i.tovPct >= 0 ? toFloat(row[i.tovPct]) : null,
      orebPct: i.orebPct >= 0 ? toFloat(row[i.orebPct]) : null,
      drebPct: i.drebPct >= 0 ? toFloat(row[i.drebPct]) : null,
    };
    // Skip rows where the core ratings are NaN (early-season teams with 0 GP
    // sometimes return null/empty values).
    if (!Number.isFinite(data.offRating) || !Number.isFinite(data.defRating)) continue;
    await prisma.teamAdvancedStats.upsert({
      where: { teamId_season_scope: { teamId, season, scope } },
      create: { teamId, season, scope, ...data, fetchedAt: new Date() },
      update: { ...data, fetchedAt: new Date() },
    });
    updated++;
  }
  return { scope, teamsUpdated: updated, errors };
}

function toFloat(v: string | number | null): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// e.g. "2025-26" for any date in the 2025-26 season. NBA seasons start in
// October and run through June; anything Oct-Jun = season starting that year.
function currentSeason(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1; // 1-12
  // If we're in Jan-Sep, the season label is the prior calendar year onward.
  // Oct-Dec → "${y}-${(y+1)%100}". Jan-Sep → "${y-1}-${y%100}".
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
    return await fetchImpl(url, {
      headers: STATS_HEADERS,
      signal: controller.signal,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
