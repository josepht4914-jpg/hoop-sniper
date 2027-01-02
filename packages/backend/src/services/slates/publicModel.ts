import { identifiedBook } from "../analytics/marketPair";
// A pregame fallback for a sleeping database. Only public ESPN aggregates,
// completed box scores and reported availability are inputs. There are no
// synthetic betting lines, prices, probabilities, or database reads here.
import { checkpoint, dayKey, type Basis } from "./slateInputs";
import { parseTeamTotals, teamContext } from "./teamContext";
import { confirmedOut, rotationCandidates } from "./rotation";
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
export type PublicProjection = Player & Stats & { games: number; basis: Basis; status?: string };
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
const teamUrl = "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byteam?limit=50";
const leagueUrl = "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete?isqualified=false&limit=750";

// Share the league feed across a slate and cache *parsed* finals (each
// ESPN summary also includes a large, unused play-by-play). Failures retry
// on the next refresh. Bound the cache even if the server runs all season.
function cached<T>(
  ttl: number, load: (key: string, read: (url: string) => Promise<Row>) => Promise<T>,
  cacheable?: (value: T) => boolean,
) {
  type Entry = { expires: number; promise: Promise<T> };
  const stores = new WeakMap<typeof fetch, Map<string, Entry>>();
  return (key: string, request: typeof fetch, cacheKey = key): Promise<T> => {
    const store = stores.get(request) ?? new Map<string, Entry>();
    stores.set(request, store);
    const hit = store.get(cacheKey);
    if (hit && hit.expires > Date.now()) return hit.promise;
    if (store.size >= 128) store.delete(store.keys().next().value!);
    const promise = load(key, async url => {
      const res = await request(url, { redirect: "error", signal: AbortSignal.timeout(4500) });
      requireFeed(res.ok);
      return row(await res.json());
    });
    store.set(cacheKey, { expires: Date.now() + ttl, promise });
    const evict = () => { if (store.get(cacheKey)?.promise === promise) store.delete(cacheKey); };
    promise.then(value => { if (cacheable && !cacheable(value)) evict(); }, evict);
    return promise;
  };
}

// One optional bulk read per slate, never a read per player. A broken
// team response leaves matchup factors absent and usable player data intact.
const teamTotals = cached(30 * 60_000, async (_, read) => parseTeamTotals(await read(teamUrl)));
const excluded = /^(out|doubtful|suspended|inactive|ofs|ir|out for season)$/i;
// Require opposing team-specific prices instead of inferring which
// team gives points from a single top-level number.
function parseSpread(data: Row, home: string, away: string) {
  const observed = Date.now();
  const line = (v: unknown) => {
    const value = text(row(row(v).close).line);
    return /^(?:[+-]\d{1,2}(?:\.[05])?|0(?:\.0)?)$/.test(value) ? Number(value) : NaN;
  };
  for (const pick of rows(data.pickcenter)) {
    // Some feeds omit the team odds blocks entirely. When supplied, their
    // identifiers must agree with the preview before we grade a signed line.
    const h = row(pick.homeTeamOdds).teamId, a = row(pick.awayTeamOdds).teamId;
    if ((h != null && text(h) !== home) || (a != null && text(a) !== away)) continue;
    const book = text(row(pick.provider).name), sides = row(pick.pointSpread);
    const homeLine = line(sides.home), awayLine = line(sides.away);
    if (identifiedBook(book.toLowerCase()) && Number.isFinite(homeLine) && homeLine === -awayLine) {
      return { book, homeLine, observed };
    }
  }
}

// The price must identify the same two clubs as the scheduled preview.
function gamePrices(data: Row, home: string, away: string) {
  for (const market of rows(data.pickcenter)) {
    const h = row(market.homeTeamOdds), a = row(market.awayTeamOdds);
    if (text(h.teamId) !== home || text(a.teamId) !== away) continue;
    const book = text(row(market.provider).name);
    const price = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && Math.abs(n) >= 100 && Math.abs(n) < 100000;
    const odds = price(h.moneyLine) && price(a.moneyLine) ? {home:h.moneyLine,away:a.moneyLine} : undefined;
    const t = market.overUnder;
    const total = typeof t === "number" && t > 100 && t < 400 && Number.isInteger(2*t) ? t : undefined;
    if (identifiedBook(book.toLowerCase()) && (odds || total)) return {book,odds,total,observed:new Date().toISOString()};
  }
}

