import { afterAll, afterEach, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Link, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { BackLink, NavigationHistory, useViewState } from "../src/components/NavigationHistory";

const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://test.invalid/" });
const old = { window: globalThis.window, document: globalThis.document };
dom.window.scrollTo = () => {};
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
afterEach(cleanup);
afterAll(() => {
  dom.window.close();
  Object.assign(globalThis, old);
});

// Deliberately reuse a mounted component across location changes.
function Board() {
  const location = useLocation();
  const navigate = useNavigate();
  const [filter, setFilter] = useViewState("filter", 0);
  return <>
    <output>{location.pathname + location.search} · {filter}</output>
    <button onClick={() => setFilter(n => n + 1)}>Change filter</button>
    <Link to="/intelligence?game=1">Review</Link>
    <Link to="/intelligence?game=2">Next game</Link>
    <Link to="/nba/games/2">Details</Link>
    <BackLink to="/upcoming">Schedule</BackLink>
    <button onClick={() => navigate(-1)}>Browser back</button>
    <button onClick={() => navigate(1)}>Browser forward</button>
  </>;
}
function mount(url: string) {
  const view = render(<MemoryRouter initialEntries={[url]}>
    <NavigationHistory><Board /></NavigationHistory>
  </MemoryRouter>);
  return {
    click: (label: string) => fireEvent.click(view.getByText(label)),
    current: () => view.getByRole("status").textContent,
    href: (label: string) => view.getByText(label).getAttribute("href"),
  };
}

it("keeps query changes as distinct browser entries and returns to the original filtered list", () => {
  const { click, current, href } = mount("/accuracy");
  click("Change filter");
  click("Review");
  click("Change filter");
  click("Change filter");
  click("Next game");
  expect(current()).toBe("/intelligence?game=2 · 0");
  click("Details");
  expect(href("← Game review")).toBe("/intelligence?game=2");
  click("← Game review");
  click("Browser back");
  expect(current()).toBe("/intelligence?game=1 · 2");
  click("Browser forward");
  expect(current()).toBe("/intelligence?game=2 · 0");
  click("← Forecast accuracy");
  expect(current()).toBe("/accuracy · 1");
  click("Browser forward");
  expect(current()).toBe("/intelligence?game=1 · 2");
});

it("keeps the safe fallback on a direct visit without an observed parent", () => {
  const { click, current, href } = mount("/nba/games/2");
  expect(href("Schedule")).toBe("/upcoming");
  click("Schedule");
  expect(current()).toBe("/upcoming · 0");
});
