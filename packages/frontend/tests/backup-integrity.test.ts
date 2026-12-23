// Pure mocks exercise both sides of the same-origin fallback. Never contact ESPN.
import { afterEach, expect, it, mock, setSystemTime } from "bun:test";
import scoreboard from "../api/scoreboard.js";
import { fetchNba } from "../src/hooks/useNbaFeed";
import { parseScoreboard, scoreboardDay } from "../src/lib/espnScoreboard";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

function respond(body: unknown) {
  const fn = mock(async () => Response.json(body));
  globalThis.fetch = fn as unknown as typeof globalThis.fetch;
  return fn;
}

it("keeps valid games in a partly malformed slate and distinguishes an invalid slate from a day off", async () => {
  const now = new Date("2026-12-23T01:00:00Z");
  setSystemTime(now);
  const day = scoreboardDay(now);
  const read = async (events: unknown[]) => {
    respond({ events });
    let body: unknown;
    const res = { statusCode: 200, setHeader() {}, end(s: string) { body = JSON.parse(s); } };
    await scoreboard({ method: "GET", url: "/scores/nba?dates=" + day }, res);
    expect(res.statusCode).toBe(200);
    return parseScoreboard(body, day);
  };
  const game = {
    id: "100", date: now.toISOString(),
    competitions: [{ competitors: [
      null, { homeAway: "away", score: "104", team: { abbreviation: "BOS" } },
      { homeAway: "home", score: "100", team: { abbreviation: "ATL" } },
    ] }],
    status: { type: { name: "STATUS_FINAL", shortDetail: "Final" } },
  };
  const invalid = [null, { ...game, competitions: [{ competitors: "bad" }] },
    { ...game, status: { type: { name: "STATUS_SCHEDULED", completed: true } } }];
  expect(await read([...invalid, game])).toMatchObject([{ id: "100", awayScore: 104, homeScore: 100 }]);
  await expect(read(invalid)).rejects.toThrow("No current scoreboard data");
  expect(await read([])).toEqual([]);
});

it("rejects malformed nested NBA data before caching, then allows retry", async () => {
  // Expire previous tests' directory results without invalidating today's wall clock.
  setSystemTime(Date.now() + 86_400_000);
  const checked = new Date().toISOString();
  const player = { id: "100", name: "Example Player", jersey: "3", position: "G" };
  const team = { id: "1", code: "ATL", name: "Atlanta Hawks" };
  for (const [feed, id, data] of [
    ["directory", "", { players: [null] }],
    ["directory", "", { players: [{ ...player, name: {} }] }],
    ["teams", "", { teams: [] }],
    ["standings", "", { conferences: [{ name: "East", teams: [team] }] }],
    ["overview", "445", { splits: null, recent: [] }],
    ["overview", "445", { splits: [{ label: "Season", pts: {} }], recent: [] }],
    ["roster", "2", { team, players: [player] }],
    ["game", "445", { id: "445" }],
  ] as const) {
    respond({ feed, id, checked, data });
    await expect(fetchNba(feed, id)).rejects.toThrow("Invalid NBA response");
  }
  const fetch = respond({ feed: "roster", id: "2", checked, data: { team: { ...team, id: "2" }, players: [player] } });
  expect((await fetchNba("roster", "2")).data.players[0].name).toBe(player.name);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("uses Eastern calendar days across DST and year boundaries for all three tabs", () => {
  for (const [now, expected] of [
    ["2026-03-09T03:30:00Z", ["20260307", "20260308", "20260309"]],
    ["2026-11-02T04:30:00Z", ["20261031", "20261101", "20261102"]],
    ["2027-01-01T04:30:00Z", ["20261230", "20261231", "20270101"]],
  ] as const) {
    expect(([-1, 0, 1] as const).map(offset => scoreboardDay(new Date(now), offset))).toEqual([...expected]);
  }
});
