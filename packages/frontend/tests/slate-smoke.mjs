// Run after the frontend build. No live provider, account or model requests.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { preview } from "vite";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4302 },
});
const baseURL = server.resolvedUrls.local[0];
const now = new Date("2026-12-23T23:59:00Z");
const game = {
  id: "901", tip: "2026-12-24T00:00:00Z", home: "BOS", away: "ATL",
  generatedAt: "2026-12-23T21:01:00Z", checkedAt: "2026-12-23T23:31:25Z", phase: "lineup", source: "public",
  players: [
    {name:"Alex Turner", id:"101", team:"ATL", pts:24.6, reb:3.6, ast:6.7, basis: {
      games:20, season:{pts:22.2,reb:3.5,ast:6,min:31}, min:34, prior:"G", priorPct:16.2,
      base:{pts:24.8,reb:3.4,ast:6.3}, venue:"away", court:-.5, backToBackPct:0,
      recent:{games:3,pts:27,reb:4,ast:7,min:36},
      matchup:{games:25,pace:1.02,defense:{pts:.976,reb:1.05,ast:1.05}},
    }},
    {name:"Jacob Fernández", team:"BOS", pts:18.1, reb:12.3, ast:1.6, status:"Questionable"},
    {name:"Marcus James", team:"ATL", pts:20.9, reb:7.4, ast:3.4},
    {name:"Samuel Thomas", team:"BOS", pts:16.1, reb:5.3, ast:5.1},
    {name:"Anthony Wright", team:"ATL", pts:11.7, reb:2.8, ast:8.2},
    {name:"Samuel Alexander-Henderson", team:"BOS", pts:5.2, reb:3.7, ast:0},
  ],
};
const next = { ...game, id:"902", tip:"2026-12-25T17:00:00Z", source:"model", phase:"preview",
  home:"DEN", away:"DAL", players:[{name:"Tony Doe", team:"DEN", pts:17.2, reb:6.7, ast:2.2,
    model:{base:{pts:16.8,reb:6.7,ast:2.2},seasonPts:16.2,factors:[{label:"Pace",delta:.4}]}}] };
