// Run after npm run build with Playwright installed. For a system Chrome,
// set CHROME_PATH to the executable. All game data is intercepted locally.
import assert from "node:assert/strict";
import { preview } from "vite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4291 },
});
const baseURL = server.resolvedUrls.local[0];
const game = {
  id: "sample", date: "2026-12-28T02:00:00Z", isFinal: true,
  homeTeam: { id: "bos", name: "Celtics", abbreviation: "BOS" },
  awayTeam: { id: "dal", name: "Mavericks", abbreviation: "DAL" },
  homeScore: 120, awayScore: 119, hasAnalysis: false
};
const pick = {
  playerId: "sample", gameId: "sample", gameLabel: "DAL @ BOS",
  teamAbbr: "DAL", stat: "points", playerName: "Example Player",
  strengthTier: "moderate", edge: 1.5, bookLine: 21.5, modelMid: 23,
  side: "over", expertAgree: 1, expertDisagree: 0,
};
const errors = [];
try {
  for (const width of [320, 390, 768, 1024, 1440]) {
    const page = await browser.newPage({ baseURL, viewport: { width, height: 900 }, timeZoneId: "America/Chicago" });
    page.on("pageerror", error => errors.push(error));
    page.setDefaultTimeout(5000);
    let games = { status: 503, json: { error: "private diagnostic details" } };
    let props = { json: { data: [pick], gameBets: [] } };
    let propCalls = 0;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/scores/nba") return route.fulfill({ json: { events: [] } });
      if (url.pathname === "/api/games/upcoming") return route.fulfill(games);
      if (url.pathname === "/api/games/best-bets") {
        propCalls++;
        return route.fulfill(props);
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
      return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
    });
    async function checkLayout(view) {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.equal(overflow, 0, view + " overflow at " + width);
      if (process.env.QA_SHOTS && [390, 1440].includes(width)) {
        await page.screenshot({ path: process.env.QA_SHOTS + "/" + view + width + ".png", fullPage: true });
      }
    }
    await page.goto("/");
    await page.locator("output").waitFor();
    assert.match(await page.locator("output").innerText(), /5 of 10/);
    await checkLayout("landing");
    await page.getByRole("slider").press("End");
    assert.match(await page.locator("output").innerText(), /0 of 10/);
    await page.getByRole("slider").press("Home");
    assert.match(await page.locator("output").innerText(), /10 of 10/);
    await page.getByText("Open game board").click();
    await page.getByText("Example Player").waitFor();
    await page.getByRole("alert").waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /No games|private diagnostic/);
    await checkLayout("partial");
    games = { json: { data: [game] } };
    await page.getByText("Try again").click();
    await page.locator(".dash-game-final").waitFor();
    assert.equal(propCalls, 1);
    assert.match(await page.locator(".dash-game-time").innerText(), /Dec 27/);
    assert.match(await page.locator(".dash-hero").innerText(), /1 final/);
    await checkLayout("final");
    if (width <= 768) {
      const links = page.locator("#lfg-nav-links");
      assert.equal(await links.isVisible(), false);
      await page.getByLabel("Open navigation").click();
      assert.equal(await links.isVisible(), true);
      await page.getByLabel("Close navigation").click();
    }
    await page.getByText("View all games").click();
    await page.locator(".lfg-game-card").waitFor();
    await checkLayout("schedule");
    await page.evaluate(() => {
      for (const key of Object.keys(sessionStorage)) {
        if (!key.includes("hoopsniper.api.cache:")) continue;
        const item = JSON.parse(sessionStorage.getItem(key));
        sessionStorage.setItem(key, JSON.stringify({ ...item, expiresAt: 1 }));
      }
    });
    games = { json: { data: null } };
    props = { status: 500, json: { error: true } };
    await page.goto("/dashboard");
    await page.getByRole("alert").nth(1).waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /No games|No player props|Example Player|FINAL/);
    games = { json: { data: [] } };
    props = { json: { data: [], gameBets: [] } };
    await page.getByText("Try again").first().click();
    await page.getByText("Try again").click();
    await page.getByRole("heading", { name: "No games listed" }).waitFor();
    await page.getByRole("heading", { name: "No player props listed" }).waitFor();
    await checkLayout("empty");
    await page.close();
    console.log("Game board checks passed at " + width + "px");
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.httpServer.close();
}
