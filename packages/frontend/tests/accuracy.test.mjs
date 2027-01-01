// node --import tsx --test packages/frontend/tests/accuracy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { grade, summary, checkedHistory, hitRateInterval, spreadErrors } from "../src/lib/accuracy.ts";
import handler from "../api/accuracy.js";

const time = "2026-12-26T11:00:00.000Z";
const g = {
  id: "1", home: "WSH", away: "POR", tip: "2026-12-26T18:00:00.000Z",
  captured: time, homeWin: .68,
  experimental: { captured: time, observed: time, homeWin: .68, book: "A", margin: 6, homeLine: -5 },
  spread: { captured: time, book: "B", homeLine: -6.5, side: "away" },
  final: { home: 110, away: 105 },
};

test("grades the selected side against its own line, distinguishes pushes from passes and pending", () => {
  assert.equal(grade(g, "winner").result, "Won");
  assert.equal(grade(g, "spread").pick, "POR +6.5");
  assert.equal(grade(g, "spread").result, "Won");
  assert.equal(grade(g, "experimental").result, "Push");
  const away = { ...g, experimental: { ...g.experimental, homeLine: 3.5, margin: -6 } };
  assert.equal(grade(away, "experimental").result, "Lost");
  assert.equal(grade(away, "experimental").pick, "POR -3.5");
  const plus = { ...g, experimental: { ...g.experimental, homeLine: 3.5, margin: -2 }, final: { home: 107, away: 110 } };
  assert.equal(grade(plus, "experimental").pick, "WSH +3.5");
  assert.equal(grade(plus, "experimental").result, "Won");
  const pass = { ...g, homeWin: .5, experimental: { ...g.experimental, margin: 5 } };
  assert.equal(grade(pass, "winner").result, "Pass");
  assert.equal(grade(pass, "experimental").result, "Pass");
  const pending = { ...g, final: undefined };
  const missing = { ...g, experimental: undefined };
  assert.equal(summary([g, missing, pending, pass], "experimental").rate, "—");
  assert.deepEqual(summary([g, away, plus, missing, pending, pass], "experimental"), {
    wins: 1, losses: 1, decided: 2, rate: "50.0%", pushes: 1, pending: 1, passes: 1, missing: 1, voids: 0,
  });
});

test("Wilson bounds reflect the size of the decided sample, even for a perfect record", () => {
  assert.equal(hitRateInterval({ wins: 0, decided: 0 }), undefined);
  const range = hitRateInterval({ wins: 27, decided: 48 });
  assert.ok(Math.abs(range.low - 0.42275) < 0.00001);
  assert.ok(Math.abs(range.high - 0.69299) < 0.00001);
  const win = hitRateInterval({ wins: 1, decided: 1 });
  assert.ok(win.low > 0.20 && win.low < 0.21);
  assert.equal(win.high, 1);
  assert.equal(hitRateInterval({ wins: 0, decided: 1 }).low, 0);
});

test("margin error compares the same finals on both sides, including pushes and passes", () => {
  const excluded = [{ ...g, final: undefined }, { ...g, void: true }, { ...g, experimental: undefined }];
  assert.equal(spreadErrors(excluded), undefined);
  // Home won by five. The book got the exact margin, while Elo missed by one.
  const pass = { ...g, experimental: { ...g.experimental, margin: 4, homeLine: -4 } };
  const away = { ...g, experimental: { ...g.experimental, margin: -6, homeLine: 3.5 },
    final: { home: 101, away: 105 } };
  const games = [g, pass, away, ...excluded];
  const record = summary(games, "experimental");
  assert.equal(record.decided, 1);
  assert.equal(record.wins, 1);
  assert.deepEqual(spreadErrors(games), { count: 3, elo: 4 / 3, book: 0.5 });
});

test("rejects duplicate events, post-tip timestamps and malformed finals", () => {
  const payload = { games: [g], started: time, checked: "2026-12-26T23:00:00Z", season: "2026-27" };
  assert.equal(checkedHistory(payload), payload);
  assert.throws(() => checkedHistory({ ...payload, checked: g.tip }));
  for (const games of [[g, g], [g, { ...g, id: 1 }], [{ ...g, final: { home: 0, away: 0 } }], [{ ...g, captured: g.tip }],
      [{ ...g, experimental: { ...g.experimental, captured: g.tip } }]]) {
    assert.throws(() => checkedHistory({ ...payload, games }));
  }
});

test("public proxy forwards no credentials or browser parameters", async t => {
  const request = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://propedge-api-k9p03.azurewebsites.net/api/accuracy");
    assert.equal(init.headers, undefined);
    assert.equal(init.credentials, "omit");
    return Response.json({ games: [g], started: time });
  });
  async function get(url) {
    const res = { statusCode: 200, setHeader() {}, end(body) { this.body = body; } };
    await handler({ url, method: "GET", headers: { "x-admin-token": "test" } }, res);
    return res;
  }
  assert.equal((await get("/api/accuracy?extra=1")).statusCode, 400);
  assert.equal(request.mock.callCount(), 0);
  const results = await Promise.all([get("/api/accuracy"), get("/api/accuracy")]);
  assert.deepEqual(JSON.parse(results[0].body).games, [g]);
  assert.equal(request.mock.callCount(), 1);
});
