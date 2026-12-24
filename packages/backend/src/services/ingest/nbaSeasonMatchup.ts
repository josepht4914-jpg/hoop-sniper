import { MatchupResult } from "../analytics/matchup";

// Live NBA Stats fallback: stats.nba.com/stats/leagueseasonmatchups returns
// season-aggregated offensive vs. defensive player matchup stats (partial
// possessions, FGM/FGA/FG%, 3PM/3PA, points, etc). One call per (off, def)
// pair — cheap. Used when we don't have shot-level data in the DB.

interface ResultSet {
  name: string;
  headers: string[];
  rowSet: (string | number | null)[][];
}
interface MatchupsResponse {
  resultSets: ResultSet[];
}

const STATS_URL = "https://stats.nba.com/stats/leagueseasonmatchups";

function currentSeason(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const start = month >= 8 ? year : year - 1;
  const endSuffix = String((start + 1) % 100).padStart(2, "0");
  return `${start}-${endSuffix}`;
}

export interface NbaMatchupAggregate {
  gamesPlayed: number;
  matchupMinutes: number;
  partialPoss: number;
  playerPoints: number;
  teamPoints: number;
  fgm: number;
  fga: number;
  fgPct: number;
  fg3m: number;
  fg3a: number;
  fg3Pct: number;
  assists: number;
  turnovers: number;
  blocks: number;
}

export type MatchupFetchStatus =
  | { kind: "ok"; data: NbaMatchupAggregate }
  | { kind: "blocked"; status: number; body: string }
  | { kind: "empty"; season: string; diagnostic?: string }
  | { kind: "shape-unknown"; sets: string[] };

async function callStats(
  fetchImpl: typeof fetch,
  params: URLSearchParams,
): Promise<
  | { kind: "http-error"; status: number; body: string }
  | { kind: "ok"; payload: MatchupsResponse }
