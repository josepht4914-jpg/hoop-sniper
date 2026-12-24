// A pregame fallback for a sleeping database. Only public ESPN aggregates,
// completed box scores and reported availability are inputs. There are no
// synthetic betting lines, prices, probabilities, or database reads here.
export interface PublicGame {
  id: string;
  tip: string;
  home: string;
  away: string;
  homeId: string;
  awayId: string;
}
type Stats = { min: number; pts: number; reb: number; ast: number };
type Player = { id: string; name: string; team: string };
export type PublicProjection = Player & Stats & { games: number; status?: string };
type Options = { now?: Date; fetchImpl?: typeof fetch };
type Row = Record<string, unknown>;
const row = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.map(row) : [];
const text = (v: unknown) => typeof v === "string" && v.length <= 100 ? v.trim() : "";
const isId = (s: string) => /^[1-9]\d{0,11}$/.test(s);
function requireFeed(check: unknown): asserts check {
  if (!check) throw new Error("Incomplete ESPN projection feed");
}
const summaryUrl = (id: string) => "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=" + id;
const leagueUrl = "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete?isqualified=false&limit=750";

// Share the league feed across a slate and cache *parsed* finals (each
// ESPN summary also includes a large, unused play-by-play). Failures retry
// on the next refresh. Bound the cache even if the server runs all season.
function cached<T>(ttl: number, load: (key: string, read: (url: string) => Promise<Row>) => Promise<T>) {
  type Entry = { expires: number; promise: Promise<T> };
  const stores = new WeakMap<typeof fetch, Map<string, Entry>>();
  return (key: string, request: typeof fetch): Promise<T> => {
    const store = stores.get(request) ?? new Map<string, Entry>();
    stores.set(request, store);
    const hit = store.get(key);
    if (hit && hit.expires > Date.now()) return hit.promise;
    if (store.size >= 128) store.delete(store.keys().next().value!);
    const promise = load(key, async url => {
      const res = await request(url, { redirect: "error", signal: AbortSignal.timeout(4500) });
      requireFeed(res.ok);
      return row(await res.json());
    });
    store.set(key, { expires: Date.now() + ttl, promise });
    promise.catch(() => { if (store.get(key)?.promise === promise) store.delete(key); });
    return promise;
  };
}

const excluded = /^(out|doubtful|suspended|inactive|ofs|ir|out for season)$/i;
const preview = cached(60_000, async (id, read) => {
  const data = await read(summaryUrl(id));
  const header = row(data.header);
  const comp = rows(header.competitions)[0];
  requireFeed(header.id === id && comp?.id === id && row(row(comp.status).type).name === "STATUS_SCHEDULED");
  const side = (where: string) => {
    const team = row(rows(comp.competitors).find(c => c.homeAway === where)?.team);
    const teamId = text(team.id);
    const code = text(team.abbreviation);
    const injuries = rows(data.injuries).find(t => row(t.team).id === teamId)?.injuries;
    // A missing team must not look like a clean injury report.
    requireFeed(isId(teamId) && code && Array.isArray(injuries));
    const flags = rows(injuries).map(injury => {
      const person = row(injury.athlete);
      const id = text(person.id);
      const name = text(person.displayName);
      const generic = text(injury.status);
      const detail = text(row(row(injury.details).fantasyStatus).displayDescription);
      requireFeed(isId(id) && name && generic);
      const status = excluded.test(generic) ? generic : excluded.test(detail) ? detail : generic;
      return { id, name, team: code, status };
    });
    const games = rows(rows(data.lastFiveGames).find(t => row(t.team).id === teamId)?.events)
      .map(e => ({ id: text(e.id), date: Date.parse(text(e.gameDate)) }));
    return { teamId, code, flags, games };
  };
  const season = row(header.season);
  return { tip: Date.parse(text(comp.date)), year: season.year, type: season.type, sides: [side("home"), side("away")] };
});

async function pregame(game: PublicGame, opts: Options) {
  const tip = Date.parse(game.tip);
  requireFeed(isId(game.id) && tip > +(opts.now ?? new Date()) && game.homeId !== game.awayId);
  const data = await preview(game.id, opts.fetchImpl ?? fetch);
  const [home, away] = data.sides;
  requireFeed(data.tip === tip && home.teamId === game.homeId && away.teamId === game.awayId &&
    home.code === game.home && away.code === game.away);
  return data;
}

