import { useEffect, useState } from "react";
import { apiTimeout } from "../api";
import { isRow } from "../lib/boardPayload";
import { scoreboardDay } from "../lib/espnScoreboard";
import { useMinuteClock } from "./useMinuteClock";
import { validNbaId } from "./useNbaFeed";

export type Forecast = {
  id: string;
  tip: string;
  home: string;
  away: string;
  generatedAt: string;
  checkedAt?: string;
  phase: "preview" | "pregame" | "lineup" | "locked";
  source: "model" | "public";
  players: { name: string; team: string; pts: number; reb: number; ast: number; status?: string }[];
};

const time = (v: unknown): v is string => typeof v === "string" &&
  /(Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
const club = (v: unknown) => typeof v === "string" && /^[A-Z]{2,4}$/.test(v);

function validGame(value: unknown): value is Forecast {
  if (!isRow(value) || !validNbaId(value.id) || !time(value.tip) || !time(value.generatedAt) ||
      Date.parse(value.generatedAt) >= Date.parse(value.tip) || (value.checkedAt != null && !time(value.checkedAt)) ||
      !club(value.home) || !club(value.away) ||
      value.home === value.away || !["model", "public"].some(s => s === value.source) ||
      !["preview", "pregame", "lineup", "locked"].some(s => s === value.phase) ||
      !Array.isArray(value.players)) return false;
  return value.players.every(p => isRow(p) && typeof p.name === "string" && !!p.name.trim() &&
    (p.team === value.home || p.team === value.away) && (p.status == null || typeof p.status === "string") &&
    [p.pts, p.reb, p.ast].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0));
}

// The one public snapshot is safe to reuse across routes. Its generation
// time comes from the model, never from a repeat read of the same file.
type Cache = { games: Forecast[]; fetched: number; stale: boolean };
let current: Cache | undefined;
let pending: Promise<Cache> | undefined;

function readSlate() {
  return pending ??= fetch("/api/slate", {
    credentials: "omit", referrerPolicy: "no-referrer", signal: apiTimeout(6000),
  }).then(async response => {
    if (!response.ok) throw new Error("Slate unavailable");
    const body = await response.json();
    if (!isRow(body) || body.error || !time(body.updatedAt) || !Array.isArray(body.games))
      throw new Error("Invalid slate");
    const games = body.games.filter(validGame);
    if (body.games.length && !games.length) throw new Error("Invalid projections");
    current = { games, fetched: Date.now(), stale: response.headers.get("X-Slate-Stale") === "1" };
    return current;
  }).finally(() => { pending = undefined; });
}

export function useSlate() {
  const [snapshot, setSnapshot] = useState(current);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const now = useMinuteClock();
  const day = scoreboardDay(now);
  const clock = +now;

  useEffect(() => {
    if (document.hidden) return;
    if (current && clock - current.fetched < 120_000 && scoreboardDay(new Date(current.fetched)) === day) {
      setSnapshot(current);
      setFailed(false);
      return;
    }
    let live = true;
    readSlate().then(result => {
      if (live) { setSnapshot(result); setFailed(false); }
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [clock, day, retry]);

  // The board rolls over at Eastern midnight. Keep a late game visible
  // through tip, but never carry yesterday's frozen results into today.
  const games = (snapshot?.games ?? [])
    .filter(game => game.players.length && scoreboardDay(new Date(game.tip)) >= day)
    .map(game => Date.parse(game.tip) <= clock ? { ...game, phase: "locked" as const } : game)
    .sort((a, b) => Number(a.phase === "locked") - Number(b.phase === "locked") ||
      Date.parse(a.tip) - Date.parse(b.tip));
  return {
    games, failed: failed || !!snapshot?.stale, loading: !snapshot && !failed,
    retry: () => { setFailed(false); setRetry(n => n + 1); },
  };
}
