// Bun + jsdom. All HTTP requests are intercepted in this test.
import { afterAll, afterEach, expect, it, mock, setSystemTime } from "bun:test";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { UpcomingGamesPage } from "../src/pages/UpcomingGamesPage";
import { playerPhotos, profileEspnId } from "../src/components/PlayerAvatar";
import { PlayerPage } from "../src/pages/PlayerPage";

const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://test.invalid/" });
const originalFetch = globalThis.fetch;
const saved = { window: globalThis.window, document: globalThis.document };
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
afterEach(() => {
  cleanup();
  setSystemTime();
  globalThis.fetch = originalFetch;
});
afterAll(() => {
  dom.window.close();
  Object.assign(globalThis, saved);
});

it("starts ESPN only after a delay and keeps it until the primary retry succeeds", async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  let attempts = 0;
  let fallbackCalls = 0;
  let ratingCalls = 0;
  let resolveRetry!: (response: Response) => void;
  const pendingRetry = new Promise<Response>(done => { resolveRetry = done; });
  globalThis.fetch = mock(async (url: string) => {
    if (url.includes("/games/upcoming")) return ++attempts === 1 ? pending : pendingRetry;
    if (url === "/api/ratings") {
      ratingCalls++;
      return Response.json({}, {status:503});
    }
    ++fallbackCalls;
    return Response.json({ events: [] });
  }) as unknown as typeof globalThis.fetch;
  const view = render(<MemoryRouter><UpcomingGamesPage /></MemoryRouter>);
  expect(fallbackCalls).toBe(0);
  expect(ratingCalls).toBe(0);
  await act(async () => { await Bun.sleep(700); });
  expect(fallbackCalls).toBe(1);
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.getByText("ESPN scoreboard")).toBeDefined();
  await act(async () => { resolve(Response.json({ error: true }, { status: 503 })); });
  expect(view.getByRole("alert")).toBeDefined();
  expect(fallbackCalls).toBe(1);
  await act(async () => { fireEvent.click(view.getByText("Try again")); });
  expect(attempts).toBe(2);
  expect(ratingCalls).toBe(1);
  expect(view.getByText("ESPN scoreboard")).toBeDefined();
  expect(fallbackCalls).toBe(1);
  await act(async () => { resolveRetry(Response.json({ data: [] })); });
  expect(view.queryByText("ESPN scoreboard")).toBeNull();
  expect(view.getByText("No games listed.")).toBeDefined();
});

it("replaces the temporary scoreboard if the primary request returns without a retry", async () => {
  setSystemTime(Date.now() + 120_000); // prior test's 60 s cache has expired
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  globalThis.fetch = mock(async (url: string) => url.includes("/games/upcoming")
    ? pending : Response.json({ events: [] })) as unknown as typeof globalThis.fetch;
  const view = render(<MemoryRouter><UpcomingGamesPage /></MemoryRouter>);
  await act(async () => { await Bun.sleep(700); });
  expect(view.getByText("ESPN scoreboard")).toBeDefined();
  await act(async () => { resolve(Response.json({ data: [] })); });
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByText("ESPN scoreboard")).toBeNull();
  expect(view.getByText("No games listed.")).toBeDefined();
});

it("renders a player without waiting for unselected zones, slow charts, or game logs", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (url: string) => {
    requests.push(url);
    if (url.endsWith("/players/p-test")) return Response.json({
      data: { id: "p-test", firstName: "Test", lastName: "Guard", seasonTotals: { gamesLogged: 0 } },
    });
    return new Promise<Response>(() => {});
  }) as unknown as typeof globalThis.fetch;
  const view = render(
    <MemoryRouter initialEntries={["/players/p-test"]}>
      <Routes><Route path="/players/:id" element={<PlayerPage />} /></Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  expect(view.getByText("Test Guard")).toBeDefined();
  expect(view.getByText("Loading shot locations…")).toBeDefined();
  expect(requests.some(url => url.includes("zone=zone"))).toBe(false);
});

it("keeps the public player directory usable during an outage and restores the original roster on retry", async () => {
  const { PlayersPage } = await import("../src/pages/PlayersPage");
  let attempts = 0;
  const requests: string[] = [];
  globalThis.fetch = mock(async (url: string) => {
    requests.push(url);
    if (url.includes("/api/players?")) {
      if (++attempts === 1) return Response.json({ error: "private" }, { status: 503 });
      return Response.json({ data: [{ id: "primary", firstName: "First", lastName: "Player" }],
        pagination: { totalPages: 1 } });
    }
    const feed = new URL(url, "https://test.invalid/").searchParams.get("feed");
    const data = feed === "directory"
      ? { players: [{ id: "123456", name: "Public Player", position: "", jersey: "0" }] }
      : { teams: [{ id: "1", name: "Team One", code: "ATL" }] };
    return Response.json({ feed, id: "", checked: new Date().toISOString(), data });
  }) as unknown as typeof globalThis.fetch;
  const view = render(<MemoryRouter><PlayersPage /></MemoryRouter>);
  await act(async () => {});
  expect(view.getByText("Public Player").closest("a")?.getAttribute("href")).toBe("/nba/players/123456");
  expect(view.queryByText(/private/)).toBeNull();
  expect(requests.filter(url => url.includes("/scores/data"))).toHaveLength(2);
  await act(async () => { fireEvent.click(view.getByText("Try again")); });
  expect(view.queryByText("Public Player")).toBeNull();
  expect(view.getByText("First Player").closest("a")?.getAttribute("href")).toBe("/players/primary");
});

