import { getGameAvailability, projectPublicGame } from "../src/services/slates/publicModel";

const game = {
  id: "100", tip: "2026-12-25T19:30:00Z",
  home: "BOS", homeId: "2", away: "MIA", awayId: "14",
};
const now = new Date("2026-12-25T15:00:00Z");
const sides = [ { id: "2", abbreviation: "BOS" }, { id: "14", abbreviation: "MIA" } ];
const past = "2026-12-23T19:30:00Z";
const recent = { id: "90", gameDate: past };
function athlete(id: string, teamId: string) {
  return {
    athlete: { id, displayName: "Player " + id, teamId, status: { type: "active" } },
    categories: [
      { name: "general", values: teamId === "2" ? [148, 21, 640] : [20, 10, 200] },
      { name: "offensive", values: teamId === "2" ? [108, 440] : [40, 100] },
    ],
  };
}
function flag(id: string, status: string, detail = "") {
  return { athlete: { id, displayName: "Player " + id }, status, details: { fantasyStatus: { displayDescription: detail } } };
}
function fixture() {
  const preview = {
    header: {
      id: game.id, season: { year: 2027, type: 2 },
      competitions: [{
        id: game.id, date: game.tip, status: { type: { name: "STATUS_SCHEDULED" } },
        competitors: sides.map((team, i) => ({ team, homeAway: i ? "away" : "home" })),
      }],
    },
    injuries: sides.map(team => ({ team, injuries: [] as ReturnType<typeof flag>[] })),
    lastFiveGames: sides.map(team => ({ team, events: [recent] })),
  };
  const league = {
    pagination: { count: 2, pages: 1 }, requestedSeason: { year: 2027, type: { type: 2 } },
    categories: [
      { name: "general", names: ["rebounds", "gamesPlayed", "minutes"] },
      { name: "offensive", names: ["assists", "points"] },
    ],
    athletes: [athlete("1", "2"), athlete("2", "14")],
  };
  const box = {
    header: {
      id: recent.id, season: { year: 2027, type: 2 },
      competitions: [{ id: recent.id, date: past, status: { type: { name: "STATUS_FINAL", completed: true } } }],
    },
    boxscore: { players: sides.map((team, i) => ({
      team, statistics: [{
        labels: ["REB", "PTS", "AST", "MIN"],
        athletes: [{
          athlete: { id: i ? "2" : "1" }, didNotPlay: false,
          stats: i ? ["2", "10", "4", "20"] : ["8", "40", "8", "40"],
        }],
      }],
    })) },
  };
  const request = jest.fn(async (url: string) => {
    if (url.includes("byathlete")) return Response.json(league);
    if (url.endsWith("=" + game.id)) return Response.json(preview);
    if (url.endsWith("=" + recent.id)) return Response.json(box);
    return new Response(null, { status: 404 });
  });
  return { preview, league, box, request, opts: { now, fetchImpl: request as unknown as typeof fetch } };
}

