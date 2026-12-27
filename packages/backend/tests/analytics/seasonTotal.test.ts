import { replaySeason, type SeasonRatings } from "../../src/services/analytics/seasonElo";
import { seasonTotal } from "../../src/services/analytics/seasonTotal";

const now = Date.parse("2026-12-20T20:00Z"),
  day = 86400000;
const game = { home: "AAA", away: "BBB", tip: new Date(now + day).toISOString() };
function snapshot(rounds = 10, stale = false) {
  // 30 clubs, 15 games per round. AAA games total 250, CCC games
  // total 190, and the rest 220. League mean is exactly 220.
  const teams = Array.from({ length: 30 }, (_, i) => ({
    id: String(i + 1),
    displayName: "Team " + i,
    abbreviation: ["AAA", "BBB", "CCC"][i] ?? "T" + i,
  }));
  const games = Array.from({ length: rounds * 15 }, (_, i) => {
    const matchup = i % 15,
      swap = Math.floor(i / 15) % 2;
    return {
      id: String(i + 1),
      neutral: false,
      tip: new Date(now - (rounds - Math.floor(i / 15)) * day).toISOString(),
      home: teams[matchup + 15 * swap],
      away: teams[matchup + 15 * (1 - swap)],
      final: {
        home: matchup === 0 ? 135 : matchup === 2 ? 105 : 115,
        away: matchup === 0 ? 115 : matchup === 2 ? 85 : 105,
      },
    };
  });
  const board = replaySeason(games, 2027, now);
  const base = { season: board.season, checked: new Date(now).toISOString(), stale };
  const ratings: Pick<SeasonRatings, "read"> = {
    read(key?: string) {
      if (key === undefined) return { ...base, rows: board.rows, forecasts: board.forecasts };
      const team = board.teams.get(key);
      return team ? { ...base, team } : undefined;
    },
  };
  return { ratings, board };
}

test("uses the same team weight at both venues, counts each final once and shrinks toward the league", () => {
  const { ratings } = snapshot();
  expect(seasonTotal(ratings, game, now)).toBe(225);
  expect(seasonTotal(ratings, { ...game, home: "BBB", away: "AAA" }, now)).toBe(225);
  expect(seasonTotal(ratings, { ...game, away: "CCC" }, now)).toBe(220);
  expect(seasonTotal(snapshot(20).ratings, game, now)).toBe(227.5);
});

test("sits out thin, stale, missing, started and future-dated inputs", () => {
  expect(seasonTotal(snapshot(9).ratings, game, now)).toBeUndefined();
  expect(seasonTotal(snapshot(10, true).ratings, game, now)).toBeUndefined();
  const { ratings } = snapshot();
  expect(seasonTotal(ratings, game, now - 1)).toBeUndefined();
  expect(seasonTotal(ratings, game, now + day)).toBeUndefined();
  expect(seasonTotal(ratings, { ...game, away: "XXX" }, now)).toBeUndefined();
  expect(seasonTotal(ratings, { ...game, away: "AAA" }, now)).toBeUndefined();
  expect(seasonTotal({ read: () => undefined }, game, now)).toBeUndefined();
});

test("no use of future scores, live games, or ambiguous duplicate records", () => {
  const { ratings, board } = snapshot();
  const h = board.teams.get("1")!.history;
  const late = { ...h[0], gameId: "777", selfScore: 170, gameDate: new Date(now + 1).toISOString() };
  h.push(late);
  expect(seasonTotal(ratings, game, now)).toBe(225);
  h.push({ ...h[0] });
  expect(seasonTotal(ratings, game, now)).toBeUndefined();
});