it("ignores a late scoreboard when the visitor has already moved to another Eastern day", async () => {
  const { ScoreboardFallback } = await import("../src/components/ScoreboardFallback");
  const { scoreboardDay } = await import("../src/lib/espnScoreboard");
  const now = new Date("2026-12-22T21:00:00Z");
  setSystemTime(now);
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  const requests: string[] = [];
  globalThis.fetch = mock(async (url: string) => {
    if (url === "/api/ratings") return Response.json({}, {status:503});
    requests.push(url);
    return requests.length === 1 ? pending : Response.json({ events: [] });
  }) as unknown as typeof globalThis.fetch;
  const view = render(<MemoryRouter><ScoreboardFallback chooseDay /></MemoryRouter>);
  await act(async () => { fireEvent.click(view.getByText("Tomorrow")); });
  expect(requests).toEqual(["/scores/nba?dates=" + scoreboardDay(now), "/scores/nba?dates=" + scoreboardDay(now, 1)]);
  expect(view.getByText("ESPN lists no games for this date.")).toBeDefined();
  await act(async () => { resolve(Response.json({}, { status: 503 })); });
  expect(view.queryByText(/ESPN scores are unavailable/)).toBeNull();
  expect(view.getByText("Tomorrow").getAttribute("aria-pressed")).toBe("true");
});

it("preserves active public comparisons when a delayed model roster recovers", async () => {
  const { MatchupExplorer } = await import("../src/pages/MatchupExplorer");
  setSystemTime(Date.now() + 600_000); // expire the public directory from the prior test
  let recover!: (response: Response) => void;
  const pending = new Promise<Response>(done => { recover = done; });
  const requests: string[] = [];
  globalThis.fetch = mock(async (url: string) => {
    requests.push(url);
    if (url.includes("/api/players?")) return pending;
    if (url === "/api/defenders?id=876") return Response.json({
      id: "876", checked: new Date().toISOString(), season: "2026-27", unavailable: [], defenders: [],
    });
    const params = new URL(url, "https://test.invalid/").searchParams;
    const feed = params.get("feed");
    const data = feed === "directory"
      ? { players: [{ id: "876", name: "Sample Guard", position: "", jersey: "7" }] }
      : { splits: [{ label: "Regular Season", pts: "18.7" }], recent: [] };
    return Response.json({ feed, id: params.get("id") || "", checked: new Date().toISOString(), data });
  }) as unknown as typeof globalThis.fetch;
  const view = render(<MemoryRouter><MatchupExplorer /></MemoryRouter>);
  await act(async () => { await Bun.sleep(500); });
  await act(async () => { fireEvent.click(view.getAllByText("Sample Guard")[0]); });
  expect(view.getByText("18.7")).toBeDefined();
  await act(async () => { recover(Response.json({ data: [], pagination: { totalPages: 1 } })); });
  expect(view.getByText("18.7")).toBeDefined();
  expect(requests.filter(url => url.includes("/api/") && url.includes("876")))
    .toEqual(["/api/defenders?id=876"]);
  await act(async () => { fireEvent.click(view.getByText("Switch to head-to-head")); });
  expect(view.queryByText("18.7")).toBeNull();
  expect(view.getByText("Matchup Explorer")).toBeDefined();
});

it("resolves the verified display alias only for the exact NBA identity", () => {
  const row = Object.freeze({ firstName: "Bobby", lastName: "Portis Jr.", externalId: "nba_player_1626171" });
  expect(profileEspnId(row)).toBe("3064482");
  expect(profileEspnId({ ...row, espnId: null })).toBe("3064482");
  expect(playerPhotos(row)).toEqual({
    headshotUrl: "https://a.espncdn.com/i/headshots/nba/players/full/3064482.png",
    backupUrl: "https://cdn.nba.com/headshots/nba/latest/260x190/1626171.png",
  });
  expect(profileEspnId({ ...row, externalId: "nba_player_1626172" })).toBeUndefined();
  expect(profileEspnId({ ...row, lastName: "Portis Sr." })).toBeUndefined();
  expect(profileEspnId({ ...row, firstName: "Other" })).toBeUndefined();
  expect(profileEspnId({ ...row, directoryOnly: true })).toBeUndefined();
  expect(profileEspnId({ ...row, espnId: "3064482?" })).toBeUndefined();
  expect(profileEspnId({ ...row, espnId: "456" })).toBe("456");
});