export async function getGameAvailability(game: PublicGame, opts: Options = {}) {
  return (await pregame(game, opts)).sides.flatMap(side => side.flags);
}

const zero = (): Stats => ({ min: 0, pts: 0, reb: 0, ast: 0 });
function add(total: Stats, game: Stats) {
  total.min += game.min;
  total.pts += game.pts;
  total.reb += game.reb;
  total.ast += game.ast;
}
function valid(total: Stats) {
  return total.min > 0 && Object.values(total).every(v => Number.isFinite(v) && v >= 0);
}

const seasonLines = cached(30 * 60_000, async (_, read) => {
  const data = await read(leagueUrl);
  const people = rows(data.athletes);
  const season = row(data.requestedSeason);
  requireFeed(row(data.pagination).pages === 1 && row(data.pagination).count === people.length);
  // ESPN uses labels such as "REB" for both per-game and cumulative
  // statistics. Match the unique field names for raw season totals.
  const fields = new Map(rows(data.categories).map(c => [c.name, Array.isArray(c.names) ? c.names : []]));
  const total = zero();
  const players = people.flatMap(p => {
    const player = row(p.athlete);
    const id = text(player.id);
    const name = text(player.displayName);
    const teamId = text(player.teamId);
    if (!isId(id) || !name || !isId(teamId) || row(player.status).type !== "active") return [];
    const categories = rows(p.categories);
    const field = (group: string, key: string) => {
      const values = categories.find(c => c.name === group)?.values;
      const n = Array.isArray(values) ? values[fields.get(group)?.indexOf(key) ?? -1] : undefined;
      return typeof n === "number" ? n : NaN;
    };
    const games = field("general", "gamesPlayed");
    const line = {
      min: field("general", "minutes"), pts: field("offensive", "points"),
      reb: field("general", "rebounds"), ast: field("offensive", "assists"),
    };
    if (!Number.isInteger(games) || games < 1 || !valid(line)) return [];
    add(total, line);
    return [{ id, name, teamId, games, line }];
  });
  requireFeed(valid(total) && players.length > 1);
  return { year: season.year, type: row(season.type).type, total, players };
});

const finalBox = cached(12 * 3600_000, async (id, read) => {
  const data = await read(summaryUrl(id));
  const header = row(data.header);
  const comp = rows(header.competitions)[0];
  const season = row(header.season);
  const status = row(row(comp?.status).type);
  requireFeed(header.id === id && comp?.id === id && status.completed === true && status.name === "STATUS_FINAL");
  const teams = new Map<string, Map<string, Stats>>();
  for (const t of rows(row(data.boxscore).players)) {
    const sheet = rows(t.statistics)[0];
    if (!sheet || !Array.isArray(sheet.labels)) continue;
    const labels = sheet.labels;
    const players = new Map<string, Stats>();
    for (const entry of rows(sheet.athletes)) {
      const key = text(row(entry.athlete).id);
      if (!isId(key) || entry.didNotPlay === true || !Array.isArray(entry.stats)) continue;
      const values = entry.stats;
      const stat = (label: string) => {
        const s = text(values[labels.indexOf(label)]);
        return /^\d{1,3}$/.test(s) ? Number(s) : NaN;
      };
      const line = { min: stat("MIN"), pts: stat("PTS"), reb: stat("REB"), ast: stat("AST") };
      if (valid(line)) players.set(key, line);
    }
    if (players.size) teams.set(text(row(t.team).id), players);
  }
  requireFeed(teams.size === 2);
  return { date: Date.parse(text(comp.date)), year: season.year, type: season.type, teams };
});

