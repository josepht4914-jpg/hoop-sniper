// Reproduce the public season model on saved ESPN monthly scoreboards.
// See docs/season-elo-audit.md for the files and fixed evaluation windows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { seasonHomeMargin } from "../src/services/analytics/seasonMargin";
import { parseResults, replaySeason } from "../src/services/analytics/seasonElo";

const dir = process.argv[2];
if (!dir) throw Error("Supply a directory containing YYYYMM.json scoreboards");
const cutoff = Date.parse("2026-12-24T05:00:00Z"); // midnight Eastern after Dec 23
const et = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" });
const day = (tip: string) => Date.parse(et.format(new Date(tip))) / 86_400_000;

function season(end: number) {
  const games = [];
  for (let m = 9; m <= 15; m++) {
    const date = new Date(Date.UTC(end - 1, m, 1));
    if (+date >= cutoff) break;
    const key = date.toISOString().slice(0, 7).replace("-", "");
    const { events } = JSON.parse(readFileSync(join(dir, key + ".json"), "utf8"));
    const regular = events.filter((e: { season: { type: number }; date: string }) =>
      e.season.type === 2 && Date.parse(e.date) < cutoff);
    games.push(...parseResults({ events: regular }, key, end, cutoff).filter(g => g.final));
  }
  const board = replaySeason(games, end, cutoff);
  assert.equal(games.length, end === 2027 ? 452 : 1230, "Check scoreboard coverage");
  assert.equal(board.rows.length, 30);
  if (end !== 2027) assert(board.rows.every(t => t.gamesPlayed === 82));
  const homeRows = new Map([...board.teams.values()].flatMap(t =>
    t.history.filter(g => g.isHome).map(g => [g.gameId, g] as const)));
  assert.equal(homeRows.size, games.length);
  return games.sort((a, b) => a.tip.localeCompare(b.tip)).map(g => ({
    home: g.home.id, away: g.away.id, team: g.home.abbreviation, neutral: g.neutral,
    date: day(g.tip), margin: g.final!.home - g.final!.away, production: homeRows.get(g.id)!,
  }));
}

type Game = ReturnType<typeof season>[number];
type Spec = { home?: number; k?: number; legacy?: boolean; recent?: boolean; noRest?: boolean; fixed?: number };
const sum = (xs: number[]) => xs.reduce((s, v) => s + v, 0);
const avg = (xs: number[]) => sum(xs) / xs.length;
const round = (v: number) => Number(v.toFixed(6));

// Independent implementation. For the default configuration compare every
// pregame probability AND postgame rating with the real production replay.
function replay(games: Game[], model: Spec) {
  const clubs = Array.from({ length: 31 }, () => ({ rating: 1505, last: 0, changes: [] as number[] }));
  return games.map(g => {
    const h = clubs[+g.home], a = clubs[+g.away];
    assert(g.date > h.last && g.date > a.last, "Conflicting club dates");
    const rest = (last: number) => model.noRest || !last ? 0 : [-25, 0, 5][g.date - last - 1] ?? 10;
    const venue = model.legacy ? (g.team === "DEN" ? 140 : g.team === "UTAH" ? 135 : 100) : model.home ?? 40;
    const gap = h.rating - a.rating + (g.neutral ? 0 : venue) + rest(h.last) - rest(a.last);
    const curve = (x: number) => 1 / (1 + 10 ** (-x / 400));
    const recent = model.recent ? 0.2 * (sum(h.changes.slice(-5)) - sum(a.changes.slice(-5))) : 0;
    const p = model.fixed == null ? curve(gap + recent) : g.neutral ? 0.5 : model.fixed;
    const eligible = !!h.last && !!a.last;
    const result = Number(g.margin > 0);
    const brier = (result - p) ** 2;
    const loss = -Math.log(result ? p : 1 - p);
    const correct = p === 0.5 ? null : Number((p > 0.5) === !!result);

    // Publish the estimate above before letting the margin affect either team.
    const weight = (Math.abs(g.margin) + 3) ** 0.8 / Math.max(1, 7.5 + 0.006 * Math.sign(g.margin) * gap);
    const change = Math.max(-50, Math.min(50, (model.k ?? 20) * weight * (result - curve(gap))));
    h.changes.push(change);
    a.changes.push(-change);
    h.rating += change;
    a.rating -= change;
    h.last = a.last = g.date;
    if (!Object.keys(model).length) {
      assert(Math.abs(g.production.expectedWinProb - p) < 1e-10, "Probability mismatch");
      assert(Math.abs(g.production.postRating - h.rating) < 1e-8, "Rating mismatch");
    }
    return { p, gap, eligible, result, brier, loss, correct, neutral: g.neutral, margin: g.margin };
  });
}

