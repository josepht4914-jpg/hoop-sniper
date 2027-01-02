import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseResults, replaySeason, SeasonRatings } from "../src/services/analytics/seasonElo";
import { expectedScore, updateGame } from "../src/services/analytics/elo";
import { buildServer } from "../src/server";
import { DatabaseAvailability } from "../src/services/observability/databaseAvailability";

const now = Date.parse("2026-10-27T17:00:00Z");
const club = (n: number) => ({
  id: String(n),
  abbreviation: "A" + String.fromCharCode(65 + (n % 26)) + (n > 26 ? "X" : ""),
  displayName: "Team " + n,
});
function game(i = 1, tip = "2026-10-26T19:00:00Z") {
  return {
    id: String(i),
    date: tip,
    season: { year: 2027, type: 2 },
    status: { type: { name: "STATUS_FINAL", completed: true } },
    competitions: [
      {
        neutralSite: false,
        type: { abbreviation: "STD" },
        competitors: [
          { team: club(i), homeAway: "home", score: "111", winner: true },
          { team: club(i + 1), homeAway: "away", score: "101", winner: false },
        ],
      },
    ],
  };
}
const parse = (events: ReturnType<typeof game>[]) => parseResults({ events }, "202610", 2027, now);

test("uses the season court adjustment in the replay and forecast, skipping preseason and Cup final", () => {
  const ex = game();
  ex.season.type = 1;
  const championship = game();
  championship.competitions[0].type.abbreviation = "CC";
  const next = game(1, "2026-10-28T00:30:00Z");
  next.id = "40";
  next.status.type = { name: "STATUS_SCHEDULED", completed: false };
  const result = replaySeason(parse([next, ex, game(), championship]), 2027, now);
  const expected = updateGame(
    { gameId: "1", date: new Date(game().date), homeTeamId: "1", awayTeamId: "2", homeScore: 111, awayScore: 101 },
    1505,
    1505,
    undefined,
    { homeCourtOverride: 40 },
  );
  expect(result.rows.map((r) => r.gamesPlayed)).toEqual([1, 1]);
  expect(result.rows[0].rating).toBeCloseTo(expected.home.postRating, 9);
  expect(result.rows[0].rating + result.rows[1].rating).toBeCloseTo(3010, 9);
  expect(result.rows[0].trend5).toBeCloseTo(expected.home.delta, 9);
  expect(result.forecasts).toHaveLength(1);
  expect(result.forecasts[0].homeWin).toBeCloseTo(
    expectedScore(expected.home.postRating, expected.away.postRating, 40),
    9,
  );
  expect(result.forecasts[0].inputs).toEqual({
    homeRating: expected.home.postRating,
    awayRating: expected.away.postRating,
    homeCourt: 40,
    // The UTC tip on the 28th is the evening of the 27th Eastern.
    // Both sides played on the 26th, so the identical penalties cancel.
    homeRest: -25,
    awayRest: -25,
  });
});
test("All-Star exhibitions with non-club IDs and short games cannot break a full month of ratings", () => {
  const showcase = game(2);
  showcase.competitions[0].type.abbreviation = "ALLSTAR";
  showcase.competitions[0].competitors[0].team.id = "132374";
  showcase.competitions[0].competitors[1].score = "26";
  expect(parse([showcase, game()])).toEqual(parse([game()]));
  showcase.competitions[0].type.abbreviation = "STD";
  expect(() => parse([showcase])).toThrow();
});
test("venue and rest are each applied once, including Denver and neutral games", () => {
  const prev = game(1, "2026-10-25T17:00:00Z");
  prev.competitions[0].competitors[0].team.abbreviation = "DEN";
  const last = game(3, "2026-10-26T20:00:00Z");
  const next = game(1, "2026-10-27T23:00:00Z");
  next.id = "12";
  next.status.type = { name: "STATUS_SCHEDULED", completed: false };
  next.competitions[0].competitors[0].team.abbreviation = "DEN";
  next.competitions[0].competitors[1].team = club(3);
  for (const neutral of [false, true]) {
    next.competitions[0].neutralSite = neutral;
    const result = replaySeason(parse([prev, last, next]), 2027, now);
    const f = result.forecasts[0];
    const home = result.teams.get("1")!,
      away = result.teams.get("3")!;
    expect(home.history[0].expectedWinProb).toBeCloseTo(1 / (1 + 10 ** (-40 / 400)), 10);
    expect(f.inputs).toEqual({
      homeRating: home.rating,
      awayRating: away.rating,
      homeCourt: neutral ? 0 : 40,
      homeRest: 0,
      awayRest: -25,
    });
    const gap = home.rating - away.rating + (neutral ? 0 : 40) + 25;
    expect(f.homeWin).toBeCloseTo(1 / (1 + 10 ** (-gap / 400)), 10);
  }
});
test("neutral venues, chronological updates and rest are reflected, no duplicate score or impossible final", () => {
  const first = game();
  first.competitions[0].neutralSite = true;
  const second = game(3, "2026-10-27T16:00:00Z");
  second.competitions[0].competitors[1].team = club(1);
  const replay = replaySeason(parse([second, first]), 2027, now);
  const history = replay.teams.get("1")!.history;
  expect(history[0].expectedWinProb).toBe(0.5);
  expect(history[1].expectedWinProb).toBeCloseTo(expectedScore(history[0].postRating - 25, 1505, -40), 9);
  expect(() => replaySeason(parse([game(), game()]), 2027, now)).toThrow();
  expect(() => parse([game(1, "2026-10-29T15:00:00Z")])).toThrow();
  const tie = game();
  tie.competitions[0].competitors[0].score = "101";
  expect(() => parse([tie])).toThrow();
});
test("a live game affects tomorrow's rest without leaking the score or counting postponed games", () => {
  const first = game(1, "2026-10-25T19:00:00Z");
  const live = game(1, "2026-10-27T16:00:00Z");
  live.id = "51";
  live.competitions[0].competitors[1].team = club(3);
  live.competitions[0].competitors[0].score = "31";
  live.competitions[0].competitors[1].score = "5";
  const next = game(1, "2026-10-28T20:00:00Z");
  next.id = "52";
  next.status.type = { name: "STATUS_SCHEDULED", completed: false };
  const base = replaySeason(parse([first, next]), 2027, now);
  for (const name of ["STATUS_IN_PROGRESS", "STATUS_HALFTIME", "STATUS_END_PERIOD", "STATUS_POSTPONED"]) {
    live.status.type = { name, completed: false };
    const replay = replaySeason(parse([next, first, live]), 2027, now);
    const team = replay.teams.get("1")!;
    expect(team).toEqual(base.teams.get("1"));
    expect(replay.forecasts.map((f) => f.id)).toEqual(["52"]);
    const rest = name === "STATUS_POSTPONED" ? 5 : -25;
    expect(replay.forecasts[0].inputs).toMatchObject({ homeRest: rest, awayRest: 5 });
    expect(replay.forecasts[0].homeWin).toBeCloseTo(
      expectedScore(team.rating + rest, replay.teams.get("2")!.rating + 5, 40),
      10,
    );
  }
});
test("the final month stays fresh through the offseason without reloading the entire season", async () => {
  let clock = Date.parse("2027-07-05T17:00:00Z");
  const requested: string[] = [];
  const load = async (input: Parameters<typeof fetch>[0]) => {
    const key = new URL(String(input)).searchParams.get("dates")!;
    requested.push(key);
    const events = Array.from({ length: 15 }, (_, j) => ({
      ...game(j * 2 + 1, `${key.slice(0, 4)}-${key.slice(4)}-15T19:00:00Z`),
      id: key + j,
    }));
    return Response.json({ events });
  };
  const ratings = new SeasonRatings({ load, now: () => clock });
  await ratings.tick();
  expect(ratings.read()?.stale).toBe(false);
  requested.length = 0;
  clock += 49 * 3_600_000;
  await ratings.tick();
  expect(requested).toEqual(["202706"]);
  expect(ratings.read()).toMatchObject({ stale: false, checked: new Date(clock).toISOString() });
});
test("completed results remain available through an outage, no Prisma or HTTP per reader, partial replay is never published", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ratings-"));
  const file = join(dir, "elo.json");
  let clock = now;
  let events = Array.from({ length: 15 }, (_, j) => game(j * 2 + 1));
  const load = jest.fn(async () => Response.json({ events }));
  const opts = { load, file, now: () => clock };
  const ratings = new SeasonRatings(opts);
  const db = { allowRead: jest.fn(async () => false) } as unknown as DatabaseAvailability;
  const app = buildServer(db, undefined, ratings);
  try {
    await Promise.all([ratings.tick(), ratings.tick()]);
    const calls = await Promise.all(
      Array.from({ length: 30 }, () => app.inject({ method: "GET", url: "/api/ratings" })),
    );
    expect(calls.every((r) => r.statusCode === 200 && r.json().rows.length === 30)).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect((await app.inject({ method: "GET", url: "/api/ratings?team=1" })).json().team.history).toHaveLength(1);
    expect((await app.inject({ method: "GET", url: "/api/ratings?team=31" })).statusCode).toBe(400);
    expect(db.allowRead).not.toHaveBeenCalled();
    const restored = new SeasonRatings(opts);
    await restored.restore();
    expect(restored.read()).toEqual(ratings.read());
    // A new result fills the count but cannot replace an unrelated final.
    events = [...events.slice(1), { ...game(1, "2026-10-27T16:00:00Z"), id: "61" }];
    clock += 21 * 60000;
    await ratings.tick();
    expect(ratings.read()?.stale).toBe(true);
    expect(ratings.read("1")).toHaveProperty("team.history.0.gameId", "1");
    events = events.slice(0, -1);
    clock += 21 * 60000;
    await ratings.tick();
    expect(ratings.read()?.stale).toBe(true);
    expect(ratings.read("1")).toHaveProperty("team.wins", 1);
    clock += 49 * 3600000;
    expect(ratings.read()).toBeUndefined();
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
