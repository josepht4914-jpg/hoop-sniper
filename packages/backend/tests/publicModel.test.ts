import { teamContext, parseTeamTotals } from "../src/services/slates/teamContext";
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

test("shares four feeds even across concurrent checks and excludes recent games from the prior", async () => {
  const { request, opts, preview } = fixture();
  preview.lastFiveGames[0].events.push(recent);
  const [a, b, flags] = await Promise.all([
    projectPublicGame(game, opts), projectPublicGame(game, opts), getGameAvailability(game, opts),
  ]);
  expect(request).toHaveBeenCalledTimes(4);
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
  expect(future.request).toHaveBeenCalledTimes(3);
});

test("only complete recent boxes can establish that a regular player missed two games", async () => {
  const f = fixture();
  f.preview.lastFiveGames[0].events.push({ id: "89", gameDate: "2026-12-22T19:30:00Z" });
  f.league.athletes.push(athlete("3", "2"));
  f.league.pagination.count++;
  const request = () => async (url: string) => {
    if (!url.endsWith("=89")) return f.request(url);
    const box = structuredClone(f.box);
    box.header.id = box.header.competitions[0].id = "89";
    box.header.competitions[0].date = "2026-12-22T19:30:00Z";
    return Response.json(box);
  };
  const project = () => projectPublicGame(game, { now, fetchImpl: request() as unknown as typeof fetch });
  expect((await project()).map(p => p.id)).toContain("3");
  const rows = f.box.boxscore.players[0].statistics[0].athletes;
  for (const id of ["10", "11", "12", "13"]) rows.push({ ...rows[0], athlete: { id } });
  expect((await project()).map(p => p.id)).toContain("3"); // 200 minutes, still partial
  rows.push({ ...rows[0], athlete: { id: "14" } });
  expect((await project()).map(p => p.id)).not.toContain("3");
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


function leagueTeams(allow = 100, speed = 100) {
  // Deliberately list "opponent" first and duplicate the category names.
  const club = (id: string, pace: number, pts: number) => ({
    team: { id },
    categories: ["900", "0"].flatMap(splitId => [
      { name: "offensive", splitId, values: [pace * 20, 0, 0, 0,
        splitId === "0" ? 180 : pts * 20, splitId === "0" ? 50 : pace * 4] },
      { name: "general", splitId, values: [20, splitId === "0" ? 56 : pace * 8] },
    ]),
  });
  return {
    requestedSeason: { year: 2027, type: { type: 2 } }, pagination: { count: 3, pages: 1 },
    categories: [
      { name: "offensive", names: ["fieldGoalsAttempted", "freeThrowsAttempted", "offensiveRebounds",
        "turnovers", "points", "assists"] }, { name: "offensive" },
      { name: "general", names: ["gamesPlayed", "rebounds"] }, { name: "general" },
    ],
    teams: [club("2", 100, 100), club("14", speed, allow), club("31", 100, 100)],
  };
}

function withTeams(f: ReturnType<typeof fixture>, teams: ReturnType<typeof leagueTeams>) {
  const fetchImpl = async (url: string) => url.includes("byteam") ? Response.json(teams) : f.request(url);
  return { now, fetchImpl: fetchImpl as unknown as typeof fetch };
}

test("per-possession defense shrinks to the league excluding the opponent and does not count pace twice", () => {
  const slow = teamContext(parseTeamTotals(leagueTeams(90, 90)), "2", "14")!;
  expect(slow.defense).toEqual({ pts: 1, reb: 1, ast: 1 });
  expect(slow.pace).toBeCloseTo(.96875);
  const good = teamContext(parseTeamTotals(leagueTeams(90)), "2", "14")!;
  expect(good.defense.pts).toBeCloseTo(.95); // 20 observed games + 20 prior
  expect(good.pace).toBe(1);
  const extreme = teamContext(parseTeamTotals(leagueTeams(150)), "2", "14")!;
  expect(extreme.defense.pts).toBe(1.10);
  const partial = leagueTeams();
  partial.teams.pop();
  expect(() => parseTeamTotals(partial)).toThrow();
});

test("changes the appropriate forecast for opponent defense, and ignores stale team splits", async () => {
  const f = fixture();
  const [base] = await projectPublicGame(game, f.opts);
  const [tough] = await projectPublicGame(game, withTeams(f, leagueTeams(90)));
  expect(tough.pts).toBeLessThan(base.pts);
  expect(tough.reb).toBe(base.reb);
  expect(tough.ast).toBe(base.ast);
  expect(tough.basis).toMatchObject({
    games: 21, priorPct: 15.3, recent: { games: 1, pts: 40, min: 40 }, season: { pts: 21, min: 30.5 },
    matchup: { games: 20, pace: 1, defense: { pts: .95 } },
  });
  const stale = leagueTeams(90);
  stale.requestedSeason.year = 2026;
  expect((await projectPublicGame(game, withTeams(f, stale)))[0]).toEqual(base);
});

test("uses verified finals to bridge lag in the published season only with matching league checksums", async () => {
  const f = fixture();
  Object.assign(f.box.header.competitions[0], {
    competitors: sides.map(team => ({ team, record: [{ type: "total", summary: "10-11" }] })),
  });
  const teams = leagueTeams();
  teams.teams[0].categories[2].values[5] = 48; // total published 148 AST
  const [fresh] = await projectPublicGame(game, withTeams(f, teams));
  expect(fresh.basis).toMatchObject({ games: 22, season: { pts: 21.8, min: 30.9 }, recent: { games: 1, pts: 40 } });
  teams.teams[0].categories[2].values[4] += 1;
  const [unsure] = await projectPublicGame(game, withTeams(f, teams));
  expect(unsure.basis.games).toBe(21);
  expect(unsure.basis.recent).toBeUndefined();
  teams.teams[0].categories[2].values[4] -= 1;
  Object.assign(f.box.header.competitions[0], {
    competitors: sides.map(team => ({ team, record: [{ type: "total", summary: "10-10" }] })),
  });
  const [caughtUp] = await projectPublicGame(game, withTeams(f, teams));
  expect(caughtUp.basis).toMatchObject({ games: 21, recent: { games: 1, pts: 40 } });
});

test("applies venue and calendar back-to-backs only to verified participants", async () => {
  const f = fixture();
  Object.assign(f.preview.header.competitions[0], { neutralSite: false });
  f.box.header.competitions[0].date = "2026-12-25T01:30:00Z"; // previous day in New York
  const [home, away] = await projectPublicGame(game, f.opts);
  expect(home.basis).toMatchObject({ venue: "home", court: .5, backToBackPct: 3 });
  expect(away.basis).toMatchObject({ venue: "away", court: -.5, backToBackPct: 5.5 });
  const neutral = fixture();
  Object.assign(neutral.preview.header.competitions[0], { neutralSite: true });
  const [a] = await projectPublicGame(game, neutral.opts);
  expect(a.basis).toMatchObject({ venue: "neutral", court: 0, backToBackPct: 0 });
  const exhibition = fixture();
  exhibition.league.requestedSeason.type.type = exhibition.preview.header.season.type = 1;
  expect(await projectPublicGame(game, exhibition.opts)).toEqual([]);
});

test("keeps a new rotation player with a confirmed appearance and gives the prior more weight", async () => {
  const f = fixture();
  f.league.athletes[0].categories[0].values = [8, 1, 40];
  f.league.athletes[0].categories[1].values = [8, 40];
  const [rookie, established] = await projectPublicGame(game, f.opts);
  expect(rookie.basis.priorPct).toBe(64.3);
  expect(rookie.basis.priorPct).toBeGreaterThan(established.basis.priorPct);
  expect(rookie.pts).toBeCloseTo(27.1);
  const noMinutes = fixture();
  noMinutes.league.athletes[0].categories[0].values = [8, 1, 40];
  noMinutes.preview.lastFiveGames = [];
  expect(await projectPublicGame(game, noMinutes.opts)).toEqual([]);
});

test("a cached pregame preview cannot mask an out designation at the lineup check", async () => {
  const { opts, preview, request } = fixture();
  const lineup = Date.parse(game.tip) - 30 * 60000;
  expect(await getGameAvailability(game, { ...opts, now: new Date(lineup - 20000) })).toEqual([]);
  preview.injuries[0].injuries.push(flag("3", "Out"));
  const updated = { ...opts, now: new Date(lineup) };
  await Promise.all([getGameAvailability(game, updated), getGameAvailability(game, updated)]);
  expect(await getGameAvailability(game, updated)).toMatchObject([{ status:"Out" }]);
  expect(request).toHaveBeenCalledTimes(2);
});
