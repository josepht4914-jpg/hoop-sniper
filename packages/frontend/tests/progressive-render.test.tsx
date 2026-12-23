// Bun + jsdom. All HTTP requests are intercepted in this test.
import { afterAll, afterEach, expect, it, mock, setSystemTime } from "bun:test";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { UpcomingGamesPage } from "../src/pages/UpcomingGamesPage";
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
  globalThis.fetch = mock(async (url: string) => {
    if (url.includes("/games/upcoming")) return ++attempts === 1 ? pending : Response.json({ data: [] });
    ++fallbackCalls;
    return Response.json({ events: [] });
  }) as unknown as typeof globalThis.fetch;
  const view = render(<MemoryRouter><UpcomingGamesPage /></MemoryRouter>);
  expect(fallbackCalls).toBe(0);
  await act(async () => { await Bun.sleep(1260); });
  expect(fallbackCalls).toBe(1);
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.getByText("ESPN scoreboard")).toBeDefined();
  await act(async () => { resolve(Response.json({ error: true }, { status: 503 })); });
  expect(view.getByRole("alert")).toBeDefined();
  expect(fallbackCalls).toBe(1);
  await act(async () => { fireEvent.click(view.getByText("Try again")); });
  expect(attempts).toBe(2);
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
  await act(async () => { await Bun.sleep(1260); });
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