// Short-term minutes react to changes in role faster than scoring rates.
// Use up to six earlier appearances as the minutes prior and twelve for
// per-minute production. Subtract recent boxes first, so no minute enters
// twice. A weak 72-minute league prior stabilizes low-exposure rates. These
// are heuristic prior strengths for this fallback, not fitted parameters.
function forecast(season: Stats, games: number, league: Stats, recent: Stats[]) {
  const last = zero();
  recent.forEach(game => add(last, game));
  const older = games - recent.length;
  const usable = older >= 0 && (older === 0 || season.min > last.min) &&
    (Object.keys(last) as (keyof Stats)[]).every(k => season[k] >= last[k]);
  // Aggregates can lag the most recent final. Inconsistent splits fall
  // back to the aggregate alone instead of creating negative counts.
  if (!usable) return forecastSeason(season, games, league, zero(), 0);
  return forecastSeason(season, games, league, last, recent.length);
}
function forecastSeason(season: Stats, games: number, league: Stats, last: Stats, n: number) {
  const older = games - n;
  const minutesWeight = Math.min(1, 6 / Math.max(1, older));
  const rateWeight = Math.min(1, 12 / Math.max(1, older));
  const exposure = (season.min - last.min) * rateWeight + last.min;
  const min = Math.min(42, ((season.min - last.min) * minutesWeight + last.min) / (older * minutesWeight + n));
  const expected = (k: "pts" | "reb" | "ast") => {
    const prior = (league[k] - season[k]) / (league.min - season.min);
    const observed = (season[k] - last[k]) * rateWeight + last[k];
    return min * (observed + 72 * prior) / (exposure + 72);
  };
  return { min, pts: expected("pts"), reb: expected("reb"), ast: expected("ast") };
}

// Averaging only appearances overstates a team's minutes when reserves
// rotate in and out. Constrain the rotation to 5 × 48 regulation minutes.
// Trim minutes in proportion to each player's time off court. If the
// rotation is incomplete, never inflate a short list to fill the gap.
function balanceMinutes(players: PublicProjection[]) {
  const total = players.reduce((sum, p) => sum + p.min, 0);
  const excess = Math.max(0, total - 240);
  const weight = players.reduce((sum, p) => sum + p.min * (48 - p.min), 0);
  const round = (x: number) => Math.round(x * 10) / 10;
  return players.map(p => {
    const share = excess / weight;
    const scale = share * 48 >= 1 ? 240 / total : 1 - share * (48 - p.min);
    return {
      ...p, min: Math.floor(p.min * scale * 10) / 10, pts: round(p.pts * scale),
      reb: round(p.reb * scale), ast: round(p.ast * scale),
    };
  });
}

export async function projectPublicGame(game: PublicGame, opts: Options = {}): Promise<PublicProjection[]> {
  const now = +(opts.now ?? new Date());
  if (!(Date.parse(game.tip) > now)) return [];
  const request = opts.fetchImpl ?? fetch;
  const [match, season] = await Promise.all([pregame(game, opts), seasonLines("current", request)]);
  if (!match.year || !match.type || match.year !== season.year || match.type !== season.type) return [];
  const sides = await Promise.all(match.sides.map(async side => {
    const ids = [...new Set(side.games.filter(g => isId(g.id) && g.id !== game.id && g.date < now)
      .sort((a, b) => b.date - a.date).map(g => g.id))].slice(0, 3);
    const results = await Promise.all(ids.map(id => finalBox(id, request).catch(() => null)));
    const boxes = results.flatMap(box => {
      const team = box?.teams.get(side.teamId);
      return box && box.date < now && box.year === match.year && box.type === match.type && team ? [team] : [];
    });
    const players: PublicProjection[] = [];
    for (const p of season.players) {
      if (p.teamId !== side.teamId || p.games < 3 || p.line.min / p.games < 8) continue;
      const status = side.flags.find(f => f.id === p.id)?.status;
      if (status && excluded.test(status)) continue;
      const recent = boxes.flatMap(box => box.get(p.id) ?? []);
      if (boxes.length >= 2 && recent.length === 0) continue;
      const projection = forecast(p.line, p.games, season.total, recent);
      if (!valid(projection)) continue;
      players.push({ id: p.id, name: p.name, team: side.code, games: p.games, ...projection, ...(status && { status }) });
    }
    return balanceMinutes(players).sort((a, b) => b.pts - a.pts || b.min - a.min);
  }));
  // Never publish an incomplete matchup or a result that crossed tipoff.
  if (sides.some(side => side.length === 0) || match.tip <= +(opts.now ?? new Date())) return [];
  return sides.flat();
}
