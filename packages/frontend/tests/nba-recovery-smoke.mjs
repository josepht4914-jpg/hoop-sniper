// Run after npm run build. Vite serves the real NBA handlers. Both the
// unavailable model and the upstream ESPN responses are intercepted.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { preview } from "vite";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4298 },
});
const baseURL = server.resolvedUrls.local[0];
const originalFetch = globalThis.fetch;
const errors = [];
const date = new Date().toISOString();
const teams = [
  { id: "1", abbreviation: "ATL", displayName: "Atlanta Hawks" },
  { id: "2", abbreviation: "BOS", displayName: "Boston Celtics" },
];
const items = [
  { id: "111", displayName: "Alex Sample", active: true, jersey: "0" },
  { id: "112", displayName: "Sam Example", active: true, jersey: "22" },
];
const competitors = teams.map((team, i) => ({
  team, homeAway: i ? "home" : "away", score: i ? "101" : "92",
  record: [{ type: "total", displayValue: "6-6" }],
}));
const status = { type: { name: "STATUS_FINAL", state: "post", completed: true, shortDetail: "Final" } };
const event = { id: "901", date, competitions: [{ competitors }], status };
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  const path = url.pathname;
  if (options.headers || options.redirect !== "error") errors.push("Unexpected upstream options");
  if (path.endsWith("/athletes")) return Response.json({ items, count: 2, pageCount: 1 });
  if (path.endsWith("/teams")) return Response.json({ sports: [{ leagues: [{ teams: teams.map(team => ({team})) }] }] });
  if (path.endsWith("/standings")) return Response.json({
    children: [{ isConference: true, name: "Eastern Conference", standings: {
      entries: teams.map(team => ({team, stats: [{ name: "wins", displayValue: "6" }, { name: "losses", displayValue: "6" }]})),
    } }],
  });
  if (path.endsWith("/teams/2/roster")) return Response.json({ team: teams[1], athletes: items });
  if (path.endsWith("/overview")) return Response.json({
    statistics: { labels: ["GP", "PTS"], splits: [{ displayName: "Regular Season", stats: ["13", "18.5"] }] },
    gameLog: {
      statistics: [{ displayName: "totals", labels: ["PTS"], events: [{ eventId: "901", stats: ["14"] }] }],
      events: { "901": { id: "901", gameDate: date, opponent: teams[0], gameResult: "W", atVs: "vs" } },
    },
  });
  if (path.endsWith("/scoreboard")) return Response.json({ events: [event] });
  if (path.endsWith("/summary")) {
    const id = url.searchParams.get("event");
    const gameStatus = id === "902" ? { type:{ name: "STATUS_SCHEDULED", state: "pre" } } : status;
    return Response.json({
      header: { id, competitions: [{ id, date, status: gameStatus, competitors }] },
      boxscore: { players: [{ team: teams[1], statistics: [{
        labels: ["PTS"], athletes: [{ athlete: items[0], stats: ["14"] }],
      }] }] },
    });
  }
  errors.push("Unexpected provider path " + path);
  return Response.json({}, {status: 503});
};