> {
  const res = await fetchImpl(`${STATS_URL}?${params}`, {
    headers: {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://www.nba.com/",
      Origin: "https://www.nba.com",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
      "x-nba-stats-origin": "stats",
      "x-nba-stats-token": "true",
    },
    signal: AbortSignal.timeout(3500),
    redirect: "error",
    credentials: "omit",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { kind: "http-error", status: res.status, body: body.slice(0, 400) };
  }
  return { kind: "ok", payload: (await res.json()) as MatchupsResponse };
}

export async function fetchNbaSeasonMatchup(
  offNbaId: number,
  defNbaId: number,
  opts: { season?: string; fetchImpl?: typeof fetch; debug?: boolean } = {},
): Promise<MatchupFetchStatus> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const season = opts.season ?? currentSeason();

  // Strategy: pass both player ids and DO NOT send DefTeamID (NBA treats
  // DefTeamID=0 as "filter to team 0", which matches nothing). A single call
  // with both ids returns the single aggregated row for the pair.

  const tryFilter = async (
    primary: "off" | "def" | "both",
  ): Promise<
    | { kind: "http-error"; status: number; body: string }
    | { kind: "shape-unknown"; sets: string[] }
    | { kind: "no-rows"; rowsScanned: number }
    | { kind: "found"; rs: ResultSet; row: (string | number | null)[] }
  > => {
    // Do NOT send DefTeamID — NBA treats 0 as "team id 0" (no matches) rather
    // than "any team". Omitting the param makes NBA default it to null.
    const params = new URLSearchParams({
      LeagueID: "00",
      PerMode: "Totals",
      Season: season,
      SeasonType: "Regular Season",
      OffPlayerID: primary === "def" ? "0" : String(offNbaId),
      DefPlayerID: primary === "off" ? "0" : String(defNbaId),
    });
    const resp = await callStats(fetchImpl, params);
    if (resp.kind === "http-error") return resp;
    // Pick whichever resultSet has rows (avoids picking the "parameters" set).
    const rs =
      resp.payload.resultSets.find((r) => r.rowSet.length > 0) ??
      resp.payload.resultSets[0];
    if (!rs) return { kind: "shape-unknown", sets: resp.payload.resultSets.map((r) => r.name) };
    const cols = Object.fromEntries(rs.headers.map((h, i) => [h, i] as const));
    const offIdx = cols.OFF_PLAYER_ID;
    const defIdx = cols.DEF_PLAYER_ID;
    if (offIdx == null || defIdx == null) {
      return { kind: "shape-unknown", sets: [rs.name + ":" + rs.headers.join(",")] };
    }
    const match = rs.rowSet.find(
      (row) => Number(row[offIdx]) === offNbaId && Number(row[defIdx]) === defNbaId,
    );
    if (!match) return { kind: "no-rows", rowsScanned: rs.rowSet.length };
    return { kind: "found", rs, row: match };
  };

  const attempt = await tryFilter("both");
  if (attempt.kind === "http-error") {
    return { kind: "blocked", status: attempt.status, body: attempt.body };
  }
  if (attempt.kind === "shape-unknown") return attempt;
  if (attempt.kind === "no-rows") {
    return {
      kind: "empty",
      season,
      diagnostic: `primary query scanned ${attempt.rowsScanned} rows; filter didn't match`,
    };
  }

  const { rs, row } = attempt;
  const cols = Object.fromEntries(rs.headers.map((h, i) => [h, i] as const));
  const num = (key: string): number => {
    const v = row[cols[key]!];
    if (v == null) return 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const parseMin = (key: string): number => {
    const v = row[cols[key]!];
    if (typeof v === "number") return v;
    if (typeof v === "string" && v.includes(":")) {
      const [m, s] = v.split(":").map(Number);
      return (Number.isFinite(m) ? m : 0) + (Number.isFinite(s) ? s / 60 : 0);
    }
    return 0;
  };
  const gp = num("GP");
  const mins = parseMin("MATCHUP_MIN");
  const poss = num("PARTIAL_POSS");
  const ppts = num("PLAYER_PTS");
  const tpts = num("TEAM_PTS");
  const fgm = num("MATCHUP_FGM");
  const fga = num("MATCHUP_FGA");
  const fg3m = num("MATCHUP_FG3M");
  const fg3a = num("MATCHUP_FG3A");
  const ast = num("MATCHUP_AST");
  const tov = num("MATCHUP_TOV");
  const blk = num("MATCHUP_BLK");

  if (fga === 0 && poss === 0 && gp === 0) return { kind: "empty", season };
  return {
    kind: "ok",
    data: {
      gamesPlayed: gp,
      matchupMinutes: mins,
      partialPoss: poss,
      playerPoints: ppts,
      teamPoints: tpts,
      fgm,
      fga,
      fgPct: fga > 0 ? fgm / fga : 0,
      fg3m,
      fg3a,
      fg3Pct: fg3a > 0 ? fg3m / fg3a : 0,
      assists: ast,
      turnovers: tov,
      blocks: blk,
    },
  };
}

// Adapt NBA season matchup totals into the MatchupResult shape the frontend
// already renders. "Contested shots" becomes total FGA in the matchup.
export function toMatchupResult(
  offPlayerId: string,
  defPlayerId: string,
  agg: NbaMatchupAggregate,
): MatchupResult & { source: "nba-live"; trackedPoints: number; gamesPlayed: number; partialPoss: number; matchupMinutes: number } {
  const twoFgm = agg.fgm - agg.fg3m;
  const points = twoFgm * 2 + agg.fg3m * 3;
  const threesAttempted = agg.fg3a;
  const twosAttempted = agg.fga - agg.fg3a;
  const zones = [
    {
      zone: "2PT",
      attempts: twosAttempted,
      makes: twoFgm,
      fgPct: twosAttempted > 0 ? twoFgm / twosAttempted : 0,
      pointsScored: twoFgm * 2,
    },
    {
      zone: "3PT",
      attempts: threesAttempted,
      makes: agg.fg3m,
      fgPct: agg.fg3Pct,
      pointsScored: agg.fg3m * 3,
    },
  ].filter((z) => z.attempts > 0);
  return {
    offPlayerId,
    defPlayerId,
    totalContestedShots: agg.fga,
    contestedMakes: agg.fgm,
    contestedFgPct: agg.fgPct,
    // Zone totals and points per shot cover field goals only. NBA's
    // player points also include free throws credited to this matchup.
    pointsScored: points,
    trackedPoints: agg.playerPoints,
    pointsPerShot: agg.fga > 0 ? points / agg.fga : 0,
    zoneBreakdown: zones,
    shotTypeDistribution: {
      "2PT": twosAttempted,
      "3PT": threesAttempted,
    },
    source: "nba-live",
    gamesPlayed: agg.gamesPlayed,
    partialPoss: agg.partialPoss,
    matchupMinutes: agg.matchupMinutes,
  };
}
