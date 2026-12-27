// Run against the Vite production build. The only permitted network destination
// is the local preview server, and all basketball data comes from this fixture.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { preview } from "vite";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const checked = "2026-12-23T18:12:00.000Z";
const games = ["BOS", "DEN", "UTAH"].map((home, i) => ({
  id: String(8101 + i), home, away: ["ATL", "DAL", "MIA"][i],
  tip: new Date(Date.UTC(2026, 11, 23 - i, 1)).toISOString(),
  captured: new Date(Date.UTC(2026, 11, 23 - i, 0)).toISOString(),
  final: { away: 101 + i, home: 110 + i }, homeWin: 0.62, count: 2,
}));
const checks = ["points", "assists"].map(market => ({
  market, model: "Public v2", metric: "MAE", paired: false, observations: 3,
  games: 3, trainingGames: 3, trainingDays: 3, testGames: 0, windows: 0,
  baseline: null, challenger: null, bias: 1, candidate: 0, adjustment: 0, status: "collecting",
}));
const history = { season: "2026-27", started: games[2].captured, checked, stale: false, volatile: false, games };
function review(game) {
  const rows = checks.map(({ market, model }, i) => ({
    market, model, name: ["Lena Harbor", "Avery Lake"][i], team: game.away, captured: game.captured,
    predicted: i ? 6 : 21, actual: i ? 7 : 22, error: 1, result: "Projection",
  }));
  return { ...game, rows };
}
function box(game) {
  const team = side => ({
    id: side === "home" ? "1" : "2", code: game[side], name: game[side],
    score: game.final[side], periods: [], players: [],
  });
  return { feed: "game", id: game.id, checked, data: {
    id: game.id, date: game.tip, scheduled: false, live: false, started: true, status: "Final",
    home: team("home"), away: team("away"),
  } };
}