const loadPreview = cached(60_000, async (id, read) => {
  const data = await read(summaryUrl(id));
  const header = row(data.header);
  const comp = rows(header.competitions)[0];
  const status = row(row(comp?.status).type);
  requireFeed(header.id === id && comp?.id === id && status.name === "STATUS_SCHEDULED" &&
    status.completed !== true && (!status.state || status.state === "pre"));
  const club = (where: string) => {
    const team = row(rows(comp.competitors).find(c => c.homeAway === where)?.team);
    const teamId = text(team.id), code = text(team.abbreviation);
    requireFeed(isId(teamId) && code);
    return { teamId, code };
  };
  const home = club("home"), away = club("away");
  requireFeed(home.teamId !== away.teamId && home.code !== away.code);
  const side = ({ teamId, code }: ReturnType<typeof club>) => {
    const injuries = rows(data.injuries).find(t => row(t.team).id === teamId)?.injuries;
    // A missing team must not look like a clean injury report.
    requireFeed(Array.isArray(injuries));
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
  // A valid market does not imply complete injury reports. Let the
  // projection worker retry partial reports immediately without losing
  // the independently verified quote from this observation.
  let sides: ReturnType<typeof side>[] | undefined;
  try { sides = [side(home), side(away)]; } catch { /* retry next preview */ }
  const season = row(header.season);
  return { neutral: comp.neutralSite, tip: Date.parse(text(comp.date)), year: season.year,
    type: season.type, home, away, sides, prices: gamePrices(data, home.teamId, away.teamId),
    quote: parseSpread(data, home.teamId, away.teamId) };
}, data => !!data.sides);

// The last call before a lineup deadline must not satisfy the first
// availability check after it, even within the same one-minute cache TTL.
function preview(game: Pick<PublicGame, "id" | "tip">, request: typeof fetch, now = Date.now()) {
  const tip = Date.parse(game.tip);
  return loadPreview(game.id, request, [game.id, tip, checkpoint(tip - now)].join(":"));
}

// A shared scheduled preview can supply both availability and a spread.
// Never re-label a cached quote with a later observation time.
export async function publicSpread(
  game: Pick<PublicGame, "id" | "tip" | "home" | "away">, request = fetch,
) {
  const tip = Date.parse(game.tip);
  if (!isId(game.id) || !(tip > Date.now())) return;
  const match = await preview(game, request);
  if (match.tip !== tip || Date.now() >= tip || match.home.code !== game.home ||
      match.away.code !== game.away || ![2, 3].includes(Number(match.type))) return;
  return match.quote;
}

export async function publicPrices(game: Pick<PublicGame, "id"|"tip"|"home"|"away">) {
  if (!isId(game.id) || Date.parse(game.tip) <= Date.now()) return;
  const p = await preview(game, fetch);
  if (p.tip === Date.parse(game.tip) && p.tip > Date.now() && p.home.code === game.home &&
      p.away.code === game.away && [2,3].includes(Number(p.type))) return p.prices;
}

async function pregame(game: PublicGame, opts: Options) {
  const tip = Date.parse(game.tip);
  requireFeed(isId(game.id) && tip > +(opts.now ?? new Date()) && game.homeId !== game.awayId);
  const data = await preview(game, opts.fetchImpl ?? fetch, opts.now?.getTime());
  requireFeed(data.sides);
  const [home, away] = data.sides;
  requireFeed(data.tip === tip && home.teamId === game.homeId && away.teamId === game.awayId &&
    home.code === game.home && away.code === game.away);
  return { ...data, sides: data.sides };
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
  const total = zero(), published = zero();
  const byPosition = new Map<string, Stats>();
  const players = people.flatMap(p => {
    const player = row(p.athlete);
    const id = text(player.id);
    const name = text(player.displayName);
    const teamId = text(player.teamId);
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
    // Include free agents and traded players for the cross-feed checksum.
    add(published, line);
    if (!isId(id) || !name || !isId(teamId) || row(player.status).type !== "active" ||
        !Number.isInteger(games) || games < 1 || !valid(line)) return [];
    add(total, line);
    const position = text(row(player.position).abbreviation);
    const group = byPosition.get(position) ?? zero();
    add(group, line);
    byPosition.set(position, group);
    // Archive season shooting rates for postgame comparisons only. Reject
    // partial or internally inconsistent rows without dropping the player.
    const fga = field("offensive", "fieldGoalsAttempted"), fgm = field("offensive", "fieldGoalsMade");
    const tpa = field("offensive", "threePointFieldGoalsAttempted"), tpm = field("offensive", "threePointFieldGoalsMade");
    const fta = field("offensive", "freeThrowsAttempted"), ftm = field("offensive", "freeThrowsMade");
    const shots = [fga, fgm, tpa, tpm, fta, ftm].every(n => Number.isSafeInteger(n) && n >= 0) &&
      tpa <= fga && tpm <= tpa && tpm <= fgm && fgm - tpm <= fga - tpa && ftm <= fta &&
      line.pts === 2 * fgm + tpm + ftm ? { fga, fgm, tpa, tpm, fta } : undefined;
    return [{ id, name, teamId, games, position, line, shots }];
  });
  requireFeed(valid(total) && players.length > 1 && new Set(players.map(p => p.id)).size === players.length);
  return { year: season.year, type: row(season.type).type, total, published, byPosition, players };
});