const yesterday = { ...game, id:"903", tip:"2026-12-23T01:00:00Z", generatedAt:"2026-12-23T00:40:00Z", phase:"locked" };
const valid = { json: {updatedAt: now.toISOString(), games:[next, yesterday, game]} };
const outage = {status:503, json:{error:"Private diagnostic"}};
const errors = [];
try {
  for (const [width, height] of [[320,568], [390,844], [768,1024], [1024,768], [1440,900]]) {
    const touch = width <= 768;
    const page = await browser.newPage({baseURL,viewport:{width,height},isMobile:touch,hasTouch:touch,timezoneId:"America/Denver"});
    const activate = locator => touch ? locator.tap() : locator.click();
    page.setDefaultTimeout(6000);
    await page.clock.install({time:now});
    await page.clock.pauseAt(new Date(+now+2000));
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", msg => {
      if (msg.type() === "error" && !/Failed to load resource/.test(msg.text())) errors.push(msg.text());
    });
    let slate = valid, calls = 0, offDay = false, dropNext = false;
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/api/slate") {
        calls++;
        if (req.headers()["x-admin-token"] || url.search) errors.push("Private input sent to public slate");
        if (dropNext) {
          dropNext = false;
          return route.abort("timedout");
        }
        return route.fulfill(slate);
      }
      if (url.pathname.startsWith("/api/") || url.pathname === "/scores/data") return route.fulfill(outage);
      if (url.pathname === "/scores/nba") return route.fulfill({json:{events:offDay ? [] : [
        { id: game.id, date: game.tip, competitions: [{competitors:[
          {homeAway:"home", team:{abbreviation:game.home}},
          {homeAway:"away", team:{abbreviation:game.away}},
        ]}],status:{type:{state:"pre",name:"STATUS_SCHEDULED"}} },
      ]}});
      return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
    });
    async function layout(label) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label + " overflow at " + width);
      assert.doesNotMatch(await page.locator("main").innerText(), /Private diagnostic|NaN|undefined/);
      if (process.env.QA_SHOTS) await page.screenshot({path: process.env.QA_SHOTS + "/" + label + width + ".png", fullPage: true});
    }
    const rows = page.locator(".forecast tbody tr");
    await page.goto("/");
    await page.getByText("Late update", {exact:true}).waitFor();
    assert.equal(await rows.count(), 5);
    assert.match(await page.locator(".forecast-source").innerText(), /Updated Dec 23, 2:01 PM MST.*Availability checked Dec 23, 4:31 PM MST/s);
    const picker = page.getByRole("group", {name:"Choose a matchup"}).getByRole("button");
    assert.equal(await picker.count(),2);
    await activate(picker.last());
    await page.getByText("Tony Doe", {exact:false}).first().waitFor();
    await activate(picker.first());
    await layout("home");
    await activate(page.getByText(/All player projections/));
    await page.locator(".forecast-board").waitFor();
    assert.equal(await rows.count(),7);
    assert.equal(await page.locator("select option").count(),3);
    assert.equal(await page.getByRole("combobox").inputValue(),"");
    await page.getByText("7 players · 2 games").waitFor();
    assert.equal(calls,1);
    const toggle = page.getByRole("button",{name:"Explain projection for Alex Turner"});
    await activate(toggle);
    const explanation = page.locator(".forecast-explanation");
    assert.match(await explanation.innerText(),/Season.*22.2.*16.2%.*BOS.*25 games/s);
    assert.equal(await explanation.getByRole("link").getAttribute("href"),"/nba/players/101");
    await layout("explanation");
    await activate(toggle);
    await activate(page.getByRole("button", {name:"Sort by rebounds"}).first());
    assert.match(await rows.first().innerText(), /Fernández/);
    assert.match(await rows.first().innerText(), /Questionable/);
    const theme = await page.locator(".lfg-theme-toggle").boundingBox();
    const feedback = await page.getByRole("button", {name:"Send feedback"}).boundingBox();
    const nav = await page.locator(".lfg-nav").boundingBox();
    assert.ok(theme.x + theme.width <= feedback.x && feedback.y + feedback.height <= nav.y + nav.height,
      "Feedback must stay clear of projections and theme switch");
    await layout("board");
    const search = page.getByRole("searchbox");
    await search.fill("fernandez");
    assert.equal(await rows.count(),1);
    await search.fill("Tony");
    await page.getByText("Early preview", {exact:true}).waitFor();
    assert.match(await rows.first().innerText(), /Tony Doe/);
    await search.fill("Nobody");
    await page.getByText(/No matches/).waitFor();
    await search.clear();
    await page.getByRole("combobox").selectOption("902");
    await page.locator(".forecast").getByText(/Hoop Sniper model/).waitFor();
    await activate(page.getByRole("button",{name:"Explain projection for Tony Doe"}));
    assert.match(await explanation.innerText(), /Pace \+0.4/);
    await activate(page.getByRole("button",{name:"Show all games"}));
    assert.equal(await page.locator(".forecast").count(),2);
    await page.getByRole("combobox").selectOption("901");
    await page.clock.fastForward(65_000);
    await page.getByText("Locked at tip", {exact:true}).waitFor();
    assert.equal(calls,1);
    slate = outage;
    await page.clock.fastForward(65_000);
    await page.getByText(/Refresh failed/).waitFor();
    assert.equal(await rows.count(),6);
    slate = valid;
    await activate(page.getByText(/Game details/));
    await page.getByText("Locked at tip", {exact:true}).waitFor();
    await page.getByText(/latest ESPN game update/).waitFor();
    await layout("details");
    const goBack = page.locator(".nba-bar").getByRole("link", {name:/^←/});
    assert.equal(await goBack.getAttribute("href"), "/projections?game=901");
    await activate(goBack);
    await page.locator(".forecast-board").waitFor();
    assert.equal(await page.getByRole("combobox").inputValue(), "901");
    await page.goForward();
    await activate(page.getByText(/All player projections/));
    await page.getByText("7 players · 2 games").waitFor();
    assert.equal(new URL(page.url()).search, "");
    await search.fill("Tony");
    await activate(page.getByText(/Game details/));
    await page.getByText(/latest ESPN game update/).waitFor();
    await page.goBack();
    await page.getByText("1 player · 1 game").waitFor();
    assert.equal(await search.inputValue(), "Tony");
    await page.goto("/dashboard");
    await page.getByText(/All player projections/).waitFor();
    assert.equal(await picker.count(),2);
    await page.getByText(/Current prop lines are unavailable/).waitFor();
    await layout("dashboard");
    await page.goto("/best-bets");
    await page.getByText(/All player projections/).waitFor();
    assert.equal(await picker.count(),2);
    await activate(picker.first());
    assert.match(await rows.first().innerText(),/Tony Doe/);
    await layout("bets");
    slate = { json: {updatedAt: now.toISOString(), games:[{...game, players:[{...game.players[0],pts:null}]}]} };
    await page.goto("/projections");
    await page.getByRole("alert").waitFor();
    assert.equal(await rows.count(),0);
    slate = valid;
    await activate(page.getByText("Try again"));
    await page.getByText("Early preview", {exact:true}).waitFor();
    offDay = true;
    slate = { ...valid, headers: { "X-Slate-Stale": "1" } };
    await page.clock.fastForward(6 * 3600_000);
    await page.goto("/");
    await page.getByRole("heading", { name: "Tomorrow in the NBA" }).waitFor();
    await page.getByText(/No NBA games today/).waitFor();
    await page.getByText(/Refresh failed/).waitFor();
    await page.locator('.lp-game[href="/nba/games/902"]').waitFor();
    assert.equal(await page.locator(".lp-game").count(), 1);
    await layout("off-day");
    // A slow first mobile connection must not leave the page blank until
    // the minute clock fires. The clock is paused throughout this retry.
    dropNext = true;
    slate = valid;
    const beforeRetry = calls;
    await page.goto("/projections");
    await rows.first().waitFor();
    assert.equal(calls - beforeRetry, 2);
    await page.close();
    console.log("Pregame board, locks, stale recovery, filters and off days passed at " + width + "px");
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.httpServer.close();
}