try {
  for (const width of [320, 390, 768, 1024, 1440]) {
    const touch = width <= 768;
    const height = ({320:568, 390:844, 768:1024, 1024:768})[width] ?? 900;
    const page = await browser.newPage({ baseURL, viewport: { width, height },
      timezoneId: "America/Denver", isMobile: touch, hasTouch: touch });
    const activate = locator => touch ? locator.tap() : locator.click();
    assert.equal(await page.evaluate(() => navigator.maxTouchPoints > 0), touch);
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => errors.push(error.message));
    const requests = [];
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/")) {
        requests.push(url.pathname + url.search);
        return route.fulfill({status: 503, json: { error: "private diagnostic" }});
      }
      if (url.pathname.startsWith("/scores/") && request.headers()["x-admin-token"]) errors.push("Credential leaked");
      return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
    });
    async function layout(label) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label + " overflow at " + width);
      assert.doesNotMatch(await page.locator("main").innerText(), /private diagnostic|NaN|undefined/);
      if (process.env.QA_SHOTS && [390, 1440].includes(width)) {
        await page.screenshot({path: process.env.QA_SHOTS + "/nba-" + label + width + ".png", fullPage: true});
      }
    }
    await page.goto("/dashboard");
    await activate(page.locator('a[href="/nba/games/901"]'));
    await page.getByRole("table", {name: "Boston Celtics box score"}).waitFor();
    await layout("box");
    await activate(page.locator('a[href="/nba/players/111"]'));
    await page.getByRole("heading", {name: "Alex Sample"}).waitFor();
    await page.getByText("18.5", {exact: true}).waitFor();
    await page.locator('table a[href="/nba/games/901"]').waitFor();
    await layout("profile");
    const back = page.locator("main .nba-bar").first().getByRole("link", { name: /^←/ });
    assert.equal(await back.getAttribute("href"), "/nba/games/901");
    assert.equal(await page.locator(".lfg-nav-link.is-active").getAttribute("href"), "/players");
    await activate(back);
    await page.getByRole("table", {name:"Boston Celtics box score"}).waitFor();
    assert.equal(await back.getAttribute("href"), "/dashboard");
    assert.equal(await page.locator(".lfg-nav-link.is-active").getAttribute("href"), "/upcoming");
    await page.goForward();
    await page.getByRole("heading", {name: "Alex Sample"}).waitFor();
    await page.goBack();
    await page.getByRole("table", {name:"Boston Celtics box score"}).waitFor();
    await activate(back);
    await page.getByRole("heading", {name:"NBA game board"}).waitFor();
    await page.goto("/players");
    await page.getByText("NBA player directory").waitFor();
    await page.locator('a[href="/nba/players/111"]').waitFor();
    await page.getByPlaceholder(/Search players/).fill("Sample");
    await page.locator('a[href="/nba/players/112"]').waitFor({ state: "hidden" });
    await page.locator('a[href="/nba/players/111"]').waitFor();
    await layout("search");
    await page.getByLabel("Browse by team").selectOption("2");
    await page.getByRole("heading", {name: "Boston Celtics"}).waitFor();
    await layout("roster");
    await activate(page.locator('a[href="/nba/players/111"]'));
    await page.getByRole("heading", {name: "Alex Sample"}).waitFor();
    assert.equal(await back.getAttribute("href"), "/nba/rosters/2");
    await activate(back);
    await page.getByRole("heading", {name: "Boston Celtics"}).waitFor();
    await activate(page.locator("main").getByRole("link", { name: /^←/ }));
    await page.locator('a[href="/nba/players/111"]').waitFor();
    assert.equal(await page.getByPlaceholder(/Search players/).inputValue(), "Sample");
    assert.equal(await page.locator('a[href="/nba/players/112"]').count(), 0);
    await page.goto("/elo");
    await page.getByText("NBA standings", {exact:false}).waitFor();
    await page.locator('a[href="/nba/rosters/2"]').waitFor();
    await layout("standings");
    // The NBA tables normally right-align statistics. Keep team names beside
    // their ranks regardless of column width, name length or stylesheet order.
    const tip = new Date(Date.now() + 3600000).toISOString();
    await page.route("**/api/ratings", route => route.fulfill({json: {
      season: "2026-27", checked: date, stale: false, forecasts: [
        {id: "801", home: "BOS", away: "MIN", tip, neutral: false, homeWin: 1 / (1 + 10 ** (5 / 400)),
          inputs: {homeRating: 1500, awayRating: 1520, homeCourt: 40, homeRest: -25, awayRest: 0}},
        {id: "802", home: "NY", away: "SA", tip, neutral: false, homeWin: 0.4},
      ],
      rows: Array.from({length: 30}, (_, i) => ({
        teamId: String(i + 1), teamName: i % 2 ? "Boston Celtics" : "Minnesota Timberwolves",
        abbreviation: i % 2 ? "BOS" : "MIN", wins: 7, losses: 4, gamesPlayed: 11,
        rating: 1600 - i, trend5: i - 12,
      })),
    }}));
    await page.reload();
    const ranked = page.getByRole("table", {name: "NBA team Elo rankings"});
    await ranked.locator("tbody tr").nth(29).waitFor();
    const offsets = await ranked.locator("tbody tr").evaluateAll(rows => rows.map(row => {
      const rank = document.createRange();
      rank.selectNodeContents(row.cells[0]);
      const logo = row.cells[1].querySelector("a").getBoundingClientRect().left;
      return { logo, gap: logo - rank.getBoundingClientRect().right };
    }));
    assert.ok(offsets.every(({logo, gap}) => Math.abs(logo - offsets[0].logo) < 1 && gap >= 4 && gap <= 28),
      "Elo ranks must stay beside aligned team links at " + width);
    assert.ok(await ranked.evaluate(t => t.clientWidth <= t.parentElement.clientWidth + 1),
      "Elo roster links should fit on screen at " + width);
    await layout("elo");
    await page.goto("/dashboard");
    await page.locator(".elo-forecasts article").nth(1).waitFor();
    const reasons = page.locator(".elo-forecasts .elo-why");
    assert.equal(await reasons.count(), 1, "Older forecasts have no recorded inputs");
    await activate(reasons.locator("summary"));
    const breakdown = await reasons.innerText();
    for (const value of ["BOS +40 Elo", "MIN +25 Elo", "MIN +5.0 Elo", "MIN 50.7%", "BOS 49.3%"]) {
      assert.ok(breakdown.includes(value), "Missing calculation: " + value);
    }
    await layout("elo-forecast");
    await page.goto("/nba/games/902");
    await page.getByText(/Player stats appear after tipoff/).waitFor();
    assert.equal(await page.getByRole("cell", {name:"101"}).count(), 0);
    await layout("pregame");
    assert.equal(await back.getAttribute("href"), "/upcoming", "deep link must have a safe fallback");
    await activate(back);
    await page.getByRole("heading", { name: "NBA schedule" }).waitFor();
    await page.goto("/matchups");
    await activate(page.getByRole("button", {name:"Alex Sample"}).first());
    await activate(page.getByRole("button", {name:"Sam Example"}));
    await page.getByText("18.5", {exact:true}).nth(1).waitFor();
    await layout("comparison");
    const season = page.getByLabel("Matchup season");
    await season.selectOption("prior");
    await activate(page.getByRole("button", {name:"Swap roles"}));
    const selections = page.locator(".tracking-pickers a");
    const checkSelections = async () => {
      await selections.nth(1).waitFor();
      assert.deepEqual(await selections.evaluateAll(links => links.map(a => a.getAttribute("href"))),
        ["/nba/players/112", "/nba/players/111"]);
      assert.equal(await season.inputValue(), "prior");
    };
    await checkSelections();
    await activate(selections.first());
    await page.getByRole("heading", {name:"Sam Example"}).waitFor();
    // Even if the primary roster is back, return to the comparison we left.
    await page.route(/\/api\/players\?/, route => route.fulfill({json:{
      data:[{id:"primary", firstName:"Primary", lastName:"Player"}],
    }}));
    await page.goBack();
    await page.getByRole("button", {name:"Switch to head-to-head"}).waitFor();
    await checkSelections();
    await page.goForward();
    await page.getByRole("heading", {name:"Sam Example"}).waitFor();
    await activate(page.locator("main").getByRole("link", {name:"← Matchups"}));
    await checkSelections();
    await activate(page.getByRole("button", {name:"Change defender"}));
    await page.getByRole("searchbox", {name:"Defender"}).fill("Alex");
    await activate(selections.first());
    await page.getByRole("heading", {name:"Sam Example"}).waitFor();
    await page.goBack();
    assert.equal(await page.getByRole("searchbox", {name:"Defender"}).inputValue(), "Alex");
    assert.equal(await season.inputValue(), "prior");
    assert.ok(!requests.some(url => /search=|\/players\/11[12]|\/games\/90[12]|\/elo\/2|\/matchups\?/.test(url)));
    // A second-page chart and averaging window belong to this browser
    // entry. Opening an opponent and returning must restore all three.
    await page.route(/\/api\/gamelog\?id=111/, route => route.fulfill({ json: {
      player:"111", season:2027, previous:null, checked:date,
      games: Array.from({length:22}, (_,i) => ({
        id: String(921-i), date:new Date(Date.now()-i*86400000).toISOString(),
        at:"vs", team:"BOS", opponent:"ATL", result:"W", pts:12, reb:4, ast:1,
        min:29, stl:null, blk:null, pf:null, tov:null, fg:null, three:null, ft:null,
      })),
    }}));
    // A verified roster card should use the same current game log as a
    // projection, even when this player also has a local stats archive.
    await page.route(/\/api\/players\?/, route => route.fulfill({json:{
      data:[{id:"mapped", firstName:"Alex", lastName:"Sample", espnId:"111"},
        {id:"portis", firstName:"Bobby", lastName:"Portis Jr.", externalId:"nba_player_1626171"}],
    }}));
    await page.goto("/players");
    await page.locator('a[href="/players/mapped"]').waitFor();
    const linked = page.locator('a[href="/nba/players/3064482"]');
    await linked.getByText("Bobby Portis Jr.", {exact:true}).waitFor();
    await page.locator('a[href="/players/portis"]').waitFor();
    await activate(page.locator('a[href="/nba/players/111"]'));
    await page.getByRole("link", {name:"← Players"}).waitFor();
    const windowChoice = page.getByRole("button", {name:"Last 5 games", exact:true});
    await activate(windowChoice);
    await activate(page.getByRole("button", {name:"Next 20 games"}));
    const selected = page.locator("tr").filter({has:page.locator('a[href="/nba/games/901"]')});
    await activate(selected.locator("button.history-game"));
    await activate(selected.getByRole("link"));
    await page.getByRole("table", { name:"Boston Celtics box score" }).waitFor();
    await page.goBack();
    await page.getByText(/Games 21.22 of 22 loaded/).waitFor();
    assert.equal(await windowChoice.getAttribute("aria-pressed"), "true");
    assert.equal(await selected.locator("button.history-game").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".game-shots select").inputValue(), "901");
    await layout("restored-history");
    await activate(page.getByRole("link", {name:"← Players"}));
    await page.locator('a[href="/players/mapped"]').waitFor();
    assert.ok(!requests.some(url => /^\/api\/players\/(mapped|portis)/.test(url)));
    await page.close();
    console.log("Database outage flows passed at " + width + "px");
  }
  assert.deepEqual(errors, []);
} finally {
  globalThis.fetch = originalFetch;
  await browser.close();
  server.httpServer.close();
}
