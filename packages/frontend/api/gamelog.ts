// Season game logs power all averaging windows and pages. Never forward
// search terms, account information, headers or provider URLs.
type RequestLike = { url?: string; method?: string };
type ResponseLike = {
  statusCode: number;
  setHeader(key: string, value: string): unknown;
  end(body: string): unknown;
};
export type Makes = [number, number] | null;
export type PlayedGame = {
  id: string; date: string; team: string; opponent: string; at: string; result: string;
  pts: number; reb: number; ast: number; min: number;
  stl: number | null; blk: number | null; tov: number | null; pf: number | null;
  fg: Makes; three: Makes; ft: Makes;
};
export type GameLog = {
  player: string; season: number; previous: number | null; games: PlayedGame[]; checked: string;
};

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(row) : [];
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const code = (value: unknown) => /^[A-Z]{2,4}$/.test(text(value)) ? text(value) : "";
const idPattern = /^[1-9]\d{0,11}$/;
const validYear = (value: string) => /^\d{4}$/.test(value) && +value >= 1947 && +value <= new Date().getUTCFullYear() + 1;

function parseSeason(data: Row, player: string, year: string): GameLog {
  const info = rows(data.filters).find(f => f.name === "season");
  const value = text(info?.value);
  if (!validYear(value) || (year && value !== year) || !Array.isArray(data.labels)) throw new Error("Wrong season");
  const previous = rows(info?.options).map(opt => text(opt.value)).filter(y => validYear(y) && +y < +value)
    .map(Number).sort((a, b) => b - a)[0] ?? null;
  const labels = data.labels;
  const events = row(data.events);
  const games = new Map<string, PlayedGame>();
  for (const group of rows(data.seasonTypes)) {
    // Match the regular-season label exactly. ESPN also calls one section
    // "Play In Regular Season". It must not change regular-season averages.
    const season = /^(?:(\d{4})-(\d{2}) )?Regular Season$/i.exec(text(group.displayName));
    if (!season || (season[1] && (+season[1] + 1 !== +value || season[2] !== value.slice(-2)))) continue;
    for (const category of rows(group.categories)) for (const item of rows(category.events)) {
      const id = text(item.eventId);
      const event = row(events[id]);
      const date = text(event.gameDate);
      const opponent = code(row(event.opponent).abbreviation);
      const team = code(row(event.team).abbreviation) || code(group.displayTeam);
      const result = text(event.gameResult);
      const at = text(event.atVs);
      const stats = item.stats;
      if (!idPattern.test(id) || event.id !== id || !opponent || !team || team === opponent ||
          !/(Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date)) ||
          !/^[WL]$/.test(result) || !/^(?:vs|@)$/.test(at) || !Array.isArray(stats)) continue;
      const field = (key: string) => text(stats[labels.indexOf(key)]);
      const number = (key: string) => /^\d{1,3}$/.test(field(key)) ? Number(field(key)) : null;
      const split = (key: string): Makes => {
        const match = /^(\d{1,2})-(\d{1,2})$/.exec(field(key));
        return match && Number(match[1]) <= Number(match[2]) ? [Number(match[1]), Number(match[2])] : null;
      };
      const pts = number("PTS"), reb = number("REB"), ast = number("AST"), min = number("MIN");
      if (pts == null || reb == null || ast == null || min == null) continue;
      games.set(id, { id, date, opponent, at, team, result, pts, reb, ast, min,
        fg: split("FG"), three: split("3PT"), ft: split("FT"),
        stl: number("STL"), blk: number("BLK"), tov: number("TO"), pf: number("PF") });
    }
  }
  if (!games.size) throw new Error("Missing game logs");
  return { player, season: Number(value), previous, checked: new Date().toISOString(),
    games: [...games.values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, 100) };
}

const pending = new Map<string, Promise<GameLog>>();
async function load(player: string, year: string) {
  const target = "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/" +
    player + "/gamelog" + (year ? "?season=" + year : "");
  const response = await fetch(target, {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("No game logs");
  return parseSeason(row(await response.json()), player, year);
}

export default async function gamelog(req: RequestLike, res: ResponseLike) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET");
    return res.end('{"error":"GET only"}');
  }
  const params = new URLSearchParams((req.url || "").split("?").slice(1).join("?"));
  const id = params.get("id") || "";
  const season = params.get("season") || "";
  if (!idPattern.test(id) || params.getAll("id").length !== 1 ||
      (params.has("season") && (!validYear(season) || params.getAll("season").length !== 1)) ||
      Array.from(params.keys()).some(name => name !== "id" && name !== "season")) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid player or season"}');
  }
  try {
    const key = id + "/" + season;
    const promise = pending.get(key) ?? load(id, season).finally(() => pending.delete(key));
    pending.set(key, promise);
    const body = await promise;
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=600, stale-while-revalidate=600");
    res.end(JSON.stringify(body));
  } catch {
    res.statusCode = 503;
    res.end('{"error":"Player log unavailable"}');
  }
}
