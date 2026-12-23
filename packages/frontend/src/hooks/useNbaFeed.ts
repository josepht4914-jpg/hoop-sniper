import { useCallback } from "react";
import type { NbaFeeds } from "../../api/nba";
import { apiTimeout } from "../api";
import { isRow } from "../lib/boardPayload";
import { useBoardFeed } from "./useBoardFeed";

export type NbaPlayer = NbaFeeds["directory"]["players"][number];
export type NbaTeam = NbaFeeds["teams"]["teams"][number];
export type NbaGame = NbaFeeds["game"];
export type NbaStats = NbaFeeds["overview"]["splits"][number];

type Feed = keyof NbaFeeds;
type Snapshot<T> = { checked: string; data: T };
const inflight = new Map<string, Promise<Snapshot<unknown>>>();
const cache = new Map<string, { expires: number; result: Snapshot<unknown> }>();
const ttl: Record<Feed, number> = {
  teams: 600, roster: 120, directory: 300, overview: 60, standings: 60, game: 10,
};

export function validNbaId(id: unknown): id is string {
  return typeof id === "string" && /^[1-9]\d{0,11}$/.test(id);
}

type Row = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" && !!value.trim();
const timestamp = (value: unknown) => typeof value === "string" &&
  /(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0;
const fields = (row: Row, keys: string[]) => keys.every(key => row[key] == null || typeof row[key] === "string");
const list = (value: unknown, check: (row: Row) => boolean, allowEmpty = false) =>
  Array.isArray(value) && (allowEmpty || value.length > 0) && value.every(item => isRow(item) && check(item));
const player = (row: Row) => validNbaId(row.id) && text(row.name) && fields(row, ["position", "jersey"]);
const team = (row: Row) => validNbaId(row.id) && text(row.name) && typeof row.code === "string" && /^[A-Z]{2,4}$/.test(row.code);
const stats = (row: Row) => fields(row, ["pts", "ast", "reb", "min", "fg", "three", "stl", "blk", "games"]);

// Validate the nested rows before caching. An envelope with the requested
// ID can still carry the wrong team, a partial game or an unusable directory.
function validData(feed: Feed, id: string, data: unknown): boolean {
  if (!isRow(data)) return false;
  switch (feed) {
    case "directory": return list(data.players, player);
    case "teams": return list(data.teams, team);
    case "roster": return isRow(data.team) && data.team.id === id && team(data.team) &&
      fields(data, ["season"]) && list(data.players, player);
    case "standings": return fields(data, ["season"]) && list(data.conferences, group =>
      text(group.name) && list(group.teams, row => team(row) && count(row.wins) && count(row.losses) &&
        fields(row, ["pct", "gb", "lastTen", "streak"])));
    case "overview": return Array.isArray(data.splits) && Array.isArray(data.recent) &&
      data.splits.length + data.recent.length > 0 &&
      list(data.splits, row => text(row.label) && stats(row), true) &&
      list(data.recent, row => validNbaId(row.id) && timestamp(row.date) && text(row.opponent) &&
        fields(row, ["result", "at"]) && stats(row), true);
    case "game": {
      const { away, home, scheduled, live, started } = data;
      const side = (row: Row) => team(row) && fields(row, ["record"]) &&
        (started ? count(row.score) : row.score === null) &&
        Array.isArray(row.periods) && row.periods.every(n => n === null || count(n)) &&
        list(row.players, p => player(p) && stats(p), true) &&
        (started || (!row.periods.length && Array.isArray(row.players) && !row.players.length));
      return data.id === id && timestamp(data.date) && fields(data, ["venue", "status"]) &&
        typeof scheduled === "boolean" && typeof live === "boolean" && typeof started === "boolean" &&
        (!scheduled || !started) && (!live || started) && (scheduled || text(data.status)) &&
        isRow(home) && isRow(away) && side(home) && side(away) &&
        home.id !== away.id && home.code !== away.code &&
        (!started || live || (!!home.score && !!away.score && home.score !== away.score));
    }
  }
}

// This data is isolated from model requests. Never put an ESPN ID into
// the player/projection API or send the admin token or search text here.
export async function fetchNba<K extends Feed>(feed: K, id = ""): Promise<Snapshot<NbaFeeds[K]>> {
  const needsId = feed === "game" || feed === "overview" || feed === "roster";
  if ((needsId ? !validNbaId(id) : id !== "") || (feed === "roster" && Number(id) > 30))
    throw new Error("Invalid NBA ID");
  const url = "/scores/data?feed=" + feed + (id ? "&id=" + id : "");
  const hit = cache.get(url);
  if (hit && hit.expires > Date.now()) return hit.result as Snapshot<NbaFeeds[K]>;
  const existing = inflight.get(url);
  if (existing) return existing as Promise<Snapshot<NbaFeeds[K]>>;
  const promise = fetch(url, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: apiTimeout(8000),
  }).then(async response => {
    if (!response.ok) throw new Error("NBA feed unavailable");
    const snapshot = await response.json();
    if (snapshot?.feed !== feed || snapshot.id !== id || !timestamp(snapshot.checked) ||
        !validData(feed, id, snapshot.data)) throw new Error("Invalid NBA response");
    if (cache.size >= 100) cache.delete(cache.keys().next().value!);
    cache.set(url, { expires: Date.now() + ttl[feed] * 1000, result: snapshot });
    return snapshot as Snapshot<NbaFeeds[K]>;
  }).finally(() => inflight.delete(url));
  inflight.set(url, promise);
  return promise;
}

export function useNbaFeed<K extends Feed>(feed: K, id = "") {
  return useBoardFeed(useCallback(() => fetchNba(feed, id), [feed, id]));
}

export function filterNbaPlayers(players: NbaPlayer[], query: string) {
  const clean = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]/g, "");
  const term = clean(query);
  return term ? players.filter(player => clean(player.name).includes(term)) : players;
}
