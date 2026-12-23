// Run from packages/frontend with bun test tests/game-feed.test.ts
import { afterEach, expect, it, mock, setSystemTime } from "bun:test";
import { fetchElo, fetchEloHistory, fetchGameLines, fetchGameMatchup } from "../src/api";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

const response = (id: string, summary: string) =>
  Response.json({ data: { game: { id }, summary } });

it("does not let an older request supersede an explicit refresh", async () => {
  let resolveOld!: (response: Response) => void;
  const fetch = mock()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(response("a", "fresh"));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const old = fetchGameMatchup("a");
  await fetchGameMatchup("a", true);
  resolveOld(response("a", "expired"));
  await old;
  expect((await fetchGameMatchup("a")).data.summary).toBe("fresh");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("propagates missing pregame forecasts instead of returning expired data", async () => {
  const start = Date.now();
  const message = "No pregame projection was recorded for this matchup.";
  globalThis.fetch = mock().mockResolvedValueOnce(response("b", "old"))
    .mockResolvedValueOnce(Response.json({ error: true, message }, { status: 404 })) as unknown as typeof globalThis.fetch;
  await fetchGameMatchup("b");
  setSystemTime(start + 301_000);
  await expect(fetchGameMatchup("b")).rejects.toThrow(message);
});

it("retries unavailable and stale line responses without caching them", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({ data: null }))
    .mockResolvedValueOnce(Response.json({ stale: true, data: { gameId: "c" } }))
    .mockResolvedValueOnce(Response.json({ data: { gameId: "c", playerProps: {} } }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchGameLines("c")).rejects.toThrow("Current lines unavailable");
  await expect(fetchGameLines("c")).rejects.toThrow("Current lines unavailable");
  expect((await fetchGameLines("c")).data?.gameId).toBe("c");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("keeps private 5xx messages out of the UI and retries clean empty markets", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({ error: "private database host" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ data: { gameId: "d", playerProps: {} } }))
    .mockResolvedValueOnce(Response.json({ data: { gameId: "d", playerProps: { p: [{ line: 11 }] } } }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchGameMatchup("d")).rejects.toThrow("Data temporarily unavailable.");
  await fetchGameLines("d");
  expect((await fetchGameLines("d")).data?.playerProps.p).toHaveLength(1);
  await fetchGameLines("d");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("does not show expired Elo ratings or history as current during an outage", async () => {
  const now = Date.now();
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({ data: [{ teamId: "qa-elo", rating: 1500 }] }))
    .mockResolvedValueOnce(Response.json({ data: { history: [] } }))
    .mockImplementation(async () => Response.json({ error: true }, { status: 503 }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await fetchElo();
  await fetchEloHistory("qa-elo");
  setSystemTime(now + 61_000);
  await expect(fetchElo()).rejects.toThrow("Data temporarily unavailable.");
  await expect(fetchEloHistory("qa-elo")).rejects.toThrow("Data temporarily unavailable.");
  expect(fetch).toHaveBeenCalledTimes(4);
});
