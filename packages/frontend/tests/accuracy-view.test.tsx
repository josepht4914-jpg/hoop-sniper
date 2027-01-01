import { afterAll, afterEach, expect, it, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AccuracyPage } from "../src/pages/AccuracyPage";
import { AdminPage } from "../src/pages/AdminPage";

const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://test.invalid/" });
const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
afterEach(() => {
  cleanup();
  globalThis.fetch = saved.fetch;
});
afterAll(() => {
  dom.window.close();
  Object.assign(globalThis, saved);
});

it("recovers from a feed outage, switches records and opens the private gate without sending a token", async () => {
  const requests: string[] = [];
  const when = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const savedAt = when(-8);
  const history = {
    season: "2026-27", started: savedAt, checked: when(0), stale: false, volatile: false,
    games: [{
      id: "156", tip: when(-7), captured: savedAt, home: "BOS", away: "NY", homeWin: .7,
      final: { home: 110, away: 106 },
      experimental: { book: "Example", margin: 6, homeLine: -4, homeWin: .7, observed: savedAt, captured: savedAt },
    }],
  };
  globalThis.fetch = mock(async (url: string, init: RequestInit) => {
    requests.push(url);
    expect(init.credentials).toBe("omit");
    expect(init.headers).toBeUndefined();
    return requests.length === 1 ? Response.json({}, { status: 503 }) : Response.json(history);
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/accuracy"]}>
      <Routes>
        <Route path="/accuracy" element={<AccuracyPage />} />
        <Route path="/admin" element={<AdminPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  expect(view.getByRole("alert").textContent).toContain("unavailable");
  await act(async () => { fireEvent.click(view.getByText("Try again")); });
  expect(view.getByText("100.0%")).toBeDefined();
  expect(view.getByText("Won")).toBeDefined();
  fireEvent.click(view.getByRole("button", { name: /Elo spread/ }));
  expect(view.getByText("Push")).toBeDefined();
  expect(view.getByText("BOS -4")).toBeDefined();
  expect(view.queryByText(/hit-rate interval/)).toBeNull();
  expect(view.getByText("Elo 2.00 pts")).toBeDefined();
  expect(view.getByText("Sportsbook 0.00 pts")).toBeDefined();
  fireEvent.click(view.getByRole("button", { name: /Best Bets spread/ }));
  expect(view.queryByRole("region", { name: "Elo spread comparison" })).toBeNull();
  expect(view.getByText("No verified picks in this window.")).toBeDefined();
  fireEvent.change(view.getByLabelText("Accuracy window"), { target: { value: "7" } });
  expect(view.getByText("Best Bets spread history")).toBeDefined();
  fireEvent.click(view.getByText("Private results"));
  expect(view.getByLabelText("Admin token")).toBeDefined();
  expect(requests).toEqual(["/api/accuracy", "/api/accuracy"]);
});

it("updates both spread measures from the selected window without a new request", async () => {
  const when = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const game = (id: string, age: number, home: number) => {
    const captured = when(age + 0.1);
    return {
      id, tip: when(age), captured, home: "BOS", away: "NY", homeWin: .7,
      final: { home, away: 100 },
      experimental: { book: "Example", margin: 6, homeLine: -4, homeWin: .7, observed: captured, captured },
    };
  };
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls++;
    return Response.json({
      season: "2026-27", started: when(11), checked: when(0), stale: false, volatile: false,
      games: [game("156", 1, 106), game("157", 10, 102)],
    });
  }) as unknown as typeof fetch;
  const view = render(<MemoryRouter><AccuracyPage /></MemoryRouter>);
  await act(async () => {});
  expect(view.queryByRole("region", { name: "Elo spread comparison" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: /Elo spread/ }));
  expect(view.getByText("9.5%–90.5%")).toBeDefined();
  expect(view.getByText("Elo 2.00 pts")).toBeDefined();
  expect(view.getByText(/Mean absolute error on 2 games/)).toBeDefined();
  fireEvent.change(view.getByLabelText("Accuracy window"), { target: { value: "7" } });
  expect(view.getByText("20.7%–100.0%")).toBeDefined();
  expect(view.getByText("Elo 0.00 pts")).toBeDefined();
  expect(view.getByText("Sportsbook 2.00 pts")).toBeDefined();
  expect(view.getByText(/Mean absolute error on 1 game /)).toBeDefined();
  expect(calls).toBe(1);
});
