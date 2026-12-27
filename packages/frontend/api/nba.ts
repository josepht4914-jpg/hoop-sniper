// Read-only, same-origin NBA data for an unavailable model database. Inputs
// are feed names and numeric ESPN IDs only. Provider URLs, headers, news,
// odds and third-party HTML are intentionally absent from the response.
type NbaRequest = { method?: string; url?: string };
type NbaResponse = {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body: string): unknown;
};

const site = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
const athletes = "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes";
const validId = /^[1-9]\d{0,11}$/;

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(row) : [];
const text = (value: unknown) => typeof value === "string" && value.length <= 100 ? value.trim() : "";
const idOf = (value: unknown) => validId.test(text(value)) ? text(value) : "";
const abbr = (value: unknown) => /^[A-Z]{2,4}$/.test(text(value)) ? text(value) : "";
const number = (value: unknown) => /^\d{1,3}$/.test(text(value)) ? Number(value) : null;
function requireData(condition: unknown): asserts condition {
  if (!condition) throw new Error("Incomplete NBA feed");
}

function teamInfo(data: unknown) {
  const team = row(data);
  const id = idOf(team.id);
  const name = text(team.displayName);
  const code = abbr(team.abbreviation);
  requireData(id && name && code);
  return { id, name, code };
}

function playerInfo(data: unknown) {
  const player = row(data);
  const id = idOf(player.id);
  const name = text(player.displayName);
  requireData(id && name);
  return { id, name, position: text(row(player.position).abbreviation), jersey: text(player.jersey) };
}

function standings(data: Row) {
  const conferences = rows(data.children).filter(group => group.isConference === true).map(group => {
    const teams = rows(row(group.standings).entries).map(entry => {
      const stats = rows(entry.stats);
      const stat = (name: string) => text(stats.find(s => s.name === name)?.displayValue);
      const wins = number(stat("wins"));
      const losses = number(stat("losses"));
      requireData(wins !== null && losses !== null);
      return { ...teamInfo(entry.team), wins, losses, pct: stat("winPercent"), gb: stat("gamesBehind"),
        streak: stat("streak"), lastTen: stat("Last Ten Games") };
    });
    requireData(teams.length && text(group.name));
    // A projected playoff seed is not an observed rank. Use record only.
    teams.sort((a, b) => b.wins / (b.wins + b.losses || 1) - a.wins / (a.wins + a.losses || 1)
      || a.name.localeCompare(b.name));
    return { name: text(group.name), teams };
  });
  requireData(conferences.length);
  return { season: text(row(data.season).displayName), conferences };
}

// Match labels to values before selecting columns. Feeds order PTS, REB,
// etc. differently. An absent stat must never turn into a 0.
function stats(labels: unknown, values: unknown) {
  const stat = (key: string) => {
    if (!Array.isArray(labels) || !Array.isArray(values)) return "";
    const value = text(values[labels.indexOf(key)]);
    if (!/^(?:\d+|\d*\.\d+)$/.test(value)) return "";
    return key.endsWith("%") && Number(value) > 100 ? "" : value;
  };
  return { pts: stat("PTS"), reb: stat("REB"), ast: stat("AST"), min: stat("MIN"),
    stl: stat("STL"), blk: stat("BLK"), fg: stat("FG%"), three: stat("3P%"), games: stat("GP") };
}

function game(data: Row, id: string) {
  const header = row(data.header);
  const competition = rows(header.competitions)[0];
  requireData(competition && header.id === id && (!competition.id || competition.id === id));
  const date = text(competition.date);
  const status = row(row(competition.status).type);
  const scheduled = status.name === "STATUS_SCHEDULED";
  const live = status.state === "in";
  const final = status.completed === true || status.name === "STATUS_FINAL";
  const started = live || final;
  requireData(!(scheduled && started) && !(live && final));
  requireData(/(Z|[+-]\d\d:\d\d)$/.test(date) && Number.isFinite(Date.parse(date)));
  requireData(scheduled || text(status.shortDetail));

  function side(location: "home" | "away") {
    const competitor = rows(competition.competitors).find(team => team.homeAway === location);
    requireData(competitor);
    const team = teamInfo(competitor.team);
    const score = started ? number(competitor.score) : null;
    requireData(!started || score !== null);
    const box = rows(row(data.boxscore).players).find(p => row(p.team).id === team.id);
    const sheet = rows(box?.statistics)[0];
    const players = started ? rows(sheet?.athletes)
      .filter(p => p.didNotPlay !== true && idOf(row(p.athlete).id) && text(row(p.athlete).displayName))
      .map(p => ({ ...playerInfo(p.athlete), ...stats(sheet.labels, p.stats) }))
      .filter(p => p.min || p.pts || p.ast || p.reb) : [];
    return { ...team, score, players, record: text(rows(competitor.record).find(r => r.type === "total")?.displayValue),
      periods: started ? rows(competitor.linescores).map(line => number(line.displayValue)) : [] };
  }
  const away = side("away");
  const home = side("home");
  requireData(home.id !== away.id && home.code !== away.code);
  if (final) requireData(home.score && away.score && home.score !== away.score);
  return { id, date, scheduled, live, started, status: text(status.shortDetail), away, home,
    venue: text(row(row(data.gameInfo).venue).fullName) };
}

