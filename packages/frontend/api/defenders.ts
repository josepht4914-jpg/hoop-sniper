import { brotliDecompressSync } from "node:zlib";
import currentFile from "../data/defenders-current.json" with { type: "json" };
import previousFile from "../data/defenders-previous.json" with { type: "json" };

// Public, directional NBA matchup totals. The browser selects an ESPN athlete.
// Never mix a model database ID, an ESPN ID and an NBA Stats person ID.
type Request = { method?: string; url?: string };
type Response = { statusCode: number; setHeader(name: string, value: string): unknown; end(body: string): unknown };
type RecordRow = Record<string, unknown>;
const row = (x: unknown): RecordRow => x && typeof x === "object" && !Array.isArray(x) ? x as RecordRow : {};
const athleteId = /^[1-9]\d{0,11}$/;
const validId = (x: unknown): x is string => typeof x === "string" && athleteId.test(x);
const nameKey = (x: unknown) => typeof x === "string" && x.length < 100
  ? x.normalize("NFD").toLowerCase().replace(/đ/g, "d").replace(/[^a-z0-9]/g, "") : "";
function check(ok: unknown): asserts ok { if (!ok) throw new Error("Incomplete tracking data"); }

const base = "https://stats.nba.com/stats/";
const espn = "https://sports.core.api.espn.com/v3/sports/basketball/nba/athletes?limit=1000&active=true";
const nbaHeaders = {
  Accept: "application/json", Origin: "https://www.nba.com", Referer: "https://www.nba.com/",
  "x-nba-stats-origin": "stats", "x-nba-stats-token": "true",
};

async function read(url: string) {
  const res = await fetch(url, {
    headers: url === espn ? undefined : nbaHeaders, signal: AbortSignal.timeout(1400),
    credentials: "omit", redirect: "error",
  });
  check(res.ok);
  return row(await res.json());
}

function table(data: RecordRow, name: string) {
  check(Array.isArray(data.resultSets));
  const { headers, rowSet } = row(data.resultSets.find(s => row(s).name === name));
  check(Array.isArray(headers) && Array.isArray(rowSet) && headers.length && new Set(headers).size === headers.length);
  return rowSet.map((values: unknown) => {
    check(Array.isArray(values) && values.length === headers.length);
    return (key: string): unknown => values[headers.indexOf(key)];
  });
}

type Identity = { name: string; nba: string; id: string };
type Identities = { byEspn: Map<string, Identity>; byNba: Map<string, Identity>; unavailable: string[] };

// Only one-to-one names on both rosters are accepted. Never infer a player
// from a last name, jersey, team, or a stripped Jr./Sr. suffix.
export function identities(directory: RecordRow, roster: RecordRow, season: string): Identities {
  check(row(roster.parameters).Season === season && Array.isArray(directory.items) &&
    directory.pageCount === 1 && directory.count === directory.items.length);
  const active = directory.items.map(row).filter(p => p.active === true);
  const names = new Map<string, string | null>();
  const players = new Map<string, string | null>();
  const ids = new Set<string>();
  for (const p of active) {
    const key = nameKey(p.displayName);
    check(validId(p.id) && key && !ids.has(p.id));
    ids.add(p.id);
    names.set(key, names.has(key) ? null : p.id);
  }
  for (const get of table(roster, "CommonAllPlayers")) {
    const key = nameKey(get("DISPLAY_FIRST_LAST"));
    const id = String(get("PERSON_ID"));
    check(key && validId(id));
    players.set(key, players.has(key) ? null : id);
  }
  const byNba = new Map<string, Identity>();
  const byEspn = new Map<string, Identity>();
  for (const [name, id] of names) {
    const nba = players.get(name);
    if (!id || !nba) continue;
    check(!byNba.has(nba));
    const entry = { name, nba, id };
    byNba.set(nba, entry);
    byEspn.set(id, entry);
  }
  check(byNba.size > 0);
  return { byEspn, byNba, unavailable: [...ids].filter(id => !byEspn.has(id)) };
}

