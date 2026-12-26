// Independent replay of the public model's pre-matchup player baseline.
// See docs/player-recency-audit.md for inputs, eligibility and limitations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readStatsTable, toFloat } from "../src/services/ingest/nbaStatsFeed";

const dir = process.argv[2];
if (!dir) throw Error("Supply a directory containing the three NBA LeagueGameLog JSON files");
const periods = { "2024-25": 1230, "2025-26": 1230, "2026-27": 457 };
const stats = ["PTS", "REB", "AST"] as const;
const methods = ["season", "recent", "uniform72", "weighted72"] as const;
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

function readSeason(season: string, expectedGames: number) {
  const table = readStatsTable(JSON.parse(readFileSync(join(dir, season + ".json"), "utf8")), "LeagueGameLog");
  assert(table, "Malformed league game log");
  const columns = new Map(table.headers.map((name, i) => [name, i]));
  const games = new Map<string, Set<string>>();
  const teams = new Map<string, Set<string>>();
  const rows = table.rowSet.flatMap(row => {
    const cell = (name: string) => row[columns.get(name) ?? -1];
    const number = (name: string) => {
      const n = toFloat(cell(name));
      assert(n != null && n >= 0, "Invalid " + name);
      return n;
    };
    const date = String(cell("GAME_DATE")), game = String(cell("GAME_ID"));
    if (date > "2026-12-25" || !game.startsWith("002")) return [];
    assert(/^\d{4}-\d{2}-\d{2}$/.test(date) && game.startsWith("002" + season.slice(2, 4)));
    const player = String(number("PLAYER_ID")), team = String(number("TEAM_ID"));
    const sides = games.get(game) ?? new Set<string>();
    games.set(game, sides.add(team));
    const schedule = teams.get(team) ?? new Set<string>();
    teams.set(team, schedule.add(game));
    const minutes = number("MIN");
    return [{ game, date, player, team, minutes, values: stats.map(number) }];
  });
  assert.equal(games.size, expectedGames, "Unexpected game coverage");
  assert.equal(teams.size, 30);
  assert([...games.values()].every(sides => sides.size === 2));
  if (expectedGames === 1230) assert([...teams.values()].every(schedule => schedule.size === 82));
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

type Row = ReturnType<typeof readSeason>[number];

function replay(season: string, expectedGames: number) {
  const days = new Map<string, Row[]>();
  for (const row of readSeason(season, expectedGames)) {
    if (!days.has(row.date)) days.set(row.date, []);
    days.get(row.date)!.push(row);
  }
  const histories = new Map<string, Map<string, Row>>();
  const latest = new Map<string, string[]>();
  let leagueMinutes = 0;
  const league = stats.map(() => 0);
  const errors = methods.map(() => stats.map(() => [] as number[]));
  for (const rows of days.values()) {
    // No result, minutes or stat from today goes into any of today's inputs.
    for (const row of rows) {
      const played = histories.get(row.player);
      if (!played || played.size < 3 || row.minutes <= 0) continue;
      const all = [...played.values()];
      const recent = (latest.get(row.team) ?? []).flatMap(g => played.get(g) ?? []);
      const n = all.length, m = recent.length;
      if (!m) continue;
      const totalMinutes = sum(all.map(r => r.minutes));
      const lastMinutes = sum(recent.map(r => r.minutes));
      if (totalMinutes / n < 8 && lastMinutes / m < 8) continue;
      const older = n - m;
      const discount = (cap: number) => Math.min(1, cap / Math.max(1, older));
      for (const [j, actual] of row.values.entries()) {
        const total = sum(all.map(r => r.values[j]));
        const last = sum(recent.map(r => r.values[j]));
        const prior = (league[j] - total) / (leagueMinutes - totalMinutes);
        const estimate = (minuteWeight: number, rateWeight: number) => {
          const minutes = Math.min(42, ((totalMinutes - lastMinutes) * minuteWeight + lastMinutes) /
            (older * minuteWeight + m));
          const exposure = (totalMinutes - lastMinutes) * rateWeight + lastMinutes;
          return minutes * ((total - last) * rateWeight + last + 72 * prior) / (exposure + 72);
        };
        const forecasts = [total / n, last / m, estimate(1, 1), estimate(discount(6), discount(12))];
        forecasts.forEach((value, i) => errors[i][j].push(value - actual));
      }
    }
    const fixtures = new Map<string, string>();
    for (const r of rows) {
      assert(!fixtures.has(r.team) || fixtures.get(r.team) === r.game, "Conflicting team dates");
      fixtures.set(r.team, r.game);
      if (r.minutes <= 0) continue;
      const played = histories.get(r.player) ?? new Map<string, Row>();
      assert(!played.has(r.game), "Duplicate player appearance");
      histories.set(r.player, played.set(r.game, r));
      leagueMinutes += r.minutes;
      r.values.forEach((value, j) => league[j] += value);
    }
    for (const [team, game] of fixtures) {
      latest.set(team, [game, ...(latest.get(team) ?? [])].slice(0, 3));
    }
  }
  const n = errors[0][0].length;
  console.log(season, expectedGames, "games,", n, "eligible appearances. PTS / REB / AST");
  errors.forEach((groups, i) => {
    assert(groups.every(a => a.length === n && n > 0 && a.every(Number.isFinite)));
    const mae = groups.map(a => (sum(a.map(Math.abs)) / n).toFixed(4));
    const rmse = groups.map(a => Math.sqrt(sum(a.map(x => x * x)) / n).toFixed(4));
    console.log(methods[i], "MAE", mae.join(" / "), "RMSE", rmse.join(" / "));
  });
}

for (const [season, games] of Object.entries(periods)) replay(season, games);
