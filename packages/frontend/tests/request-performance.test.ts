import { afterEach, expect, it, mock } from "bun:test";
import { fetchEloHistory, fetchEstimate, fetchPlayers, fetchUpcomingGames, requestBudget } from "../src/api";

const originalFetch = globalThis.fetch;
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

it("keeps public GETs simple even with a stored admin credential and preserves JSON POSTs", async () => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: () => "fake-test-value" },
  });
  const fetch = mock(async (_url: string, _options: RequestInit) => Response.json({ data: [] }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await fetchUpcomingGames(29);
  await fetchEstimate({ playerId: "example", metric: "points" });
  const [read, write] = fetch.mock.calls.map(call => new Headers(call[1].headers));
  expect([...read.keys()]).toEqual([]);
  expect(write.get("content-type")).toBe("application/json");
  expect(write.has("x-admin-token")).toBe(false);
});

it("deduplicates concurrent and repeated roster reads", async () => {
  const fetch = mock(async () => Response.json({ data: [], pagination: {} }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await Promise.all([fetchPlayers(), fetchPlayers()]);
  await fetchPlayers();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("bounds routine reads while giving model computations extra time", () => {
  const schedule = requestBudget("/games/upcoming?limit=30");
  expect(schedule).toBeLessThanOrEqual(12_000);
  expect(requestBudget("/players/p1")).toBe(schedule);
  expect(requestBudget("/elo")).toBe(schedule);
  expect(requestBudget("/games/g123/matchup")).toBeGreaterThan(schedule);
  expect(requestBudget("/picks/analysis?gameId=g123")).toBeGreaterThan(schedule);
});

it("uses lazy Elo lookups, preserving the ESPN URL for older API responses", async () => {
  const espnUrl = "https://www.espn.com/nba/scoreboard";
  const history = [{ espnUrl, espnLookup: "/elo/espn/123" }, { espnUrl }, { espnUrl, espnLookup: "//elsewhere" }];
  globalThis.fetch = mock(async () => Response.json({ data: { history } })) as unknown as typeof globalThis.fetch;
  const rows = (await fetchEloHistory("demo")).data.history;
  expect(rows[0].espnUrl.endsWith("/api/elo/espn/123")).toBe(true);
  expect(rows[1].espnUrl).toBe(espnUrl);
  expect(rows[2].espnUrl).toBe(espnUrl);
});