const finalBox = cached(12 * 3600_000, async (id, read) => {
  const data = await read(summaryUrl(id));
  const header = row(data.header);
  const comp = rows(header.competitions)[0];
  const season = row(header.season);
  const status = row(row(comp?.status).type);
  requireFeed(header.id === id && comp?.id === id && status.completed === true && status.name === "STATUS_FINAL");
  const teams = new Map<string, Map<string, Stats>>();
  const completeTeams = new Set<string>();
  for (const t of rows(row(data.boxscore).players)) {
    const sheet = rows(t.statistics)[0];
    if (!sheet || !Array.isArray(sheet.labels)) continue;
    const labels = sheet.labels;
    const players = new Map<string, Stats>();
    let complete = true;
    for (const entry of rows(sheet.athletes)) {
      const key = text(row(entry.athlete).id);
      if (entry.didNotPlay === true) continue;
      if (!isId(key) || !Array.isArray(entry.stats)) {
        complete = false;
        continue;
      }
      if (players.has(key)) complete = false;
      const values = entry.stats;
      const stat = (label: string) => {
        const s = text(values[labels.indexOf(label)]);
        return /^\d{1,3}$/.test(s) ? Number(s) : NaN;
      };
      const line = { min: stat("MIN"), pts: stat("PTS"), reb: stat("REB"), ast: stat("AST") };
      if (valid(line)) players.set(key, line);
      else complete = false;
    }
    if (players.size) teams.set(text(row(t.team).id), players);
    const minutes = [...players.values()].reduce((sum, p) => sum + p.min, 0);
    // Allow five minutes for rounding of the 240 regulation player-minutes.
    if (complete && players.size >= 5 && minutes >= 235) completeTeams.add(text(row(t.team).id));
  }
  requireFeed(teams.size === 2);
  const gameCounts = new Map<string, number>();
  for (const side of rows(comp.competitors)) {
    const record = text(rows(side.record).find(r => r.type === "total")?.summary);
    if (/^\d{1,2}-\d{1,2}$/.test(record)) {
      const [won, lost] = record.split("-").map(Number);
      gameCounts.set(text(row(side.team).id), won + lost);
    }
  }
  const home = rows(comp.competitors).find(c => c.homeAway === "home");
  const homeId = comp.neutralSite === false ? text(row(home?.team).id) : "";
  return { date: Date.parse(text(comp.date)), year: season.year, type: season.type, teams, gameCounts, completeTeams,
    homeId: teams.has(homeId) ? homeId : undefined };
});

type Appearance = { line: Stats; date: number; home?: boolean };
const round = (n: number) => Math.round(n * 10) / 10;
const four = (n: number) => Math.round(n * 10_000) / 10_000;
function averages(line: Stats, games: number) {
  return { min: round(line.min / games), pts: round(line.pts / games),
    reb: round(line.reb / games), ast: round(line.ast / games) };
}