function overview(data: Row) {
  const summary = row(data.statistics);
  const splits = rows(summary.splits).filter(s => text(s.displayName)).map(s =>
    ({ label: text(s.displayName), ...stats(summary.labels, s.stats) }));
  const log = row(data.gameLog);
  const sheet = rows(log.statistics).find(s => s.displayName === "totals");
  const recent = rows(sheet?.events).flatMap(item => {
    const id = idOf(item.eventId);
    const event = row(row(log.events)[id]);
    const date = text(event.gameDate);
    const opponent = abbr(row(event.opponent).abbreviation);
    if (!id || event.id !== id || !opponent || !/(Z|[+-]\d\d:\d\d)$/.test(date) ||
        !Number.isFinite(Date.parse(date))) return [];
    return [{ id, date, opponent, result: text(event.gameResult), at: text(event.atVs),
      ...stats(sheet?.labels, item.stats) }];
  });
  requireData(splits.length || recent.length);
  return { splits, recent };
}

function directory(data: Row) {
  // ESPN includes inactive players even with active=true.
  const players = rows(data.items).filter(p => p.active === true).map(playerInfo);
  requireData(players.length && data.pageCount === 1 && data.count === rows(data.items).length);
  return { players };
}

function teams(data: Row) {
  const league = rows(rows(data.sports)[0]?.leagues)[0];
  const teams = rows(league?.teams).map(item => teamInfo(item.team));
  requireData(teams.length);
  return { teams };
}

function roster(data: Row, id: string) {
  const team = teamInfo(data.team);
  const players = rows(data.athletes).map(playerInfo);
  requireData(team.id === id && players.length);
  return { team, players, season: text(row(data.team).seasonSummary) };
}

async function read(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(2800), redirect: "error", credentials: "omit" });
  requireData(response.ok);
  return row(await response.json());
}

const feeds = {
  directory: {
    ttl: 900, needsId: false,
    load: async () => directory(await read("https://sports.core.api.espn.com/v3/sports/basketball/nba/athletes?limit=1000&active=true")),
  },
  teams: { ttl: 3600, needsId: false, load: async () => teams(await read(site + "/teams?limit=100")) },
  standings: {
    ttl: 120, needsId: false,
    load: async () => standings(await read("https://site.api.espn.com/apis/v2/sports/basketball/nba/standings")),
  },
  roster: { ttl: 300, needsId: true, load: async (id: string) => roster(await read(site + "/teams/" + id + "/roster"), id) },
  game: { ttl: 15, needsId: true, load: async (id: string) => game(await read(site + "/summary?event=" + id), id) },
  overview: { ttl: 120, needsId: true, load: async (id: string) => overview(await read(athletes + "/" + id + "/overview")) },
};

export type NbaFeeds = { [K in keyof typeof feeds]: Awaited<ReturnType<typeof feeds[K]["load"]>> };

const pending = new Map<string, Promise<string>>();
export default async function nba(req: NbaRequest, res: NbaResponse) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET");
    return res.end('{"error":"GET only"}');
  }
  const params = new URLSearchParams((req.url || "").split("?", 2)[1]);
  const key = params.get("feed") || "";
  const id = params.get("id") || "";
  const feed = Object.prototype.hasOwnProperty.call(feeds, key) ? feeds[key as keyof typeof feeds] : null;
  if (!feed || params.getAll("feed").length !== 1 ||
      Array.from(params.keys()).some(name => name !== "feed" && name !== "id") ||
      (feed.needsId ? !validId.test(id) || params.getAll("id").length !== 1 : params.has("id")) ||
      (key === "roster" && Number(id) > 30)) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid NBA request"}');
  }
  try {
    const requestKey = key + "/" + id;
    let promise = pending.get(requestKey);
    if (!promise) {
      // Serialize once for all callers that share the same provider response.
      promise = feed.load(id)
        .then(data => JSON.stringify({ feed: key, id, checked: new Date().toISOString(), data }))
        .finally(() => pending.delete(requestKey));
      pending.set(requestKey, promise);
    }
    const body = await promise;
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=" + feed.ttl);
    res.end(body);
  } catch {
    res.statusCode = 503;
    res.end('{"error":"NBA data unavailable"}');
  }
}