export function trackedRows(data: RecordRow, ids: Identities, scorer: Identity, season: string) {
  const q = row(data.parameters);
  check(q.SeasonYear === season && q.SeasonType === "Regular Season" && q.PerMode === "Totals" &&
    String(q.OffPlayerID) === scorer.nba && q.DefPlayerID == null);
  const seen = new Set<string>();
  return table(data, "SeasonMatchups").flatMap(get => {
    const defender = String(get("DEF_PLAYER_ID"));
    check(String(get("SEASON_ID")) === "2" + season.slice(0, 4) &&
      String(get("OFF_PLAYER_ID")) === scorer.nba && nameKey(get("OFF_PLAYER_NAME")) === scorer.name &&
      validId(defender) && defender !== scorer.nba && !seen.has(defender));
    seen.add(defender);
    const match = ids.byNba.get(defender);
    if (!match) return []; // Not selectable in the active directory.
    check(nameKey(get("DEF_PLAYER_NAME")) === match.name);
    const count = (field: string) => {
      const value = get(field);
      check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
      return value;
    };
    const points = count("PLAYER_PTS"); // Includes free throws. TEAM_PTS includes teammates.
    // Prior seasons include fractional seconds. Match NBA's mm:ss display.
    const elapsed = get("MATCHUP_TIME_SEC");
    check(typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed > 0);
    const games = count("GP"), seconds = Math.round(elapsed), poss = get("PARTIAL_POSS");
    const fgm = count("MATCHUP_FGM"), fga = count("MATCHUP_FGA");
    const threeMade = count("MATCHUP_FG3M"), threeAtt = count("MATCHUP_FG3A");
    const ftm = count("MATCHUP_FTM"), fta = count("MATCHUP_FTA");
    check(games > 0 && seconds > 0 && typeof poss === "number" && Number.isFinite(poss) && poss >= 0 &&
      fgm <= fga && threeMade <= threeAtt && threeMade <= fgm && threeAtt <= fga &&
      fgm - threeMade <= fga - threeAtt && ftm <= fta && points === 2 * fgm + threeMade + ftm);
    return [{ id: match.id, points, games, seconds, poss, fgm, fga, threeMade, threeAtt, ftm, fta }];
  }).sort((a, b) => b.seconds - a.seconds || b.poss - a.poss);
}

export type DefenderRow = ReturnType<typeof trackedRows>[number];
export type DefenderFeed = {
  id: string; season: string; checked: string; unavailable: string[]; defenders: DefenderRow[];
  snapshot?: boolean;
  covered?: string[];
};

// Server-only compressed totals. Decode each season once, on demand, and
// expose only the requested scorer. Regenerate with scripts/refresh-defenders.mjs.
type Packed = { keys: string[]; aggregate: number[][][]; unavailable: string[] };
const decoded = new Map<string, Packed>();
export function snapshot(id: string, season: string): DefenderFeed | null {
  const file = [currentFile, previousFile].find(f => f.season === season);
  if (!file) return null;
  let packed = decoded.get(season);
  if (!packed) {
    const raw = brotliDecompressSync(Buffer.from(file.data, "base64"), { maxOutputLength: 12_000_000 });
    const restored = JSON.parse(raw.toString("utf8")) as Packed;
    check(restored.keys.length === restored.aggregate.length &&
      restored.aggregate.reduce((n, chunk) => n + chunk.length, 0) === file.rows);
    decoded.set(season, restored);
    packed = restored;
  }
  const { keys, aggregate, unavailable } = packed;
  const index = keys.indexOf(id);
  if (index < 0 && !unavailable.includes(id)) return null;
  const defenders = (aggregate[index] ?? []).map(([who, games, seconds, poss, fgm, fga, threeMade, threeAtt, ftm, fta]) => ({
    id: keys[who], points: 2 * fgm + threeMade + ftm, games, seconds, poss: poss / 10,
    fgm, fga, threeMade, threeAtt, ftm, fta,
  }));
  return { id, season, checked: file.checked, snapshot: true, covered: keys, unavailable, defenders };
}
let retryAfter = 0;