// Empirical Bayes with a discounted history. A Gamma prior on events per
// minute contributes 72 pseudo-minutes at the leave-one-out peer rate.
// The Poisson working likelihood gives the posterior mean below. This is
// a point estimate, not a claim that NBA scoring increments are independent.
function forecast(season: Stats, games: number, peers: Stats, original: Stats, recent: Appearance[]) {
  let last = zero();
  recent.forEach(game => add(last, game.line));
  let n = recent.length;
  // Remove the recent observations before weighting the older sample.
  // Do not create negative counts if season totals lag yesterday's final.
  if (games < n || (games > n && season.min <= last.min) ||
      (["min", "pts", "reb", "ast"] as const).some(k => season[k] < last[k] ||
        (games === n && k !== "min" && season[k] !== last[k]))) {
    n = 0;
    last = zero();
  }
  const older = games - n;
  const minutesWeight = Math.min(1, 6 / Math.max(1, older));
  const rateWeight = Math.min(1, 12 / Math.max(1, older));
  const exposure = (season.min - last.min) * rateWeight + last.min;
  const min = Math.min(42, ((season.min - last.min) * minutesWeight + last.min) / (older * minutesWeight + n));
  const expected = (k: "pts" | "reb" | "ast") => {
    const prior = (peers[k] - original[k]) / (peers.min - original.min);
    const observed = (season[k] - last[k]) * rateWeight + last[k];
    return min * (observed + 72 * prior) / (exposure + 72);
  };
  // Center the historical portion at a balanced schedule. Only verified
  // recent player appearances can move that fraction away from 50%.
  const homeShare = .5 + (n ? recent.reduce((sum, game) =>
    sum + (game.home === undefined ? 0 : game.home ? .5 : -.5) * game.line.min, 0) / (exposure + 72) : 0);
  return {
    values: { min, pts: expected("pts"), reb: expected("reb"), ast: expected("ast") },
    priorPct: round(100 * 72 / (exposure + 72)), homeShare,
    recent: n ? { ...averages(last, n), games: n } : undefined,
  };
}

// Constrain rotations to 240 regulation minutes. A missing teammate can
// relieve this constraint, but we never inflate an incomplete roster.
function balanceMinutes(players: PublicProjection[]) {
  const total = players.reduce((sum, p) => sum + p.min, 0);
  const excess = Math.max(0, total - 240);
  const weight = players.reduce((sum, p) => sum + p.min * (48 - p.min), 0);
  return players.map(p => {
    const share = excess / weight;
    const scale = share * 48 >= 1 ? 240 / total : 1 - share * (48 - p.min);
    const min = Math.floor(p.min * scale * 10) / 10;
    const { matchup, court, backToBackPct } = p.basis;
    // Match the full model's small venue offsets and asymmetric overnight
    // penalty. Do not infer any specific defender from team-level stats.
    function adjusted(key: "pts" | "reb" | "ast") {
      const rate = p[key] * scale * (matchup?.pace ?? 1) * (matchup?.defense[key] ?? 1);
      const venue = court * (key === "pts" ? .25 : .10);
      return round(Math.max(0, rate * (1 - backToBackPct / 100) + venue));
    }
    const base = { pts: round(p.pts * scale), reb: round(p.reb * scale), ast: round(p.ast * scale) };
    return { ...p, min, pts: adjusted("pts"), reb: adjusted("reb"), ast: adjusted("ast"),
      basis: { ...p.basis, min, base } };
  });
}

