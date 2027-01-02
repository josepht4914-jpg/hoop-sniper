// All requests are intercepted. No database or tracking account is used.
import { afterEach, expect, it, mock } from "bun:test";
import type { PlayedGame } from "../api/gamelog";
import gamelog from "../api/gamelog";
import shots from "../api/shots";
import { averages, fetchLog } from "../src/lib/playerWindows";

const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; });
const serve = (data: unknown) => {
  const upstream = mock(async (_target: string, _opts: RequestInit) => Response.json(data));
  globalThis.fetch = upstream as unknown as typeof globalThis.fetch;
  return upstream;
};
async function send(handler: typeof gamelog | typeof shots, query: string, method = "GET") {
  let data;
  const headers = new Headers();
  const response = {
    statusCode: 200,
    setHeader: (key: string, value: string) => headers.set(key, value),
    end: (body: string) => { data = JSON.parse(body); },
  };
  await handler({ method, url: "/api/example?" + query }, response);
  return { status: response.statusCode, headers, data };
}

const basePlay = {
  id: "101", shootingPlay: true, scoringPlay: false, pointsAttempted: 3, scoreValue: 0,
  type: { text: "Jump Shot" }, text: "A misses 23-foot three point jumper",
  coordinate: { x: 2, y: -1 }, period: { number: 1 }, clock: { displayValue: "8:52" },
  participants: [{ athlete: { id: "10" } }, { athlete: { id: "11" } }],
};
const summary = {
  header: { id: "12", competitions: [{ id: "12", status: { type: { completed: true } } }] },
  boxscore: { players: [{ statistics: [{ labels: ["3PT", "FG"], athletes: [
    { athlete: { id: "10" }, stats: ["0-1", "1-2"] },
    { athlete: { id: "11" }, stats: ["0-0", "0-0"] },
  ] }] }] },
  plays: [
    basePlay, basePlay,
    { ...basePlay, id: "102", shootingPlay: false },
    { ...basePlay, id: "103", pointsAttempted: 1 },
    { ...basePlay, id: "104", pointsAttempted: 2, scoringPlay: true, scoreValue: 2, text: "A makes layup",
      type: { text: "Driving Layup Shot" }, coordinate: { x: -214748340, y: -214748365 } },
    { ...basePlay, id: "105", type: { text: "Heave Jump Shot" } },
  ],
  odds: "must never forward",
};

it("retains real makes, misses and negative corner y, collapses duplicates and never credits a blocker", async () => {
  const upstream = serve(summary);
  const [a, b] = await Promise.all([send(shots, "game=12"), send(shots, "game=12")]);
  expect(upstream).toHaveBeenCalledTimes(1);
  const [url, options] = upstream.mock.calls[0];
  expect(url).toBe("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=12");
  expect(options.credentials).toBe("omit");
  expect(options.headers).toBeUndefined();
  expect(a.status).toBe(200);
  expect(a.data).toEqual(b.data);
  expect(a.headers.get("Cache-Control")).toContain("s-maxage=3600");
  expect(JSON.stringify(a.data)).not.toContain("must never forward");
  expect(a.data.players["11"].attempts).toEqual([]);
  const attempts = a.data.players["10"].attempts;
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toMatchObject({ id: "101", feet: 23, made: false, points: 3, location: { x: 2, y: -1 } });
  expect(attempts[1]).toMatchObject({ id: "104", type: "Driving Layup Shot", made: true, points: 2, location: null });
});

it("drops no heaves if the official box counts them and rejects mismatched or unfinished games", async () => {
  const counted = structuredClone(summary);
  counted.boxscore.players[0].statistics[0].athletes[0].stats = ["0-2", "1-3"];
  serve(counted);
  expect((await send(shots, "game=12")).data.players["10"].attempts).toHaveLength(3);
  expect((await send(shots, "game=99")).status).toBe(503);
  counted.header.competitions[0].status.type.completed = false;
  const unfinished = await send(shots, "game=12");
  expect(unfinished.status).toBe(503);
  expect(unfinished.headers.get("Cache-Control")).toBe("no-store");
});

it("rejects extra fields, duplicate IDs, nonnumeric IDs, invalid seasons and writes before fetching", async () => {
  const upstream = serve({});
  for (const query of ["game=12&game=12", "game=12&url=x", "game=3/path", "game=0", "game=12?extra"]) {
    expect((await send(shots, query)).status).toBe(400);
  }
  for (const query of ["id=0", "id=12&season=9999", "id=12&season=&season=2020", "id=5&search=x"]) {
    expect((await send(gamelog, query)).status).toBe(400);
  }
  expect((await send(shots, "game=12", "POST")).status).toBe(405);
  expect((await send(gamelog, "id=12", "POST")).status).toBe(405);
  expect(upstream).not.toHaveBeenCalled();
});

const row = (eventId: string) => ({ eventId, stats: ["21", "1-3", "17", "0-0", "2", "3", "0-1", "0"] });
const event = (id: string) => ({ id, gameDate: "2025-01-0" + id + "T02:00:00Z", team: { abbreviation: "GS" },
  opponent: { abbreviation: "LAC" }, atVs: "@", gameResult: "W" });
const rawLog = {
  filters: [{ name: "season", value: "2025", options: [{ value: "2025" }, { value: "2024" }] }],
  labels: ["MIN", "FG", "PTS", "FT", "REB", "AST", "3PT", "STL"],
  events: { "1": event("1"), "2": event("2"), "3": event("3"), "4": event("4") },
  seasonTypes: [
    { displayName: "2024-25 Regular Season", categories: [{ events: [row("1"), row("2"), row("1")] }] },
    { displayName: "2024-25 Play In Regular Season", categories: [{ events: [row("4")] }] },
    { displayName: "2023-24 Regular Season", categories: [{ events: [row("3")] }] },
    { displayName: "2024-25 Preseason", categories: [{ events: [row("3")] }] },
  ],
};

it("reads labeled columns, deduplicates, orders by date and excludes play-in and exhibition games", async () => {
  const upstream = serve(rawLog);
  const result = await send(gamelog, "id=10&season=2025");
  expect(result.status).toBe(200);
  expect(result.data.previous).toBe(2024);
  expect(result.data.games.map((g: PlayedGame) => g.id)).toEqual(["2", "1"]);
  expect(result.data.games[0]).toMatchObject({ team: "GS", pts: 17, stl: 0, blk: null, fg: [1, 3] });
  expect(upstream.mock.calls[0][0]).toEndWith("/athletes/10/gamelog?season=2025");
  expect((await send(gamelog, "id=10&season=2023")).status).toBe(503);
  serve(result.data);
  await expect(fetchLog("11")).rejects.toThrow();
});

it("weights by attempts, uses total true shooting attempts, and keeps zero denominators and missing data distinct", () => {
  const first: PlayedGame = { id: "1", date: "2025-01-01T01:00:00Z", at: "@", opponent: "LAC", team: "GS", result: "W",
    pts: 2, reb: 2, ast: 1, min: 14, stl: 0, blk: null, tov: 0, pf: 1, fg: [1, 1], three: [0, 0], ft: [0, 0] };
  const next: PlayedGame = { ...first, pts: 10, fg: [4, 19], ft: [2, 2], blk: 4 };
  expect(averages([first, next])).toMatchObject({
    PTS: "6.0", "FG%": "25.0", "3P%": "—", "FT%": "100.0", "TS%": "28.7", STL: "0.0", BLK: "—",
  });
  expect(averages([first, { ...next, fg: null }])["FG%"]).toBe("—");
});
