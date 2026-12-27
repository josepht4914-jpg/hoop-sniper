// Exercise review, calibration and browser history against an isolated fixture.
import assert from "node:assert/strict";
import { preview } from "vite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4296 },
});
const baseURL = server.resolvedUrls.local[0];
const now = Date.now(),
  iso = (hours) => new Date(now + hours * 3600000).toISOString();
const game = {
  id: "101",
  home: "UTAH",
  away: "BOS",
  tip: iso(-6),
  final: { home: 111, away: 110 },
  homeWin: 0.6,
  captured: iso(-8),
  count: 2,
  experimental: { homeLine: -3, margin: 4, homeWin: 0.6, book: "Example", observed: iso(-8), captured: iso(-8) },
};
const player = {
  market: "points",
  model: "Public v2",
  captured: iso(-8),
  team: "BOS",
  name: "Alex Sample-Smith",
  predicted: 21,
  actual: 20,
  error: -1,
  result: "Projection",
};
const checks = ["winner", "margin"].map((market, i) => ({
  market,
  model: "Season Elo v1",
  metric: i ? "MAE" : "Brier",
  games: 8,
  observations: 8,
  trainingGames: 8,
  trainingDays: 1,
  windows: 0,
  paired: false,
  testGames: 0,
  status: "collecting",
  baseline: null,
  challenger: null,
  bias: i ? 1.25 : -0.025,
  candidate: 0,
  adjustment: 0,
}));
const results = ["testing", "validated", "rejected"].map((status, i) => ({
  ...checks[1],
  status,
  model: "Trial " + i,
  games: 250,
  trainingGames: 100,
  trainingDays: 20,
  windows: i ? 3 : 1,
  testGames: i ? 150 : 50,
  baseline: 10,
  challenger: 9.5,
  candidate: 1,
  adjustment: i === 1 ? 1 : 0,
}));
const history = { season: "2026-27", checked: iso(0), started: iso(-10), games: [game] };
const index = {
  ...history,
  checks,
  games: [game, { ...game, id: "102", home: "DEN" }],
  history: checks.map((c) => ({ ...c, at: iso(-1) })),
};
const errors = [];
try {
  for (const width of [320, 390, 768, 1061, 1440]) {
    const touch = width <= 768;
    const page = await browser.newPage({ baseURL, viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch });
    page.setDefaultTimeout(5000);
    page.on("pageerror", (e) => errors.push(e.message));
    const activate = (locator) => (touch ? locator.tap() : locator.click());
    const link = (name) => page.getByRole("link", { name, exact: true });
    const main = page.locator("main");
    let payload = index,
      detailCalls = 0,
      fail = false;
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(baseURL).origin) return route.abort();
      if (url.pathname === "/api/accuracy")
        return route.fulfill({
          json: {
            ...history,
            games: [game, { ...game, id: "103", tip: iso(6), final: undefined }],
          },
        });
      if (url.pathname === "/api/reviews") {
        const id = url.searchParams.get("game");
        if (!id) return route.fulfill({ json: payload });
        detailCalls++;
        if (fail) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          json: {
            ...index.games.find((g) => g.id === id),
            rows: [
              {
                market: "winner",
                model: "Season Elo v1",
                captured: iso(-8),
                predicted: 0.6,
                result: "Won",
                pick: "home",
                loss: 0.16,
              },
              player,
              { ...player, previous: true, captured: iso(-10), predicted: 18, error: 2 },
            ],
          },
        });
      }
      if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/scores/"))
        return route.fulfill({ status: 503, json: {} });
      return route.continue();
    });
    async function layout(label) {
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        0,
        label + " at " + width,
      );
      assert.doesNotMatch(await main.innerText(), /undefined|NaN|went wrong|Invalid Date/i);
      if (process.env.QA_SHOTS && [320, 390, 1440].includes(width))
        await page.screenshot({
          path: process.env.QA_SHOTS + "/review-" + label + "-" + width + ".png",
          fullPage: true,
          animations: "disabled",
        });
    }
    await page.goto("/accuracy");
    const window = page.getByLabel("Accuracy window");
    await window.waitFor();
    assert.equal(await main.locator(".acc-lines article").count(), 2);
    await window.selectOption("7");
    assert.equal(await main.locator(".acc-lines article").count(), 1);
    await activate(page.getByRole("button", { name: /Elo spread/ }));
    await main.getByText("Elo spread history").waitFor();
    await layout("accuracy");
    await activate(link("Calibration"));
    await main.getByText("Still collecting games").waitFor();
    assert.equal(detailCalls, 0);
    assert.match(await main.innerText(), /2.50 percentage points too high/);
    assert.match(await main.innerText(), /1.25 pts too low/);
    assert.equal(await main.getByText("8 of 100 games").count(), 2);
    assert.equal(await main.getByText("1 of 14 dates").count(), 2);
    assert.equal(await main.getByText("Needs 92 more games and 13 more dates").count(), 2);
    await main.getByText("Live picks stay the same.").waitFor();
    await layout("collecting");
    await activate(page.getByRole("button", { name: /Switch to light mode/ }));
    await page.getByLabel("Filter calibration checks").selectOption("winner");
    assert.equal(await main.locator("tbody tr").count(), 1);
    for (const item of ["How to read these numbers", "How a trial passes", "Recent decisions (1)"]) {
      const summary = main.getByText(item, { exact: true });
      await summary.focus();
      await summary.press("Enter");
      assert.equal(await summary.evaluate((e) => e.parentElement.open), true);
    }
    await layout("explained");
    await page.goBack();
    await main.getByText("Elo spread history").waitFor();
    assert.equal(await window.inputValue(), "7");
    await page.goForward();
    await main.getByText("Still collecting games").waitFor();
    assert.equal(await page.getByLabel("Filter calibration checks").inputValue(), "winner");
    await page.goBack();
    await activate(link("Review forecast"));
    await page.locator(".mr-score").waitFor();
    assert.equal(new URL(page.url()).search, "?game=101");
    await page.getByLabel("Find a player").fill("Alex");
    await page.getByLabel("Forecast type").selectOption("points");
    await page.getByLabel(/Include earlier/).check();
    assert.equal(await main.locator("summary.mr-grid").count(), 2);
    await activate(main.locator("summary.mr-grid").first());
    await layout("game");
    await activate(main.getByRole("link", { name: /Game details/ }));
    await page.waitForURL("**/nba/games/101");
    await page.goBack();
    await page.locator(".mr-score").waitFor();
    assert.equal(await page.getByLabel("Find a player").inputValue(), "Alex");
    assert.equal(await page.getByLabel("Forecast type").inputValue(), "points");
    assert.equal(await page.getByLabel(/Include earlier/).isChecked(), true);
    fail = true;
    await page.getByLabel("Choose game").selectOption("102");
    await main.getByText(/Game review unavailable/).waitFor();
    assert.equal(await main.locator(".mr-score").count(), 0);
    fail = false;
    await activate(main.getByRole("button", { name: "Retry" }));
    await page.locator(".mr-score").getByText(/DEN/).waitFor();
    await page.goBack();
    await page.locator(".mr-score").getByText(/UTAH/).waitFor();
    await page.goto("/intelligence?game=999");
    await main.getByText(/no saved review/).waitFor();
    assert.equal(await main.locator(".mr-score").count(), 0);
    payload = { ...index, checks: [null] };
    await page.goto("/intelligence?view=calibration");
    await main.getByText(/Forecast history is unavailable/).waitFor();
    payload = { ...index, stale: true, volatile: true, checks: results };
    await activate(main.getByRole("button", { name: "Retry" }));
    await main.getByText("Passed", { exact: true }).waitFor();
    await main.getByText("Rejected", { exact: true }).waitFor();
    assert.equal(await main.getByRole("alert").count(), 2);
    await main.getByText("Review only +1.00 pts", { exact: true }).waitFor();
    await layout("decisions");

    // Meeting just one threshold must not imply that a trial has started.
    payload = { ...index, checks: [
      { ...checks[0], games: 104, trainingGames: 104, trainingDays: 13 },
      { ...checks[1], games: 99, trainingGames: 99, trainingDays: 15 },
    ] };
    await page.reload();
    await main.getByText("Needs 1 more date", { exact: true }).waitFor();
    await main.getByText("Needs 1 more game", { exact: true }).waitFor();
    assert.equal(await main.getByRole("columnheader", { name: "Decision" }).count(), 0);
    await layout("minimum dates");

    payload = { ...index, checks: [{ ...checks[0], trainingDays: undefined }, results[1]] };
    await page.reload();
    await main.getByText("14 dates required").waitFor();
    await main.getByText("Needs 92 more games", { exact: true }).waitFor();
    await main.getByText("Passed", { exact: true }).waitFor();
    await page.getByLabel("Filter calibration checks").selectOption("winner");
    await main.getByText("Still collecting games").waitFor();
    assert.equal(await main.getByText("Passed", { exact: true }).count(), 0);
    await layout("mixed progress");
    await page.close();
    console.log("Review, filters, Back/Forward, recovery and calibration passed at " + width);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.httpServer.close();
}
