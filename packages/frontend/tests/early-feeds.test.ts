import { afterEach, expect, it, mock, setSystemTime } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { loadScoreboard } from "../src/lib/espnScoreboard";
import { publicFeed } from "../src/lib/publicFeed";

const file = "packages/frontend/index.html";
const html = readFileSync(existsSync(file) ? file : "index.html", "utf8");
const saved = { window: globalThis.window, fetch: globalThis.fetch };
let dom: JSDOM;
afterEach(() => {
  dom.window.close();
  Object.assign(globalThis, saved);
  setSystemTime();
});

function start(page = "/") {
  dom = new JSDOM(html, { url: "https://test.invalid" + page + "?private=ignored", runScripts: "outside-only" });
  setSystemTime(new Date("2026-12-26T04:59:56Z"));
  const request = mock(async (path: string, _init: RequestInit) => Response.json({ path, events: [] }));
  Object.assign(globalThis, { window: dom.window, fetch: request });
  Object.assign(dom.window, { Date, fetch: request, AbortController });
  const script = dom.window.document.querySelector("head script")!;
  dom.window.eval(script.textContent!);
  return request;
}

it("starts exactly the three home feeds anonymously and consumes each response once", async () => {
  const request = start();
  const calls = request.mock.calls;
  expect(calls.map(([path]) => path).sort()).toEqual(["/api/ratings", "/api/slate", "/scores/nba?dates=20261225"]);
  for (const [path, init] of calls) {
    expect(init.credentials).toBe("omit");
    expect(init.referrerPolicy).toBe("no-referrer");
    if (path.startsWith("/scores/")) expect(init.cache).toBe("no-store");
  }
  for (const path of ["/api/ratings", "/api/slate"]) {
    expect((await (await publicFeed(path)).json()).path).toBe(path);
  }
  expect((await loadScoreboard(new AbortController().signal)).day).toBe("20261225");
  expect(request).toHaveBeenCalledTimes(3);
  await publicFeed("/api/slate");
  expect(request).toHaveBeenCalledTimes(4);
});

it("avoids yesterday's scoreboard when React mounts across Eastern midnight", async () => {
  const request = start();
  setSystemTime(new Date("2026-12-26T05:00:01Z"));
  expect((await loadScoreboard(new AbortController().signal)).day).toBe("20261226");
  expect(request.mock.calls[3][0]).toBe("/scores/nba?dates=20261226");
});

it("skips expired responses and leaves the game board's fallback conditional", async () => {
  const request = start("/dashboard");
  expect(request.mock.calls.map(([path]) => path)).toEqual(["/api/slate"]);
  setSystemTime(new Date("2026-12-26T05:00:10Z"));
  await publicFeed("/api/slate");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0][1].signal!.aborted).toBe(true);
});

it("cancels an adopted score request on unmount without starting another fetch", async () => {
  const request = start();
  const controller = new AbortController();
  const pending = loadScoreboard(controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(request.mock.calls[2][1].signal!.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});