test("shares three bulk feeds even across concurrent checks and excludes recent games from the prior", async () => {
  const { request, opts, preview } = fixture();
  preview.lastFiveGames[0].events.push(recent);
  const [a, b, flags] = await Promise.all([
    projectPublicGame(game, opts), projectPublicGame(game, opts), getGameAvailability(game, opts),
  ]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(a).toEqual(b);
  expect(flags).toEqual([]);
  // Previous 20 games averaged 30 minutes and 20 points. Use six
  // appearances for minutes, twelve for production, and a league rate
  // of 100/200 from the other player only, over 72 prior minutes.
  const min = (6 * 30 + 40) / 7;
  const pts = min * (12 * 20 + 40 + 72 * 0.5) / (12 * 30 + 40 + 72);
  expect(a[0]).toMatchObject({ name: "Player 1", team: "BOS", min: 31.4, pts: Number(pts.toFixed(1)), reb: 6.6, ast: 5.5 });
  expect(a[1]).toMatchObject({ name: "Player 2", team: "MIA", min: 20 });
});

test("does not load at tip or after, and rejects a rescheduled, started or mismatched game", async () => {
  const { request, opts, preview } = fixture();
  expect(await projectPublicGame(game, { ...opts, now: new Date(game.tip) })).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  await expect(getGameAvailability({ ...game, homeId: "3" }, opts)).rejects.toThrow();
  await expect(getGameAvailability({ ...game, tip: "2026-12-25T21:00:00Z" }, opts)).rejects.toThrow();
  const started = fixture();
  started.preview.header.competitions[0].status.type.name = "STATUS_IN_PROGRESS";
  await expect(projectPublicGame(game, started.opts)).rejects.toThrow();
  expect(preview.header.id).toBe(game.id);
});

test("never assumes a missing injury section is a healthy team, and retries a failed preview", async () => {
  const { request, opts, preview } = fixture();
  const empty = preview.injuries.pop()!;
  await expect(getGameAvailability(game, opts)).rejects.toThrow();
  preview.injuries.push(empty);
  expect(await getGameAvailability(game, opts)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(2);
});

test("filters unavailable players and preserves conditional statuses", async () => {
  const { opts, preview, league } = fixture();
  league.athletes.push(athlete("3", "2"), athlete("4", "2"), athlete("5", "2"));
  league.pagination.count = 5;
  preview.injuries[0].injuries.push(flag("3", "Out"), flag("4", "Day-To-Day", "Doubtful"), flag("5", "Inactive"));
  preview.injuries[1].injuries.push(flag("2", "Day-To-Day", "GTD"));
  expect((await getGameAvailability(game, opts)).map(f => f.status)).toEqual(["Out", "Doubtful", "Inactive", "Day-To-Day"]);
  const projections = await projectPublicGame(game, opts);
  expect(projections.map(p => p.id)).toEqual(["1", "2"]);
  expect(projections[1].status).toBe("Day-To-Day");
});

test("excludes in-progress, DNP, missing-stat, future and wrong-season lines from recent form", async () => {
  const seasonOnly = fixture();
  seasonOnly.preview.lastFiveGames = [];
  const baseline = await projectPublicGame(game, seasonOnly.opts);
  const started = fixture();
  started.box.header.competitions[0].status.type.completed = false;
  const dnp = fixture();
  dnp.box.boxscore.players[0].statistics[0].athletes[0].didNotPlay = true;
  const broken = fixture();
  broken.box.boxscore.players[0].statistics[0].athletes[0].stats[2] = "";
  const future = fixture();
  future.preview.lastFiveGames.forEach(t => t.events[0] = { id: "90", gameDate: game.tip });
  const previous = fixture();
  previous.box.header.season.year = 2026;
  for (const f of [started, dnp, broken, future, previous]) {
    expect(await projectPublicGame(game, f.opts)).toEqual(baseline);
  }
  expect(future.request).toHaveBeenCalledTimes(2);
});

test("does not publish a one-sided, partial or wrong-season table", async () => {
  const out = fixture();
  out.preview.injuries[0].injuries.push(flag("1", "Out"));
  expect(await projectPublicGame(game, out.opts)).toEqual([]);
  const wrong = fixture();
  wrong.league.requestedSeason.year = 2026;
  expect(await projectPublicGame(game, wrong.opts)).toEqual([]);
  const partial = fixture();
  partial.league.pagination.pages = 2;
  await expect(projectPublicGame(game, partial.opts)).rejects.toThrow();
});

test("caps a crowded rotation at regulation minutes without inflating short rotations", async () => {
  const { preview, opts, league } = fixture();
  preview.lastFiveGames = [];
  for (let i = 0; i < 10; i++) league.athletes.push(athlete(String(i + 10), "2"));
  league.pagination.count = league.athletes.length;
  const players = await projectPublicGame(game, opts);
  const minutes = players.filter(p => p.team === "BOS").reduce((n, p) => n + p.min, 0);
  expect(minutes).toBeLessThanOrEqual(240);
  expect(minutes).toBeGreaterThan(238);
  expect(players.find(p => p.team === "MIA")?.min).toBe(20);
});
