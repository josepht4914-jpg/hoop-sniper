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
  generatedAt:new Date(Date.now()-120000).toISOString(), observedAt:new Date(Date.now()-120000).toISOString(),
  playerId: "sample", gameDate: new Date(Date.now()+3600000).toISOString(), gameId: "sample", gameLabel: "DAL @ BOS",
  teamAbbr: "DAL", stat: "points", playerName: "Example Player",
  strengthTier: "moderate", edge: 1.5, bookLine: 21.5, modelMid: 23,
  side: "over", expertAgree: 1, expertDisagree: 0, modelLow: 19, modelHigh: 27,
  bookSource: "Test", score: 1.3, sharpAgreement: false,
};
const spread = {
  generatedAt:pick.generatedAt, observedAt:pick.observedAt, gameId: "away", gameDate: pick.gameDate, bookSource: "QA", gameLabel: "DAL @ BOS",
  market: "spread", bookLine: -5, modelValue: 1, edge: -4, score: 1.6, rationale: "Test", side: "away",
};
const errors = [];
try {
  for (const width of [320, 390, 768, 1024, 1061, 1440]) {
    const touch = width <= 768;
    const page = await browser.newPage({
      baseURL, viewport: { width, height: ({320:568,390:844,768:1024,1024:768})[width] ?? 900 },
      timezoneId: "America/Chicago", hasTouch: touch, isMobile: touch,
    });
    const activate = locator => touch ? locator.tap() : locator.click();
    assert.equal(await page.evaluate(() => navigator.maxTouchPoints > 0), touch);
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
    const opened = performance.now();
    await activate(page.getByText("Open game board"));
    try {
      await page.getByText("Example Player").waitFor();
    } catch (error) {
      console.error({width, url:page.url(), propCalls, errors, content:await page.locator("body").innerText()});
      throw error;
    }
    const playerMs = Math.round(performance.now() - opened);
    assert.equal(await page.locator(".dash-pick-edge").innerText(), "+1.5");
    await page.getByRole("alert").waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /No games|private diagnostic/);
    await checkLayout("partial");
    games = { json: { data: [game] } };
    await activate(page.getByText("Try again"));
    await page.locator(".dash-game-final").waitFor();
    assert.equal(propCalls, 1);
    assert.match(await page.locator(".dash-game-time").innerText(), /Dec 27/);
    assert.match(await page.locator(".dash-hero").innerText(), /1 final/);
    await checkLayout("final");
    if (width <= 768) {
      const links = page.locator("#lfg-nav-links");
      assert.equal(await links.isVisible(), false);
      await activate(page.getByLabel("Open navigation"));
      assert.equal(await links.isVisible(), true);
      await activate(page.getByLabel("Close navigation"));
    }
    await activate(page.getByText("View all games"));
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
    await page.getByRole("alert").filter({hasText:"player props"}).waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /No games|No player props|Example Player|FINAL/);
    games = { json: { data: [] } };
    props = { json: { data: [], gameBets: [] } };
    await activate(page.getByRole("alert").filter({hasText:"Game projections"}).getByText("Try again"));
    await activate(page.getByRole("alert").filter({hasText:"player props"}).getByText("Try again"));
    await page.getByRole("heading", { name: "No games listed" }).waitFor();
    await page.getByRole("heading", { name: "No player props listed" }).waitFor();
    await checkLayout("empty");
    // HTTP 200 alone cannot prove that the rows are safe for the board.
    // Neither a malformed row nor a failed refresh may become a cached empty slate.
    await page.evaluate(() => sessionStorage.clear());
    games = { json: { data: [{}] } };
    props = { json: { data: [{...pick, bookLine: null}], gameBets: [] } };
    await page.reload();
    const scheduleError = page.getByRole("alert").filter({ hasText:"Game projections" });
    const propError = page.getByRole("alert").filter({ hasText:"player props" });
    await scheduleError.waitFor();
    await propError.waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /Something broke|No games listed|No player props listed/);
    games = { json: { data: [{...game, homeScore:101, awayScore:101}, {...game, id:"zero", homeScore:0, awayScore:0}] } };
    await activate(scheduleError.getByText("Try again"));
    await page.locator(".dash-game-row").first().waitFor();
    assert.equal(await page.locator(".dash-game-final").count(), 0);
    assert.equal(await propError.isVisible(), true, "schedule recovery should not erase a prop error");
    await activate(page.getByText("View all games"));
    await page.locator(".lfg-game-card").first().waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /won by 0|FINAL/);

    // A healthy, empty snapshot should explain the price requirement.
    props = { json: { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0, _cached: true } };
    await page.evaluate(() => sessionStorage.clear());
    const beforeEmpty = propCalls;
    await page.goto("/best-bets");
    await page.getByText("No qualifying picks yet.", { exact: true }).waitFor();
    assert.match(await page.locator("main").innerText(), /verified sportsbook line/);
    assert.equal(await page.locator("main [role=alert]").count(), 0);
    assert.equal(propCalls - beforeEmpty, 1);
    await checkLayout("empty-best-bets");
    await page.evaluate(() => sessionStorage.clear());

    // Exercise both signs from the selected team's perspective, including a
    // real pick'em line, an under, and an old spread-derived moneyline row.
    props = { json: { data: [{...pick, gameDate:new Date(Date.now()-60000).toISOString()}], gameBets: [
      spread,
      {...spread, gameId:"home", side:"home", bookLine:0, modelValue:3, edge:3},
      {...spread, gameId:"favorite", bookLine:4, modelValue:-7, edge:-3},
      {...spread, gameId:"total", market:"total", side:"under", bookLine:224, modelValue:220, edge:-4},
      {...spread, gameId:"derived", market:"moneyline", bookLine:0.40, modelValue:0.49, edge:-0.09,
        rationale:"Model win probability vs spread-implied 40%"},
    ], totalQualifyingGames: 5 } };
    await page.goto("/best-bets");
    const line = id => page.locator('main a[href="/games/' + id + '"]');
    await line("away").waitFor();
    await page.getByRole("region",{name:"Archived picks"}).getByText("Example Player",{exact:true}).first().waitFor();
    assert.equal(await page.locator("main header").getByRole("button",{name:/Share/}).count(), 0);
    for (const [id, title, comparison] of [
      ["away", "DAL +5.0 SPREAD", "DAL margin -1.0 vs implied -5.0 · edge +4.0"],
      ["home", "BOS +0.0 SPREAD", "BOS margin +3.0 vs implied 0.0 · edge +3.0"],
      ["favorite", "DAL -4.0 SPREAD", "DAL margin +7.0 vs implied +4.0 · edge +3.0"],
      ["total", "UNDER 224.0 TOTAL", "model 220.0 vs 224.0 · edge +4.0"],
    ]) {
      const content = (await line(id).textContent()).replace(/\s+/g, " ");
      assert.ok(content.includes(title) && content.includes(comparison), content);
    }
    assert.equal(await line("derived").count(), 0);
    assert.doesNotMatch(await page.locator("main").innerText(), /moneyline|NaN|undefined|Showing 4 of 5/i);
    await checkLayout("game-lines");
    await page.evaluate(() => sessionStorage.clear());
    props = { json: {data: [], gameBets: [{...spread, bookLine:null}]} };
    await page.reload();
    const badLine = page.getByRole("alert").filter({hasText:"picks"});
    await badLine.waitFor();
    props = { json: {data: [], gameBets: [spread]} };
    await activate(badLine.getByText("Try again"));
    await line("away").waitFor();
    await page.route("**/scores/**", route => route.fulfill({ status:503, json:{} }));
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/players" || path === "/api/elo") return route.fulfill({json:{data:[]}});
      if (path === "/api/games/upcoming") return route.fulfill(games);
      if (path === "/api/games/best-bets") return route.fulfill(props);
      return route.fulfill({status:503, json:{}});
    });
    await activate(line("away"));
    await page.waitForURL("**/games/away");
    const toBets = page.locator('main a[href="/best-bets"]');
    await activate(toBets);
    await line("away").waitFor();
    const toggle = page.locator(".lfg-theme-toggle");
    const initial = await toggle.getAttribute("aria-label");
    await activate(toggle);
    assert.notEqual(await toggle.getAttribute("aria-label"), initial);
    const menu = page.getByRole("button", {name:"Open navigation"});
    if (width <= 1060) {
      await activate(menu);
      await page.keyboard.press("Escape");
      assert.ok(await menu.evaluate(el => el === document.activeElement));
    }
    const links = page.locator("#lfg-nav-links");
    for (const [label, path, heading] of [
      ["Dashboard", "/dashboard", "NBA game board"],
      ["Projections", "/projections", "Player projections"],
      ["Schedule", "/upcoming", "NBA schedule"],
      ["Players", "/players", "Players"],
      ["Matchups", "/matchups", /Matchup Explorer|Scorer vs. defender/],
      ["Team Elo", "/elo", "Elo ratings"],
      ["Best Bets", "/best-bets", "Today's Best Bets"],
      ["Accuracy", "/accuracy", "Forecast accuracy"],
    ]) {
      if (width <= 1060) await activate(menu);
      const link = links.getByRole("link", {name:label, exact:true});
      assert.equal(await link.getAttribute("href"),path);
      await activate(link);
      await page.getByRole("heading", {level:1,name:heading}).waitFor();
      assert.equal(new URL(page.url()).pathname, path);
      assert.equal(await links.locator('[aria-current="page"]').getAttribute("href"), path);
      if (width <= 1060) assert.equal(await links.isVisible(), false);
      await checkLayout("nav-" + path.slice(1));
    }
    await activate(page.getByRole("link", {name:"Hoop Sniper home"}));
    await page.locator(".lp-page").waitFor();
    assert.equal(new URL(page.url()).pathname, "/");
    await page.goBack();
    await page.getByRole("heading", {name:"Forecast accuracy"}).waitFor();
    await page.goForward();
    await page.locator(".lp-page").waitFor();
    await page.close();
    console.log('Game board, malformed rows, ties, spread signs and recovery passed at ' + width + 'px ' +
      (touch ? 'touch' : 'desktop') + ' (open to player ' + playerMs + 'ms)');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.httpServer.close();
}
