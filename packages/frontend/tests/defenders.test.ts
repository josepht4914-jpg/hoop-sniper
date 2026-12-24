import { afterEach, expect, it, mock } from "bun:test";
import defenders, { identities, trackedRows, snapshot } from "../api/defenders";
import current from "../data/defenders-current.json" with { type: "json" };
import previous from "../data/defenders-previous.json" with { type: "json" };

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const now = new Date();
const year = now.getUTCFullYear() - Number(now.getUTCMonth() < 9);
const label = (y: number) => y + "-" + String((y + 1) % 100).padStart(2, "0");
const season = label(year);
const directory = { pageCount: 1, count: 3, items: [
  { active: true, displayName: "Érik Smith", id: "11" },
  { active: true, displayName: "John Guard", id: "22" },
  { active: true, displayName: "Alex Big Jr.", id: "33" },
] };
const nba = {
  parameters: { Season: season }, resultSets: [{ name: "CommonAllPlayers",
    headers: ["PERSON_ID", "DISPLAY_FIRST_LAST"], rowSet: [[110, "Erik Smith"], [220, "John Guard"], [330, "Alex Big Jr."]] }],
};
const lookup = identities(directory, nba, season);
const player = lookup.byEspn.get("11")!;
// A 14-point matchup contains 11 field goal points and 3 free throws.
// The other defender has real tracking time but permitted no attempts.
function tracking(start = year) {
  return {
    parameters: { SeasonYear: label(start), SeasonType: "Regular Season", PerMode: "Totals",
      OffPlayerID: 110, DefPlayerID: null },
    resultSets: [{ name: "SeasonMatchups",
      headers: ["SEASON_ID", "OFF_PLAYER_ID", "OFF_PLAYER_NAME", "DEF_PLAYER_ID", "DEF_PLAYER_NAME",
        "GP", "MATCHUP_TIME_SEC", "PARTIAL_POSS", "PLAYER_PTS", "TEAM_PTS", "MATCHUP_FGM", "MATCHUP_FGA",
        "MATCHUP_FG3M", "MATCHUP_FG3A", "MATCHUP_FTM", "MATCHUP_FTA"],
      rowSet: [
        ["2" + start, 110, "Erik Smith", 330, "Alex Big Jr.", 1, 5, 0.4, 0, 2, 0, 0, 0, 0, 0, 0],
        ["2" + start, 110, "Erik Smith", 220, "John Guard", 2, 755, 64.5, 14, 72, 4, 6, 3, 5, 3, 3],
      ],
    }],
  };
}

async function request(query: string, method = "GET") {
  const headers = new Headers();
  let body;
  const res = {
    statusCode: 200, setHeader: (name: string, value: string) => headers.set(name, value),
    end: (data: string) => { body = JSON.parse(data); },
  };
  await defenders({ method, url: "/api/defenders?" + query }, res);
  return { status: res.statusCode, headers, body };
}

it("resolves exact unique identities and refuses ambiguous names and suffix mismatches", () => {
  expect(player.nba).toBe("110");
  const other = { ...directory, count: 4, items: [
    ...directory.items, { active: true, displayName: "Erik Smith", id: "44" },
  ] };
  expect(identities(other, nba, season).unavailable).toEqual(["11", "44"]);
  const changed = structuredClone(nba);
  changed.resultSets[0].rowSet[2][1] = "Alex Big Sr.";
  expect(identities(directory, changed, season).unavailable).toEqual(["33"]);
  expect(() => identities(directory, nba, "1900-01")).toThrow();
});

it("tracks scoring direction, free throws, fractional possessions and genuine zeroes", () => {
  const parsed = trackedRows(tracking(), lookup, player, season);
  expect(parsed[0]).toEqual({ id: "22", points: 14, games: 2, seconds: 755, poss: 64.5,
    fgm: 4, fga: 6, threeMade: 3, threeAtt: 5, ftm: 3, fta: 3 });
  expect(parsed[1]).toMatchObject({ id: "33", points: 0, fga: 0, seconds: 5, poss: 0.4 });
  const none = tracking();
  none.resultSets[0].rowSet = [];
  expect(trackedRows(none, lookup, player, season)).toEqual([]);
});

it("rejects wrong-season, wrong-direction, corrupt, duplicated and incomplete tracking rows", () => {
  for (const [index, value] of [[0, "22001"], [1, 220], [2, "John Guard"], [3, 110], [4, "Wrong"],
    [5, 0], [6, -1], [7, -1], [8, 11], [11, 3], [14, 4]] as const) {
    const data = tracking();
    data.resultSets[0].rowSet[1][index] = value;
    expect(() => trackedRows(data, lookup, player, season)).toThrow();
  }
  const duplicate = tracking();
  duplicate.resultSets[0].rowSet.push(duplicate.resultSets[0].rowSet[0]);
  expect(() => trackedRows(duplicate, lookup, player, season)).toThrow();
  const missing = tracking();
  missing.resultSets[0].headers[8] = "MISSING";
  expect(() => trackedRows(missing, lookup, player, season)).toThrow();
});

