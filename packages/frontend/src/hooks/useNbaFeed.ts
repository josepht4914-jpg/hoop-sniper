import { useCallback } from "react";
import type { NbaFeeds } from "../../api/nba";
import { apiTimeout } from "../api";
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

export function validNbaId(id: string) {
  return /^[1-9]\d{0,11}$/.test(id);
}

// This data is isolated from model requests. Never put an ESPN ID into
// the player/projection API or send the admin token or search text here.
export async function fetchNba<K extends Feed>(feed: K, id = ""): Promise<Snapshot<NbaFeeds[K]>> {
  if (id && !validNbaId(id)) throw new Error("Invalid NBA ID");
  const url = "/scores/data?feed=" + feed + (id ? "&id=" + id : "");
  const hit = cache.get(url);
  if (hit && hit.expires > Date.now()) return hit.result as Snapshot<NbaFeeds[K]>;
  const existing = inflight.get(url);
  if (existing) return existing as Promise<Snapshot<NbaFeeds[K]>>;
  const promise = fetch(url, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: apiTimeout(3500),
  }).then(async response => {
    if (!response.ok) throw new Error("NBA feed unavailable");
    const snapshot = await response.json();
    if (!snapshot?.data || snapshot.feed !== feed || snapshot.id !== id ||
        !Number.isFinite(Date.parse(snapshot.checked))) throw new Error("Invalid NBA response");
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
