// node --import tsx --test packages/frontend/tests/public-proxy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import ratings from "../api/ratings.js";
import slate from "../api/slate.js";
import scoreboard from "../api/scoreboard.js";
import nba from "../api/nba.ts";

async function request(handler, url, method = "GET") {
  const res = {
    statusCode: 200, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    end(body) { this.body = body; },
  };
  await handler({ method, url, headers: { authorization: "private" } }, res);
  return res;
}

const checked = "2026-12-26T13:00:00Z";
const info = { season: "2026-27", checked, stale: false };
const rows = Array.from({ length: 30 }, (_, i) => ({
  teamId: String(i + 1), abbreviation: "ATL", teamName: "Example", trend5: 0, rating: 1500, wins: 3, losses: 1, gamesPlayed: 4,
}));
const teamData = teamId => ({ ...rows[0], teamId, history: [], wins: 0, losses: 0, gamesPlayed: 0 });
const board = { ...info, rows, forecasts: [] };

test("ratings shares a bounded, per-team snapshot and never extends its CDN lifetime", async t => {
  let now = Date.parse(checked);
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers, undefined);
    const teamId = new URL(url).searchParams.get("team");
    return Response.json(teamId ? { ...info, team: teamData(teamId) } : board);
  });
  const get = (q = "", method) => request(ratings, "/api/ratings" + q, method);
  for (const q of ["?team=31", "?team=2&team=3", "?unknown=1"]) assert.equal((await get(q)).statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
  const first = await Promise.all(Array.from({ length: 50 }, () => get()));
  assert.deepEqual(JSON.parse(first[0].body), board);
  now += 20_100;
  for (let n = 0; n < 10; n++) assert.equal((await get()).body, first[0].body);
  const head = await get("", "HEAD");
  assert.equal(head.body, undefined);
  assert.equal(head.headers["Cache-Control"], "public, max-age=24, s-maxage=159, stale-while-revalidate=120");
  assert.equal(fetch.mock.callCount(), 1);
  for (const id of ["1", "2", "1"]) assert.equal(JSON.parse((await get("?team=" + id)).body).team.teamId, id);
  assert.equal(fetch.mock.callCount(), 3);
  now += 24_900;
  assert.equal((await get()).statusCode, 200);
  assert.equal(fetch.mock.callCount(), 4);
  now += 45_000;
  const broken = structuredClone(board);
  delete broken.rows[2].abbreviation;
  fetch.mock.mockImplementation(async () => Response.json(broken));
  assert.equal((await get()).statusCode, 503);
  fetch.mock.mockImplementation(async () => Response.json(board));
  assert.equal((await get()).statusCode, 200);
});

test("bad ratings, wrong team histories and stale flags cannot enter the warm cache", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...info, team: teamData("5") }));
  const get = () => request(ratings, "/api/ratings?team=6");
  assert.equal((await get()).statusCode, 503);
  const team = teamData("6");
  fetch.mock.mockImplementation(async () => Response.json({ ...info, team, stale: true }));
  assert.equal((await get()).headers["Cache-Control"], "no-store");
  fetch.mock.mockImplementation(async () => Response.json({ ...info, team }));
  assert.equal(JSON.parse((await get()).body).stale, false);
  assert.equal(fetch.mock.callCount(), 3);
});

test("stale and partial slates allow immediate rechecks and cannot overwrite the fallback", async t => {
  let now = Date.parse(checked);
  t.mock.method(Date, "now", () => now);
  const game = { id: "901", home: "BOS", away: "NY", generatedAt: checked, tip: "2026-12-26T19:00:00Z",
    phase: "preview", source: "public", players: [
      { name: "A", team: "BOS", pts: 8, reb: 0, ast: 3 },
      { name: "B", team: "NY", pts: 7, reb: 3, ast: 0 },
    ] };
  const good = { updatedAt: checked, games: [game] };
  let payload = good;
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const get = () => request(slate, "/api/slate");
  assert.deepEqual(JSON.parse((await get()).body), good);
  now += 20_000;
  assert.match((await get()).headers["Cache-Control"], /max-age=0, s-maxage=40,/);
  now += 10_000;
  for (payload of [{ ...good, stale: true }, { ...good, games: [game, null] }, { ...good, games: [null] }]) {
    const result = await get();
    assert.equal(result.headers["X-Slate-Stale"], "1");
    assert.equal(result.headers["Cache-Control"], "no-store");
    assert.deepEqual(JSON.parse(result.body).games, [game]);
  }
  for (const invalid of [{ id: "-1" }, { status: 42 }]) {
    payload = { ...good, games: [{ ...game, players: [{ ...game.players[0], ...invalid }] }] };
    assert.equal((await get()).headers["X-Slate-Stale"], "1");
  }
  payload = good;
  assert.equal((await get()).headers["X-Slate-Stale"], undefined);
  assert.equal(fetch.mock.callCount(), 7);
});

test("simultaneous public reads share both the provider call and JSON encoding", async t => {
  const stringify = JSON.stringify;
  for (const [handler, url, input] of [
    [scoreboard, "/scores/nba", { events: [] }],
    [nba, "/scores/data?feed=directory", { items: [{ id: "1", active: true, displayName: "Player" }], count: 1, pageCount: 1 }],
  ]) {
    const source = stringify(input);
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(source));
    const calls = t.mock.method(JSON, "stringify", stringify);
    const out = await Promise.all(Array.from({ length: 50 }, () => request(handler, url)));
    const encodes = calls.mock.calls.filter(c => c.arguments[0]?.events || c.arguments[0]?.feed === "directory");
    calls.mock.restore();
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(encodes.length, 1);
    assert.equal(out[0].statusCode, 200);
    assert.ok(out.every(r => r.body === out[0].body));
    await request(handler, url);
    assert.equal(fetch.mock.callCount(), 2);
    fetch.mock.restore();
  }
});
