import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../api/slate.js";

async function request(method = "GET", url = "/api/slate") {
  const res = {
    statusCode: 200, headers: {},
    setHeader(k,v) { this.headers[k] = v; },
    end(body) { this.body = body; },
  };
  await handler({ method, url, headers: { authorization: "example" } }, res);
  return res;
}

test("the edge serves one shared snapshot, forwards no credentials and expires old errors", async t => {
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  const payload = { updatedAt: new Date(start).toISOString(), games: [] };
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://propedge-api-k9p03.azurewebsites.net/api/slate");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers, undefined);
    return Response.json(payload);
  });
  assert.equal((await request("POST")).statusCode, 405);
  assert.equal((await request("GET", "/api/slate?bust=1")).statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
  const reads = await Promise.all(Array.from({length:100}, () => request()));
  for (const result of reads) {
    assert.equal(result.statusCode, 200);
    assert.deepEqual(JSON.parse(result.body), payload);
    assert.match(result.headers["Cache-Control"], /s-maxage=60/);
  }
  assert.equal((await request("HEAD")).body, undefined);
  assert.equal(fetch.mock.callCount(), 1);
  clock.mock.mockImplementation(() => start + 31_000);
  fetch.mock.mockImplementation(async () => { throw new Error("internal"); });
  const game = { id:"12", tip:new Date(start + 90_000).toISOString(), home:"BOS", away:"OKC",
    generatedAt:new Date(start).toISOString(), phase:"preview", source:"public" };
  const player = { team:"BOS", name:"Test", pts:1, reb:2, ast:3 };
  for (const bad of [
    { ...game, players:[{ ...player, basis:{ games:1 } }] },
    { ...game, generatedAt:new Date(start + 40_000).toISOString(), players:[player] },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json({ ...payload, games:[bad] }));
    const fallback = await request();
    assert.equal(fallback.headers["X-Slate-Stale"], "1");
    assert.deepEqual(JSON.parse(fallback.body), payload);
  }
  fetch.mock.mockImplementation(async () => { throw new Error("internal"); });
  const last = await request();
  assert.equal(last.headers["X-Slate-Stale"], "1");
  assert.deepEqual(JSON.parse(last.body), payload);
  clock.mock.mockImplementation(() => start + 16 * 60_000);
  const expired = await request();
  assert.equal(expired.statusCode, 503);
  assert.equal(expired.headers["Cache-Control"], "no-store");
  assert.doesNotMatch(expired.body, /internal/);
});
