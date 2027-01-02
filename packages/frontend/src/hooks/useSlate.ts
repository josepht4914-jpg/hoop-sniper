import { useEffect, useState } from "react";
import { publicFeed } from "../lib/publicFeed";
import { instant, isRow } from "../lib/boardPayload";
import { scoreboardDay } from "../lib/espnScoreboard";
import { useMinuteClock } from "./useMinuteClock";
import { validNbaId } from "./useNbaFeed";

type Line = { pts: number; reb: number; ast: number };
type Averages = Line & { min: number };
export type ForecastPlayer = Line & {
  name: string; team: string; status?: string; id?: string;
  basis?: {
    games: number; season: Averages; recent?: Averages & { games: number };
    prior: "G" | "F" | "C" | "NBA"; priorPct: number; min: number; base: Line;
    venue?: "home" | "away" | "neutral"; court: number; backToBackPct: number;
    matchup?: { pace: number; defense: Line; games: number };
  };
  model?: { base: Line; seasonPts?: number; factors: { label: string; delta: number }[] };
};
export type Forecast = {
  id: string;
  tip: string;
  home: string;
  away: string;
  generatedAt: string;
  checkedAt?: string;
  phase: "preview" | "pregame" | "lineup" | "locked";
  source: "model" | "public";
  players: ForecastPlayer[];
};

const time = (v: unknown): v is string => Number.isFinite(instant(v));
const club = (v: unknown) => typeof v === "string" && /^[A-Z]{2,4}$/.test(v);

const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const sample = (v: unknown) => amount(v) && v > 0 && Number.isInteger(v);
const validStats = (v: unknown) => isRow(v) && [v.pts, v.reb, v.ast].every(amount);
const validAverage = (v: unknown) => isRow(v) && validStats(v) && amount(v.min);
function validBasis(v: unknown) {
  return isRow(v) && sample(v.games) && validAverage(v.season) && validStats(v.base) &&
    (v.recent === undefined || (isRow(v.recent) && validAverage(v.recent) && sample(v.recent.games))) &&
    ["G", "F", "C", "NBA"].some(k => k === v.prior) && amount(v.priorPct) && v.priorPct <= 100 &&
    amount(v.min) && v.min <= 48 && amount(v.backToBackPct) && typeof v.court === "number" && Math.abs(v.court) <= 1 &&
    [undefined, "home", "away", "neutral"].some(k => k === v.venue) &&
    (v.matchup === undefined || (isRow(v.matchup) && amount(v.matchup.pace) &&
      validStats(v.matchup.defense) && sample(v.matchup.games)));
}
function validModel(v: unknown) {
  return isRow(v) && validStats(v.base) && (v.seasonPts === undefined || amount(v.seasonPts)) &&
    Array.isArray(v.factors) && v.factors.length <= 3 && v.factors.every(f =>
      isRow(f) && typeof f.label === "string" && typeof f.delta === "number" && Number.isFinite(f.delta));
}

function validGame(value: unknown): value is Forecast {
  if (!isRow(value) || !validNbaId(value.id) || !time(value.tip) || !time(value.generatedAt) ||
      Date.parse(value.generatedAt) > Date.now() || Date.parse(value.generatedAt) >= Date.parse(value.tip) ||
      (value.checkedAt != null && !(instant(value.checkedAt) <= Date.now())) ||
      !club(value.home) || !club(value.away) ||
      value.home === value.away || !["model", "public"].some(s => s === value.source) ||
      !["preview", "pregame", "lineup", "locked"].some(s => s === value.phase) ||
      !Array.isArray(value.players)) return false;
  return value.players.every(p => isRow(p) && typeof p.name === "string" && !!p.name.trim() &&
    (p.team === value.home || p.team === value.away) && (p.status == null || typeof p.status === "string") &&
    validStats(p) && (p.id === undefined || validNbaId(p.id)) &&
    (p.basis === undefined || (value.source === "public" && validBasis(p.basis))) &&
    (p.model === undefined || (value.source === "model" && validModel(p.model))));
}

// The one public snapshot is safe to reuse across routes. Its generation
// time comes from the model, never from a repeat read of the same file.
type Cache = { games: Forecast[]; fetched: number; stale: boolean };
let current: Cache | undefined;
let pending: Promise<Cache> | undefined;

function readSlate() {
  return pending ??= publicFeed("/api/slate").then(async response => {
    if (!response.ok) throw new Error("Slate unavailable");
    const body = await response.json();
    if (!isRow(body) || body.error || !time(body.updatedAt) || Date.parse(body.updatedAt) > Date.now() || !Array.isArray(body.games))
      throw new Error("Invalid slate");
    const games = body.games.filter(validGame);
    if (body.games.length && !games.length) throw new Error("Invalid projections");
    const stale = body.stale === true || response.headers.get("X-Slate-Stale") === "1"
      || games.length !== body.games.length;
    const snapshot = { games, fetched: Date.now(), stale };
    // Keep a degraded result visible here, but let retry or a new visit recheck it.
    current = stale ? undefined : snapshot;
    return snapshot;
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
