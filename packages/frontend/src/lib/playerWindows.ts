import type { GameLog, PlayedGame } from "../../api/gamelog";
import { publicFeed } from "./publicFeed";

export const windows = [5, 10, 15, 20, 30, 50, "Season", "All"] as const;
export type PlayerWindow = typeof windows[number];
export const sizeOf = (choice: PlayerWindow) => choice === "Season" ? 0 : choice === "All" ? 100 : choice;
type Counting = "min" | "pts" | "reb" | "ast" | "stl" | "blk" | "pf" | "tov";
type Shooting = "fg" | "three" | "ft";

export function averages(games: PlayedGame[]) {
  const sum = (key: Counting) => games.reduce((a, g) => a + (g[key] ?? 0), 0);
  const mean = (key: Counting) => games.length && games.every(g => g[key] !== null) ? (sum(key) / games.length).toFixed(1) : "—";
  // A 1-for-1 game cannot carry the same weight as a 4-for-19 game.
  // If a split is missing, leave that statistic unavailable.
  const attempts = (key: Shooting) => games.reduce((a, g) => a + (g[key]?.[1] ?? 0), 0);
  const percent = (key: Shooting) => {
    const total = attempts(key);
    if (!total || games.some(g => !g[key])) return "—";
    const made = games.reduce((a, g) => a + (g[key]?.[0] ?? 0), 0);
    return (100 * made / total).toFixed(1);
  };
  const tsa = attempts("fg") + .44 * attempts("ft");
  return {
    PTS: mean("pts"), REB: mean("reb"), AST: mean("ast"), MIN: mean("min"),
    "FG%": percent("fg"), "3P%": percent("three"), "FT%": percent("ft"),
    "TS%": tsa && games.every(g => g.fg && g.ft) ? (100 * sum("pts") / (2 * tsa)).toFixed(1) : "—",
    STL: mean("stl"), BLK: mean("blk"), TO: mean("tov"), PF: mean("pf"),
  };
}

const pending = new Map<string, Promise<GameLog>>();
const cache = new Map<string, { expires: number; value: GameLog }>();
const id = (v: unknown) => typeof v === "string" && /^[1-9]\d{0,11}$/.test(v);
const count = (n: number) => Number.isInteger(n) && n >= 0;
const valid = (g: PlayedGame) => g && id(g.id) && typeof g.date === "string" && Number.isFinite(Date.parse(g.date)) &&
  /^[A-Z]{2,4}$/.test(g.team) && /^[A-Z]{2,4}$/.test(g.opponent) && /^(vs|@)$/.test(g.at) && /^[WL]$/.test(g.result) &&
  [g.pts, g.reb, g.ast, g.min].every(count) && [g.stl, g.blk, g.pf, g.tov].every(n => n === null || count(n)) &&
  [g.fg, g.three, g.ft].every(m => m === null || (Array.isArray(m) && m.length === 2 && m.every(count) && m[0] <= m[1]));

export async function fetchLog(player: string, season?: number): Promise<GameLog> {
  if (!id(player) || (season != null && !Number.isInteger(season))) throw new Error("Invalid player");
  const url = "/api/gamelog?id=" + player + (season ? "&season=" + season : "");
  const hit = cache.get(url);
  if (hit && hit.expires > Date.now()) return hit.value;
  const prior = pending.get(url);
  if (prior) return prior;
  const request = publicFeed(url).then(async response => {
    if (!response.ok) throw new Error("Game log unavailable");
    const body: GameLog = await response.json();
    if (body?.player !== player || !Number.isInteger(body.season) || (season && body.season !== season) ||
        !Number.isFinite(Date.parse(body.checked)) || !Array.isArray(body.games) || !body.games.length ||
        body.games.length > 100 || !body.games.every(valid) ||
        (body.previous !== null && (!Number.isInteger(body.previous) || body.previous >= body.season)))
      throw new Error("Invalid game log");
    if (cache.size >= 40) cache.delete(cache.keys().next().value!);
    cache.set(url, { value: body, expires: Date.now() + 300_000 });
    return body;
  }).finally(() => pending.delete(url));
  pending.set(url, request);
  return request;
}