it("rejects unknown query keys, arbitrary seasons and writes before fetching", async () => {
  const fetch = mock(async () => Response.json({}));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  for (const query of ["", "id=0", "id=11&id=22", "id=11&url=x", "id=11&previous=2", "id=11&previous=1&previous=1",
    "id=11%2F22", "id=012", "id=1234567890123", "id=11?url=x"]) expect((await request(query)).status).toBe(400);
  expect((await request("id=11", "POST")).status).toBe(405);
  expect(fetch).not.toHaveBeenCalled();
});

it("shares league lookups and per-scorer tracking, requests all defenders, and isolates seasons", async () => {
  const fetch = mock(async (input: string, options: RequestInit) => {
    const url = new URL(input);
    expect(options.credentials).toBe("omit");
    expect(options.redirect).toBe("error");
    if (url.pathname.endsWith("/athletes")) return Response.json(directory);
    if (url.pathname.endsWith("/commonallplayers")) return Response.json(nba);
    expect(url.origin + url.pathname).toBe("https://stats.nba.com/stats/leagueseasonmatchups");
    expect(url.searchParams.get("OffPlayerID")).toBe("110");
    expect(url.searchParams.has("DefPlayerID")).toBe(false);
    return Response.json(tracking(Number(url.searchParams.get("Season")?.slice(0, 4))));
  });
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const [a, b] = await Promise.all([request("id=11"), request("id=11")]);
  expect(a.status).toBe(200);
  expect(a.body).toEqual(b.body);
  expect(a.body).toMatchObject({ id: "11", season });
  expect(a.headers.get("cache-control")).toContain("s-maxage=900");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect((await request("id=11&previous=1")).body).toMatchObject({ season: label(year - 1) });
  expect((await request("id=999")).status).toBe(404);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("rounds fractional seconds in prior NBA tracking feeds", () => {
  const data = tracking();
  data.resultSets[0].rowSet[1][6] = 755.8;
  expect(trackedRows(data, lookup, player, season)[0].seconds).toBe(756);
});

it("keeps the two dated packs distinct, including free throws and direction", () => {
  expect(current.season).not.toBe(previous.season);
  for (const file of [current, previous]) {
    const source = JSON.parse(require("node:zlib").brotliDecompressSync(Buffer.from(file.data, "base64")).toString("utf8"));
    const index = source.aggregate.findIndex((lines: number[][]) => lines.length > 0);
    const id = source.keys[index];
    const feed = snapshot(id, file.season)!;
    expect(feed.checked).toBe(file.checked);
    expect(feed.season).toBe(file.season);
    expect(feed.defenders.length).toBe(source.aggregate[index].length);
    expect(feed.defenders.every(line => line.id !== id && line.points === 2 * line.fgm + line.threeMade + line.ftm)).toBe(true);
  }
  // These reference totals describe only the original capture. A later
  // regular-season game can legitimately change both scoring directions.
  if (current.checked === "2026-12-24T07:03:17.000Z") {
    const score = (id: string, defender: string) => snapshot(id, current.season)?.defenders.find(m => m.id === defender);
    expect(score("3975", "4431767")).toMatchObject({ points: 14, fgm: 4, ftm: 3 });
    expect(score("4431679", "4395628")?.points).toBe(22);
    expect(score("4395628", "4431679")?.points).toBe(35);
  }
  if (previous.checked === "2026-12-24T07:17:46.000Z") {
    expect(snapshot("3975", previous.season)?.defenders.find(m => m.id === "4431767"))
      .toMatchObject({ points: 26, fgm: 8, ftm: 6 });
  }
  expect(snapshot("3975", "2018-19")).toBeNull();
  expect(snapshot("11", "2026-27")).toBeNull();
});

it("serves only matching saved seasons on outage and backs off before retrying", async () => {
  const fetch = mock(async (input: string) => {
    if (input.includes("/athletes")) return Response.json(directory);
    if (input.includes("/commonallplayers")) return Response.json(nba);
    return new Response("unavailable", { status: 503 });
  });
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  for (let i = 0; i < 2; ++i) {
    const response = await request("id=22");
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  for (const previous of [false, true]) {
    const yearLabel = label(year - Number(previous));
    const saved = snapshot("3975", yearLabel);
    const out = await request("id=3975" + (previous ? "&previous=1" : ""));
    if (saved) {
      expect(out.status).toBe(200);
      expect(out.headers.get("cache-control")).toContain("s-maxage=60");
      expect(out.body).toMatchObject({ snapshot: true, season: yearLabel, checked: saved.checked });
    } else expect(out.status).toBe(503);
  }
  expect(fetch.mock.calls.filter(([url]) => url.includes("/leagueseasonmatchups"))).toHaveLength(1);
});