function cached<T>(limit: number, ttl: number) {
  const saved = new Map<string, { expires: number; data: Promise<T> }>();
  const get = (key: string, load: () => Promise<T>) => {
    const hit = saved.get(key);
    if (hit && hit.expires > Date.now()) return hit.data;
    if (saved.size >= limit) saved.delete(saved.keys().next().value!);
    const data = load();
    saved.set(key, { data, expires: Date.now() + ttl });
    data.catch(() => { if (saved.get(key)?.data === data) saved.delete(key); });
    return data;
  };
  const peek = (key: string) => {
    const hit = saved.get(key);
    return hit && hit.expires > Date.now() ? hit.data : undefined;
  };
  return Object.assign(get, { peek });
}
const rosterCache = cached<Identities>(2, 6 * 3_600_000);
const playerCache = cached<DefenderFeed>(120, 15 * 60_000);

async function load(id: string, season: string, current: string) {
  // Both seasons use today's active directory. commonallplayers with an
  // older season and IsOnlyCurrentSeason=1 returns players no longer active.
  const ids = await rosterCache(current, async () => {
    const [directory, roster] = await Promise.all([
      read(espn), read(base + "commonallplayers?LeagueID=00&IsOnlyCurrentSeason=1&Season=" + current),
    ]);
    return identities(directory, roster, current);
  });
  const scorer = ids.byEspn.get(id);
  if (!scorer) {
    if (!ids.unavailable.includes(id)) return null;
    return { id, season, checked: new Date().toISOString(), unavailable: ids.unavailable, defenders: [] };
  }
  // Omitting DefPlayerID requests all defenders. DefPlayerID=0 returns no rows.
  // One response powers both the defender picker and every subsequent selection.
  return playerCache(season + "/" + id, async () => {
    const query = new URLSearchParams({
      LeagueID: "00", PerMode: "Totals", Season: season, SeasonType: "Regular Season", OffPlayerID: scorer.nba,
    });
    const data = await read(base + "leagueseasonmatchups?" + query);
    const defenders = trackedRows(data, ids, scorer, season);
    return { id, season, checked: new Date().toISOString(), unavailable: ids.unavailable, defenders };
  });
}

export default async function defenders(req: Request, res: Response) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET");
    return res.end('{"error":"GET only"}');
  }
  const params = new URLSearchParams((req.url ?? "").split("?").slice(1).join("?"));
  const id = params.get("id");
  if (!validId(id) || params.getAll("id").length !== 1 ||
      Array.from(params.keys()).some(k => k !== "id" && k !== "previous") ||
      (params.has("previous") && (params.getAll("previous").length !== 1 || params.get("previous") !== "1"))) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid player request"}');
  }
  const now = new Date();
  const year = now.getUTCFullYear() - Number(now.getUTCMonth() < 9);
  const season = (start: number) => start + "-" + String((start + 1) % 100).padStart(2, "0");
  const selected = season(year - Number(params.has("previous")));
  try {
    let result: DefenderFeed | null;
    const fresh = playerCache.peek(selected + "/" + id);
    if (fresh) {
      result = await fresh;
    } else if (Date.now() >= retryAfter) {
      try {
        result = await load(id, selected, season(year));
      } catch {
        // Give a failing upstream a minute to recover across all players.
        retryAfter = Date.now() + 60_000;
        result = snapshot(id, selected);
        check(result);
      }
    } else {
      result = snapshot(id, selected);
      check(result);
    }
    if (!result) {
      res.statusCode = 404;
      return res.end('{"error":"Player not found"}');
    }
    res.setHeader("Cache-Control", result.snapshot
      ? "public, max-age=30, s-maxage=60, stale-while-revalidate=120"
      : "public, max-age=120, s-maxage=900, stale-while-revalidate=1800");
    return res.end(JSON.stringify(result));
  } catch {
    res.statusCode = 503;
    return res.end('{"error":"NBA tracking feed unavailable"}');
  }
}