async function exercise(page, touch) {
  const [first, slow, last] = games;
  const origin = new URL(baseURL).origin;
  const errors = [];
  const details = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  page.setDefaultTimeout(6500);
  page.on("pageerror", error => errors.push(error.message));
  // Freeze Date only. Browser rendering and network event delivery proceed normally.
  await page.clock.setFixedTime(new Date(checked));
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname + url.search;
    if (!/^\/(api|scores)\//.test(path)) return route.continue();
    if (request.method() !== "GET" || request.headers()["x-admin-token"]) errors.push("Unexpected request " + path);
    if (path === "/api/accuracy") return route.fulfill({ json: history });
    if (path === "/api/reviews") return route.fulfill({ json: { ...history, checks, history: [] } });
    if (path === "/api/slate") return route.fulfill({ json: { updatedAt: checked, games: [] } });
    for (const game of games) {
      if (path === "/scores/data?feed=game&id=" + game.id) return route.fulfill({ json: box(game) });
      if (path === "/api/reviews?game=" + game.id) {
        details.push(game.id);
        if (game === slow) await pending;
        return route.fulfill({ json: review(game) });
      }
    }
    errors.push("Unexpected fixture URL " + path);
    return route.fulfill({ status: 503, json: {} });
  });

  const main = page.getByRole("main");
  const link = name => main.getByRole("link", { name, exact: true });
  const activate = locator => touch ? locator.tap() : locator.click();
  const chooser = main.getByLabel("Choose game");
  const player = main.getByLabel("Find a player");
  const market = main.getByLabel("Forecast type");
  const calibration = main.getByLabel("Filter calibration checks");
  const pathIs = path => assert.equal(page.url(), origin + path);
  const gamePath = game => "/intelligence?game=" + game.id;
  const score = game => main.getByRole("heading", {
    name: game.away + " " + game.final.away + " at " + game.home + " " + game.final.home, exact: true,
  });
  async function expectGame(game, query = "", type = "") {
    await score(game).waitFor();
    pathIs(gamePath(game));
    assert.equal(await chooser.inputValue(), game.id);
    assert.equal(await player.inputValue(), query);
    assert.equal(await market.inputValue(), type);
    assert.equal(await link("Game details →").getAttribute("href"), "/nba/games/" + game.id);
    assert.equal(await main.locator("summary.mr-grid").count(), query || type ? 1 : 2);
  }
  async function expectCalibration(filter) {
    await calibration.waitFor();
    pathIs(gamePath(last) + "&view=calibration");
    assert.equal(await calibration.inputValue(), filter);
    const table = main.getByRole("table", { name: "Calibration tests by forecast and model" });
    assert.equal(await table.locator("tbody tr").count(), filter ? 1 : 2);
    if (filter) assert.match(await table.innerText(), /Assists/);
    assert.equal(await chooser.count(), 0);
  }
  try {
    await page.goto("/accuracy");
    await main.getByLabel("Accuracy window").selectOption("30");
    const opening = main.getByRole("article").filter({ has: page.getByRole("link", { name: "ATL at BOS" }) });
    await activate(opening.getByRole("link", { name: "Review forecast" }));
    await expectGame(first);
    await player.fill("Harbor");
    await market.selectOption("points");
    await expectGame(first, "Harbor", "points");

    // Guarantee response order independently of CPU speed. The middle selection
    // is a real history entry even though the visitor never waited for its data.
    const [older] = await Promise.all([
      page.waitForRequest(r => r.url() === origin + "/api/reviews?game=" + slow.id),
      chooser.selectOption(slow.id),
    ]);
    pathIs(gamePath(slow));
    assert.equal(await score(first).count(), 0);
    await chooser.selectOption(last.id);
    await expectGame(last);
    await player.fill("Lake");
    await market.selectOption("assists");
    const delivered = page.waitForEvent("requestfinished", r => r === older);
    release();
    await delivered;
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await score(slow).count(), 0);
    await expectGame(last, "Lake", "assists");
    await page.goBack();
    await expectGame(slow);
    await page.goBack();
    await expectGame(first, "Harbor", "points");
    await page.goForward();
    await expectGame(slow);
    await page.goForward();
    await expectGame(last, "Lake", "assists");

    const beforeTab = details.length;
    if (touch) {
      await activate(link("Calibration"));
    } else {
      await link("Game review").focus();
      await page.keyboard.press("Tab");
      assert.ok(await link("Calibration").evaluate(el => {
        const style = getComputedStyle(el);
        return el === document.activeElement && el.matches(":focus-visible") &&
          style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2;
      }), "Tab should visibly focus Calibration");
      await page.keyboard.press("Enter");
    }
    await calibration.selectOption("assists");
    await expectCalibration("assists");
    assert.equal(details.length, beforeTab, "Calibration should not fetch an individual game");

    // Same URL as the earlier filtered review, different browser entry.
    await activate(link("Game review"));
    await expectGame(last);
    await activate(link("Game details →"));
    await main.getByRole("heading", { name: "MIA at UTAH", exact: true }).waitFor();
    await activate(link("← Game review"));
    await expectGame(last);
    await page.goBack();
    await expectCalibration("assists");
    await page.goBack();
    await expectGame(last, "Lake", "assists");
    await page.goForward();
    await expectCalibration("assists");

    // The custom return link skips all four query-only review entries.
    await activate(link("← Forecast accuracy"));
    await main.getByLabel("Accuracy window").waitFor();
    pathIs("/accuracy");
    assert.equal(await main.getByLabel("Accuracy window").inputValue(), "30");
    await page.goForward();
    await expectGame(first, "Harbor", "points");
    await page.goForward();
    await expectGame(slow);
    await page.goForward();
    await expectGame(last, "Lake", "assists");
    await page.goForward();
    await expectCalibration("assists");

    // Reload keeps the explicitly linked game and tab, but no previous search
    // or trusted in-app parent. Direct game details must use the schedule.
    const beforeReload = details.length;
    await page.reload();
    await expectCalibration("");
    assert.equal(details.length, beforeReload);
    assert.equal(await link("Game review").getAttribute("href"), gamePath(last));
    await activate(link("Game review"));
    await expectGame(last);
    await activate(link("Game details →"));
    await link("← Game review").waitFor();
    await page.reload();
    await main.getByRole("heading", { name: "MIA at UTAH", exact: true }).waitFor();
    pathIs("/nba/games/" + last.id);
    assert.equal(await link("← NBA schedule").getAttribute("href"), "/upcoming");
    assert.deepEqual(errors, []);
  } finally {
    release();
  }
}

const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4306 },
});
const baseURL = server.resolvedUrls.local[0];
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  for (const [width, height, touch] of [[390, 844, true], [1061, 800, false]]) {
    const page = await browser.newPage({
      baseURL, viewport: { width, height }, isMobile: touch, hasTouch: touch,
      timezoneId: "America/New_York", serviceWorkers: "block",
    });
    await exercise(page, touch);
    await page.close();
    console.log("Reordered reviews, per-entry filters, return depth and reload passed at " + width + "px");
  }
} finally {
  await browser?.close();
  server.httpServer.close();
}