export async function projectPublicGame(game: PublicGame, opts: Options = {}): Promise<PublicProjection[]> {
  const now = +(opts.now ?? new Date());
  if (!(Date.parse(game.tip) > now)) return [];
  const request = opts.fetchImpl ?? fetch;
  const [match, season, totals] = await Promise.all([
    pregame(game, opts), seasonLines("current", request), teamTotals("current", request).catch(() => undefined),
  ]);
  if (!match.year || (match.type !== 2 && match.type !== 3) ||
      match.year !== season.year || match.type !== season.type) return [];
  // ESPN can publish a final before its season tables catch up. Use team
  // game counts as the player cutoff only when all three league-wide totals
  // agree across feeds (including players who moved teams). Preserve the
  // original peer prior, which excludes this player's published line.
  const league = totals && totals.year === match.year && totals.type === match.type ? totals : undefined;
  const aligned = league && (["pts", "reb", "ast"] as const).every(k =>
    league.lines.reduce((sum, t) => sum + t.own[k], 0) === season.published[k]);
  const previousDay = dayKey(match.tip, -1);
  const sides = await Promise.all(match.sides.map(async (side, index) => {
    const opponent = match.sides[1 - index];
    const venue = match.neutral === true ? "neutral" : match.neutral === false ? (index ? "away" : "home") : undefined;
    const ctx = league && teamContext(league, side.teamId, opponent.teamId);
    const cutoff = match.type === 2 ? league?.lines.find(t => t.id === side.teamId)?.games : undefined;
    const matchup = ctx && {
      games: ctx.games, pace: four(ctx.pace),
      defense: { pts: four(ctx.defense.pts), reb: four(ctx.defense.reb), ast: four(ctx.defense.ast) },
    };
    const ids = [...new Set(side.games.filter(g => isId(g.id) && g.id !== game.id && g.date < now)
      .sort((a, b) => b.date - a.date).map(g => g.id))].slice(0, 3);
    const results = await Promise.all(ids.map(id => finalBox(id, request).catch(() => null)));
    const boxes = results.flatMap(box => {
      const team = box?.teams.get(side.teamId);
      return box && box.date < now && box.year === match.year && box.type === match.type && team
        ? [{ team, date: box.date, count: box.gameCounts.get(side.teamId), complete: box.completeTeams.has(side.teamId),
          home: box.homeId ? box.homeId === side.teamId : undefined }] : [];
    });
    const beyond = cutoff ? boxes.filter(b => b.count && b.count > cutoff)
      .sort((a, b) => a.count! - b.count!) : [];
    const bridge = cutoff && aligned && beyond.every((b, i) => b.count === cutoff + i + 1);
    // A partial box can establish an appearance but cannot establish an
    // absence. Otherwise two truncated reports can erase a healthy starter.
    const completeGames = boxes.filter(box => box.complete).length;
    const players: PublicProjection[] = [];
    for (const p of season.players) {
      if (p.teamId !== side.teamId) continue;
      const status = side.flags.find(f => f.id === p.id)?.status;
      if (status && excluded.test(status)) continue;
      const recent = boxes.flatMap(box => {
        const line = box.team.get(p.id);
        return line ? [{ line, date: box.date, home: box.home }] : [];
      });
      // Allow a new rotation player with verified recent minutes, but no
      // projections based on a tiny season sample without a recent game.
      if (!recent.length && (completeGames >= 2 || p.games < 3)) continue;
      if (p.line.min / p.games < 8 &&
          (!recent.length || recent.reduce((sum, r) => sum + r.line.min, 0) / recent.length < 8)) continue;
      const group = season.byPosition.get(p.position);
      const prior = group && group.min - p.line.min >= 5_000 &&
        (p.position === "G" || p.position === "F" || p.position === "C") ? p.position : "NBA";
      const line = { ...p.line };
      let games = p.games;
      if (bridge) {
        for (const box of beyond) {
          const appearance = box.team.get(p.id);
          if (appearance) { add(line, appearance); games++; }
        }
      }
      const unverifiedLag = beyond.length && !bridge;
      const result = forecast(line, games, prior === "NBA" ? season.total : group!, p.line,
        unverifiedLag ? [] : recent);
      if (!valid(result.values)) continue;
      const court = venue === "home" ? 1 - result.homeShare : venue === "away" ? -result.homeShare : 0;
      const playedYesterday = recent.some(g => dayKey(g.date) === previousDay);
      const basis: Basis = {
        games, season: averages(line, games), recent: result.recent, prior, priorPct: result.priorPct,
        venue, court: four(court), backToBackPct: playedYesterday ? (venue === "away" ? 5.5 : 3) : 0,
        matchup, min: result.values.min, base: result.values,
      };
      players.push({ id: p.id, name: p.name, team: side.code, games, ...result.values, basis,
        ...(status && { status }) });
    }
    const balanced = balanceMinutes(players);
    const missing = confirmedOut(side.flags);
    const roster = season.players.filter(p => p.teamId === side.teamId);
    const candidates = rotationCandidates(balanced, missing, roster, boxes, now);
    const names = missing.map(p => p.name);
    const byId = new Map(roster.map(p => [p.id, p]));
    for (const p of balanced) {
      p.basis.out = names;
      p.basis.rotation = candidates.get(p.id);
      const seasonPlayer = byId.get(p.id);
      if (seasonPlayer?.shots) {
        // Numerator and exposure come from the same published season, even
        // when the points model has bridged a recently finished game.
        const scale = p.min / seasonPlayer.line.min;
        const { fga, fgm, tpa, tpm, fta } = seasonPlayer.shots;
        p.basis.shots = { fga: four(fga * scale), fgm: four(fgm * scale), tpa: four(tpa * scale),
          tpm: four(tpm * scale), fta: four(fta * scale) };
      }
    }
    return balanced.sort((a, b) => b.pts - a.pts || b.min - a.min);
  }));
  if (sides.some(side => side.length === 0) || match.tip <= +(opts.now ?? new Date())) return [];
  return sides.flat();
}
