// All provider and browser requests are intercepted. No network or account is required.
import { afterEach, expect, it, mock } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import nba from "../api/nba";
import { fetchNba, filterNbaPlayers } from "../src/hooks/useNbaFeed";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

async function request(query: string, method = "GET") {
  const headers = new Headers();
  const req = {
    url: "/scores/data?" + query, method,
    headers: { cookie: "private", authorization: "test-only", "x-admin-token": "test-only" },
  };
  let body;
  const res = {
    statusCode: 200,
    setHeader: (name: string, value: string) => headers.set(name, value),
    end: (response: string) => { body = JSON.parse(response); },
  };
  await nba(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  return { status: res.statusCode, headers, body };
}

function respond(data: unknown) {
  const fetch = mock(async (_url: string, _options: RequestInit) => Response.json(data));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

const away = { id: "28", abbreviation: "TOR", displayName: "Toronto Raptors" };
const home = { id: "27", abbreviation: "WSH", displayName: "Washington Wizards" };
const athlete = { id: "123", displayName: "Érik Smith", jersey: "0", active: true };
const competition = {
  id: "456", date: "2026-12-23T00:00Z",
  status: { type: { name: "STATUS_SCHEDULED", state: "pre", shortDetail: "7:00 PM" } },
  competitors: [{ homeAway: "home", team: home, score: "0" }, { homeAway: "away", team: away, score: "0" }],
};
const game = {
  header: { id: "456", competitions: [competition] },
  boxscore: { players: [
    { team: away, statistics: [{ labels: ["AST", "REB", "PTS"], athletes: [
      { athlete, stats: ["0", "7", "22"] },
      { athlete: { ...athlete, id: "124" }, didNotPlay: true, stats: ["0", "0", "0"] },
    ] }] },
  ] },
  odds: [{ price: "unwanted" }], news: [{ html: "<div>unwanted</div>" }],
};

it("rejects arbitrary URLs, extra parameters, unsupported feeds and mutations before fetching", async () => {
  const fetch = respond({});
  for (const query of [
    "feed=game&id=0", "feed=roster&id=31", "feed=game&id=5&id=6", "feed=game&id=5&feed=teams",
    "feed=standings&id=1", "feed=__proto__", "feed=directory&search=private", "feed=teams&url=x",
    "feed=game&id=1%2Fother", "feed=game&id=1234567890123", "feed=https://example.org",
  ]) expect((await request(query)).status).toBe(400);
  expect((await request("feed=teams", "POST")).status).toBe(405);
  expect(fetch).not.toHaveBeenCalled();
});

it("restricts the request target, deduplicates concurrent reads and strips credentials and prices", async () => {
  const fetch = respond(game);
  const [result, second] = await Promise.all([request("feed=game&id=456"), request("feed=game&id=456")]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=456");
  expect(options.credentials).toBe("omit");
  expect(options.redirect).toBe("error");
  expect(options.headers).toBeUndefined();
  expect(result.status).toBe(200);
  expect(second.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("s-maxage=15");
  expect(JSON.stringify(result.body)).not.toContain("unwanted");
  expect(result.body.data.away.score).toBeNull();
  expect(result.body.data.away.players).toEqual([]);
});

it("preserves live zeroes and matches player box scores by team ID and stat labels", async () => {
  const live = { ...competition, status: { type: { state: "in", shortDetail: "1st" } } };
  respond({ ...game, header: { id: "456", competitions: [live] } });
  const { body } = await request("feed=game&id=456");
  expect(body.data.away.score).toBe(0);
  expect(body.data.home.players).toHaveLength(0);
  expect(body.data.away.players).toHaveLength(1);
  expect(body.data.away.players[0]).toMatchObject({ id: "123", pts: "22", ast: "0", reb: "7", stl: "" });
});

it("rejects mismatched event and team IDs, incomplete lists and upstream diagnostics without caching", async () => {
  respond(game);
  expect((await request("feed=game&id=111")).status).toBe(503);
  respond({ team: home, athletes: [athlete] });
  expect((await request("feed=roster&id=28")).status).toBe(503);
  respond({ count: 2, pageCount: 2, items: [athlete] });
  expect((await request("feed=directory")).status).toBe(503);
  globalThis.fetch = mock(async () => { throw new Error("private provider details"); }) as unknown as typeof globalThis.fetch;
  const result = await request("feed=standings");
  expect(result.status).toBe(503);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(JSON.stringify(result.body)).not.toContain("private");
  respond({ team: away, athletes: [athlete] });
  expect((await request("feed=roster&id=28")).body.data.players[0].name).toBe("Érik Smith");
});

it("filters active athletes and runs diacritic-insensitive search locally", async () => {
  const fetch = respond({ count: 2, pageCount: 1, items: [athlete, { ...athlete, active: false }] });
  const directory = await request("feed=directory");
  expect(directory.body.data.players).toHaveLength(1);
  expect(filterNbaPlayers(directory.body.data.players, " erik s ")[0].id).toBe("123");
  expect(filterNbaPlayers(directory.body.data.players, "missing")).toHaveLength(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("orders conferences by actual win percentage, independent of supplied playoff seed", async () => {
  const entry = (team: typeof home, wins: string, losses: string, seed: string) => ({
    team, stats: [{ name: "wins", displayValue: wins }, { name: "losses", displayValue: losses },
      { name: "playoffSeed", displayValue: seed }],
  });
  respond({ children: [{ name: "East", isConference: true, standings: { entries: [
    entry(home, "7", "12", "1"), entry(away, "8", "10", "2"),
  ] } }] });
  const result = await request("feed=standings");
  expect(result.body.data.conferences[0].teams.map(t => t.id)).toEqual(["28", "27"]);
  expect(result.body.data.conferences[0].teams[0].rating).toBeUndefined();
});

it("joins recent results by event ID and retains correct split labels and field values", async () => {
  respond({
    statistics: { labels: ["GP", "PTS"], splits: [{ displayName: "Career", stats: ["18", "17.7"] }] },
    gameLog: {
      statistics: [{ displayName: "totals", labels: ["PTS", "AST"], events: [
        { eventId: "321", stats: ["35", "7"] }, { eventId: "333", stats: ["3", "0"] },
      ] }],
      events: {
        "321": { id: "321", gameDate: "2026-12-23T00:00:00.000+00:00", opponent: away },
        "333": { id: "122", gameDate: "2026-12-23T00:00:00.000+00:00", opponent: home },
      },
    },
  });
  const result = await request("feed=overview&id=123");
  expect(result.body.data.splits[0]).toMatchObject({ label: "Career", pts: "17.7", games: "18" });
  expect(result.body.data.recent).toHaveLength(1);
  expect(result.body.data.recent[0]).toMatchObject({ id: "321", opponent: "TOR", pts: "35", ast: "7" });
});

it("the browser never passes credentials or accepts a cached response for another ID", async () => {
  respond({ feed: "game", id: "101", data: {}, checked: new Date().toISOString() });
  await expect(fetchNba("game", "102")).rejects.toThrow("Invalid NBA response");
  respond(game);
  const data = { ...(await request("feed=game&id=456")).body.data, id: "102" };
  respond({ feed: "game", id: "102", data: { ...data, id: "103" }, checked: new Date().toISOString() });
  await expect(fetchNba("game", "102")).rejects.toThrow("Invalid NBA response");
  const fetch = respond({ feed: "game", id: "102", data, checked: new Date().toISOString() });
  const [result] = await Promise.all([fetchNba("game", "102"), fetchNba("game", "102")]);
  await fetchNba("game", "102");
  expect(result.data.id).toBe("102");
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe("/scores/data?feed=game&id=102");
  expect(options.credentials).toBe("omit");
  expect(options.referrerPolicy).toBe("no-referrer");
  expect(options.headers).toBeUndefined();
});

it("permits a bounded three-day Eastern scoreboard and rejects arbitrary dates before fetching", async () => {
  const { default: scoreboard } = await import("../api/scoreboard.js");
  const { scoreboardDay } = await import("../src/lib/espnScoreboard");
  const fetch = respond({ events: [] });
  const get = async (date: string) => {
    const response = { statusCode: 200, setHeader() {}, end() {} };
    await scoreboard({ method: "GET", url: "/scores/nba?dates=" + date }, response);
    return response.statusCode;
  };
  expect(await get("19900101")).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  for (const offset of [-1, 0, 1] as const) {
    const day = scoreboardDay(new Date(), offset);
    expect(await get(day)).toBe(200);
    expect(fetch.mock.calls.at(-1)?.[0]).toEndWith("?dates=" + day);
  }
});

it("requires two positive scores and a winner for completed games, even without the completed flag", async () => {
  const result = (home: string, away: string, status: Record<string, unknown>) => {
    const competitors = competition.competitors.map(c => ({ ...c, score: c.homeAway === "home" ? home : away }));
    respond({ header: { id: "456", competitions: [{ ...competition, competitors, status: { type: status } }] } });
    return request("feed=game&id=456");
  };
  const final = { name: "STATUS_FINAL", shortDetail: "Final", state: "post" };
  for (const [home, away] of [["0", "0"], ["96", "96"], ["0", "101"], ["101", "0"]]) {
    const invalid = await result(home, away, { ...final, completed: true });
    expect(invalid.status).toBe(503);
    expect(invalid.headers.get("cache-control")).toBe("no-store");
  }
  expect((await result("96", "96", final)).status).toBe(503);
  expect((await result("96", "94", final)).body.data).toMatchObject({
    started: true, live: false, away: { score: 94 }, home: { score: 96 },
  });
  expect((await result("96", "96", { state: "in", shortDetail: "Q4" })).body.data).toMatchObject({
    started: true, live: true, home: { score: 96 },
  });
  expect((await result("96", "94", { ...final, state: "in" })).status).toBe(503);
  expect((await result("96", "94", { name: "STATUS_SCHEDULED", completed: true })).status).toBe(503);
});

it("leaves invalid stat cells blank without dropping valid zeroes and percentages", async () => {
  respond({ statistics: {
    labels: ["PTS", "AST", "REB", "FG%", "3P%", "BLK", "STL"],
    splits: [{ displayName: "Career", stats: ["..", "0", "6.1", "101", "39.5", "-2", "1-3"] }],
  } });
  const results = await request("feed=overview&id=123");
  expect(results.body.data.splits[0]).toMatchObject({
    pts: "", ast: "0", reb: "6.1", fg: "", three: "39.5", blk: "", stl: "",
  });
});
