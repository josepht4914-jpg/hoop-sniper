import { afterAll, afterEach, expect, it, mock, setSystemTime } from "bun:test";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { LandingPage } from "../src/pages/LandingPage";

const dom = new JSDOM("<!DOCTYPE html><body></body>", {
  url: "https://test.invalid/", pretendToBeVisual: true,
});
const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
afterEach(() => {
  cleanup();
  setSystemTime();
  globalThis.fetch = saved.fetch;
});
afterAll(() => {
  dom.window.close();
  Object.assign(globalThis, saved);
});

async function mount(checked: string, scheduled = true) {
  setSystemTime(new Date(checked));
  const tip = "2026-12-25T20:00:00Z";
  const games = [
    { id: "192", away: "NY", home: "BOS", tip },
    { id: "193", away: "DEN", home: "PHX", tip: "2026-12-25T23:00:00Z" },
  ];
  const rows = Array.from({ length: 30 }, (_, i) => ({
    teamId: String(i + 1), teamName: "Test", abbreviation: ["NY", "BOS", "DEN", "PHX"][i] ?? "AAA", wins: 9, losses: 6,
    rating: 1505, trend5: 2, gamesPlayed: 15,
  }));
  globalThis.fetch = mock(async (url: string) => {
    if (url === "/api/ratings") return Response.json({
      season: "2026-27", stale: false, checked, rows,
      forecasts: games.map((g, i) => ({ ...g, homeWin: .613, neutral: false,
        tip: i ? "2026-12-25T23:30:00Z" : g.tip })),
    });
    if (url === "/api/slate") return Response.json({
      updatedAt: checked,
      games: games.map(g => ({ ...g, generatedAt: "2026-12-25T11:00:00Z", phase: "preview",
        source: "public", players: [{ name: "Test player", team: g.home, pts: 15, reb: 4, ast: 1 }] })),
    });
    if (!url.startsWith("/scores/nba?dates=")) throw new Error(url);
    return Response.json({ events: games.map(g => ({
      id: g.id, date: g.tip,
      competitions: [{ competitors: ["home", "away"].map(side => ({
        homeAway: side, team: { abbreviation: side === "home" ? g.home : g.away },
      })) }],
      status: { type: scheduled ? { state: "pre", name: "STATUS_SCHEDULED" }
        : { state: "pre", name: "STATUS_POSTPONED", shortDetail: "Postponed ET" } },
    })) });
  }) as unknown as typeof fetch;
  const view = render(<MemoryRouter><LandingPage /></MemoryRouter>);
  await act(async () => {});
  return view;
}

it("requires matching sides and tip, and opens the selected matchup", async () => {
  const view = await mount("2026-12-25T18:00:00Z");
  expect(view.getByText("61%").getAttribute("aria-label")).toContain("BOS");
  expect(view.getByText("39%").getAttribute("aria-label")).toContain("NY");
  expect(view.getByText("pregame Elo win chances")).toBeDefined();
  // The second fixture has a mismatched tip. Only the first row gets a chart and records.
  expect(view.container.querySelectorAll(".lp-balance")).toHaveLength(1);
  expect(view.getAllByText("9–6")).toHaveLength(2);
  expect(view.getByText("Open game board").closest(".lp-dateline")).not.toBeNull();
  const selected = () => view.container.querySelector(".forecast-selected");
  expect(selected()?.textContent).toBe("15.0");
  fireEvent.click(view.getByRole("button", { name: "Sort by rebounds" }));
  expect(selected()?.textContent).toBe("4.0");
  expect(selected()?.querySelector(".forecast-meter")?.getAttribute("aria-hidden")).toBe("true");
  expect(view.getByText("Accuracy").getAttribute("href")).toBe("/accuracy");
  fireEvent.click(view.getByRole("button", { name: /DEN.*PHX/ }));
  expect(view.getByText("Full matchup").getAttribute("href")).toBe("/projections?game=193");
});

it("omits the legend for postponed games regardless of the status text", async () => {
  const view = await mount("2026-12-25T19:00:00Z", false);
  expect(view.getAllByText("Postponed ET")).toHaveLength(2);
  expect(view.queryByText("61%")).toBeNull();
  expect(view.container.querySelector(".lp-balance, .lp-record-line")).toBeNull();
  expect(view.queryByText("pregame Elo win chances")).toBeNull();
});

it("omits pregame odds at tip even if the scoreboard has not yet updated", async () => {
  const view = await mount("2026-12-25T20:00:00Z");
  expect(view.getByText("3:00 PM ET")).toBeDefined();
  expect(view.queryByText("61%")).toBeNull();
  expect(view.container.querySelector(".lp-balance, .lp-record-line")).toBeNull();
  expect(view.queryByText("pregame Elo win chances")).toBeNull();
});