function metrics(rows: ReturnType<typeof replay>) {
  const venues = rows.filter(r => !r.neutral);
  const calls = rows.flatMap(r => r.correct == null ? [] : [r.correct]);
  return {
    n: rows.length, venues: venues.length,
    homeWin: round(avg(venues.map(r => r.result))), homeMean: round(avg(venues.map(r => r.p))),
    homeMargin: round(avg(venues.map(r => r.margin))),
    brier: round(avg(rows.map(r => r.brier))), logLoss: round(avg(rows.map(r => r.loss))),
    wins: sum(calls), calls: calls.length, accuracy: calls.length ? round(avg(calls)) : null,
  };
}

const development = [2022, 2023, 2024, 2025].map(season);
const homeRate = avg(development.flat().filter(g => !g.neutral).map(g => Number(g.margin > 0)));
// Sweep only development data. No parameter selection on the two later periods.
const sweep = Array.from({ length: 19 }, (_, j) => {
  const home = j + 30;
  const rows = development.flatMap(s => replay(s, { home }));
  return { home, brier: avg(rows.map(r => r.brier)), logLoss: avg(rows.map(r => r.loss)) };
});
console.log("Development minimum Brier", [...sweep].sort((a, b) => a.brier - b.brier)[0]);
console.log("Development minimum log loss", [...sweep].sort((a, b) => a.logLoss - b.logLoss)[0]);
// A common slope through the origin preserves team-swap symmetry. Fit
// once, before loading later seasons. The gap already includes rest and venue.
const training = development.flatMap(s => replay(s, {}));
const beta = sum(training.map(r => r.gap * r.margin)) / sum(training.map(r => r.gap ** 2));
const homeMargin = avg(training.filter(r => !r.neutral).map(r => r.margin));
console.log("Development points per Elo", beta, "average home margin", homeMargin);
function marginMetrics(rows: ReturnType<typeof replay>) {
  const errors = (values: number[]) => ({
    mae: round(avg(values.map(Math.abs))),
    rmse: round(Math.sqrt(avg(values.map(v => v ** 2)))),
  });
  return {
    n: rows.length,
    experimental: errors(rows.map(r => {
      const margin = seasonHomeMargin(r.p);
      assert(margin != null && Math.abs(margin - beta * r.gap) < 1e-8, "Margin mismatch");
      return margin - r.margin;
    })),
    even: errors(rows.map(r => -r.margin)),
    venueOnly: errors(rows.map(r => (r.neutral ? 0 : homeMargin) - r.margin)),
  };
}

const comparisons: Record<string, Spec> = {
  coin: { fixed: 0.5 }, venueOnly: { fixed: homeRate }, noHome: { home: 0 },
  home20: { home: 20 }, public40: {}, home60: { home: 60 }, legacy: { legacy: true },
  slower: { k: 12 }, faster: { k: 28 }, lastFive: { recent: true }, noRest: { noRest: true },
};
for (const [name, seasons] of [
  ["2021–25 development", development],
  ["2025–26 evaluation", [season(2026)]],
  ["2026–27 through Dec 23", [season(2027)]],
] as const) {
  console.log(name);
  const table = Object.entries(comparisons).map(([model, spec]) => {
    const rows = seasons.flatMap(s => replay(s, spec));
    return { model, ...metrics(rows) };
  });
  const ratings = seasons.flatMap(s => replay(s, {}));
  const eligible = ratings.filter(r => r.eligible);
  console.log("Margin evaluation", marginMetrics(ratings));
  console.log("Margin evaluation after both teams have played", marginMetrics(eligible));
  console.table([...table, { model: "public40BothPlayed", ...metrics(eligible) }]);
}
