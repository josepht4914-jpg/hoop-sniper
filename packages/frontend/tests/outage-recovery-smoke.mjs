// Run after the frontend build. All API data is an explicit local test fixture.
import assert from "node:assert/strict";
import { preview } from "vite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4299 },
});
const baseURL = server.resolvedUrls.local[0];
const now = new Date("2026-12-23T16:00:00Z");
const event = {
  id: "987654321", date: "2026-12-24T00:00:00Z",
  competitions: [{ competitors: [
    {homeAway:"home", team:{abbreviation:"BOS"}, score:"0"},
    {homeAway:"away", team:{abbreviation:"DAL"}, score:"0"},
  ] }], status: { type:{state:"pre",name:"STATUS_SCHEDULED"} },
};
const game = {
  id:"primary", date:event.date, homeScore:null, awayScore:null, isFinal:false,
  hasAnalysis:false, homeTeam:{id:"bos",name:"Celtics",abbreviation:"BOS"},
  awayTeam:{id:"dal",name:"Mavericks",abbreviation:"DAL"},
};
const failure = {status:503, json:{error:true,message:"Fixture outage"}};
const errors = [];
try {
  for (const [width, height] of [[320,568], [390,844], [768,1024], [1024,768], [1440,900]]) {
    const touch = width <= 768;
    const controlled = width !== 390 && width !== 1440;
    const page = await browser.newPage({baseURL,viewport:{width,height},hasTouch:touch,isMobile:touch});
    const activate = button => touch ? button.tap() : button.click();
    page.setDefaultTimeout(7000);
    await page.clock.install({time:now});
    // Freeze during the fast-primary check. Browser CPU scheduling
    // should not decide whether the 500 ms delay is crossed.
    await page.clock.pauseAt(new Date(now.getTime()+5000));
    page.on("pageerror",error=>errors.push(error.message));
    let mode="healthy", primaryCalls=0, backupCalls=0, backupFailure=true;
    // Measure initiation in Chromium. The Node route callbacks can wait
    // behind unrelated browser work after the request has already started.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.requestStarts = {};
      window.fetch = (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
        window.requestStarts[path] ??= performance.now();
        return original(input, init);
      };
    });
    let resolvePrimary;
    await page.route("**/*", async route=>{
      const url=new URL(route.request().url());
      if (url.pathname==="/api/games/upcoming") {
        primaryCalls++;
        if (mode==="healthy") return route.fulfill({json:{data:[game]}});
        const result=await new Promise(resolve=>{resolvePrimary=resolve;});
        return route.fulfill(result);
      }
      if (url.pathname==="/scores/nba") {
        backupCalls++;
        return route.fulfill(backupFailure ? failure : {json:{events:[event]}});
      }
      if (url.pathname==="/api/games/best-bets") return route.fulfill({json:{data:[],gameBets:[]}});
      if (url.pathname.startsWith("/api/")) return route.fulfill({json:{}});
      return url.origin===new URL(baseURL).origin ? route.continue() : route.abort();
    });
    await page.goto("/dashboard");
    await page.locator('a[href="/games/primary"]').waitFor();
    await page.clock.runFor(700);
    assert.equal(backupCalls,0,"a healthy schedule must avoid an ESPN request");
    // Expire the healthy client's cache before simulating the outage.
    await page.evaluate(()=>sessionStorage.clear());
    mode="slow";
    if (!controlled) await page.clock.resume();
    const primary = () => page.waitForRequest(req => new URL(req.url()).pathname === "/api/games/upcoming");
    const started = primary();
    await page.reload();
    await started;
    const backup=page.getByRole("region",{name:"ESPN scoreboard"});
    // Preserve real latency checks at phone and desktop sizes. Also pin
    // the exact timer boundary on the other devices using a browser clock.
    if (controlled) {
      await page.clock.runFor(499);
      assert.equal(await backup.count(), 0);
      assert.equal(backupCalls, 0);
      await page.clock.runFor(1);
    }
    await backup.getByText("ESPN scores are unavailable.").waitFor();
    assert.equal(backupCalls,1);
    const delay = await page.evaluate(() =>
      window.requestStarts["/scores/nba"] - window.requestStarts["/api/games/upcoming"]);
    if (controlled) assert.equal(delay, 500);
    else assert.ok(delay >= 0 && delay < 1200, "ESPN request delay was " + delay + "ms");
    const elapsed = Math.round(delay) + "ms" + (controlled ? " (virtual clock)" : "");
    const headingOrder=await page.locator('main h2').allTextContents();
    assert.ok(headingOrder.indexOf("Games") >= 0 && headingOrder.indexOf("Games") < headingOrder.indexOf("Player props"));
    backupFailure=false;
    await activate(backup.getByRole("button",{name:"Retry ESPN scores"}));
    const nbaLink=backup.locator("a.dash-game-row").first();
    await nbaLink.waitFor();
    assert.equal(await nbaLink.getAttribute("href"),"/nba/games/987654321");
    assert.equal(await nbaLink.getAttribute("target"),null);
    assert.equal(await page.locator('a[href="/games/987654321"]').count(),0,"backup ID must never become a primary game ID");
    assert.equal(await nbaLink.locator(".dash-game-score").first().innerText(),"");
    resolvePrimary(failure);
    const primaryAlert=page.getByRole("alert").filter({hasText:"Game projections"});
    await primaryAlert.waitFor();
    // A failed scheduled refresh keeps only the same day's last check and explicitly labels it.
    backupFailure=true;
    await page.clock.fastForward(61_000);
    await backup.getByText("Refresh failed. Showing the last successful check.").waitFor();
    assert.equal(await nbaLink.isVisible(),true);
    assert.equal(backupCalls,3);
    // Retrying primary no longer unmounts the working ESPN view.
    const retryStarted = primary();
    await activate(primaryAlert.getByRole("button",{name:"Try again"}));
    await retryStarted;
    await page.getByText("Game projections are still loading.").waitFor();
    await page.clock.runFor(450);
    assert.equal(primaryCalls, 3);
    assert.equal(await nbaLink.isVisible(),true);
    assert.equal(backupCalls,3);
    resolvePrimary({json:{data:[game]}});
    await page.locator('a[href="/games/primary"]').waitFor();
    assert.equal(await backup.count(),0);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
    assert.equal(overflow,0);
    console.log(`${width}px: healthy primary avoids ESPN; outage backup started ${elapsed} after primary; manual backup retry, stale refresh notice, primary retry retention and recovery passed`);
    await page.close();
  }
  // A cold scoreboard request can time out on the landing page. The
  // recovered slate must survive the immediate transition to the board.
  for (const [width,height] of [[390,844],[1440,900]]) {
    const page = await browser.newPage({baseURL,viewport:{width,height},hasTouch:width<768,isMobile:width<768});
    page.setDefaultTimeout(7000);
    page.on("pageerror",error=>errors.push(error.message));
    await page.clock.install({time:now});
    await page.clock.pauseAt(new Date(now.getTime()+5000));
    await page.addInitScript(game => {
      const fetchImpl = window.fetch.bind(window);
      window.scoreRequests = [];
      window.fetch = (input, init) => {
        if (new URL(input, location.href).pathname !== "/scores/nba") return fetchImpl(input,init);
        window.scoreRequests.push(Date.now());
        if (window.scoreRequests.length === 1) {
          return new Promise((_,reject) => init.signal.addEventListener("abort",
            () => reject(init.signal.reason), {once:true}));
        }
        return Promise.resolve(Response.json({events:[game]}));
      };
    }, event);
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith("/api/")) return route.fulfill(failure);
      return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
    });
    await page.goto("/");
    await page.waitForFunction(() => window.scoreRequests.length > 0, undefined, {polling:20});
    await page.clock.runFor(8250);
    await page.locator('a.lp-game[href="/nba/games/987654321"]').waitFor();
    assert.deepEqual(await page.evaluate(() => window.scoreRequests.map(t => t-window.scoreRequests[0])), [0,8250]);
    const open = page.locator("a.lp-open");
    if (width < 768) await open.tap(); else await open.click();
    await page.locator('.scoreboard-backup a[href="/nba/games/987654321"]').waitFor();
    assert.equal(await page.evaluate(() => window.scoreRequests.length),2);
    await page.clock.runFor(60_000);
    assert.equal(await page.evaluate(() => window.scoreRequests.length),3);
    console.log(`${width}px: one timeout retry, immediate slate reuse and scheduled refresh passed`);
    await page.close();
  }
  // In UTC the local date is already Dec 24, but ESPN's slate is Dec 23.
  // Crossing Eastern midnight on an open page must hide yesterday immediately.
  for (const [width,height] of [[390,844],[1440,900]]) {
    const midnight = await browser.newPage({baseURL,viewport:{width,height},timezoneId:"UTC",hasTouch:width<=768,isMobile:width<=768});
    midnight.setDefaultTimeout(7000);
    midnight.on("pageerror",error=>errors.push(error.message));
    const beforeMidnight = new Date("2026-12-24T04:59:45Z");
    await midnight.clock.install({time:beforeMidnight});
    await midnight.clock.pauseAt(new Date(beforeMidnight.getTime()+5000));
    const days=[];
    await midnight.route("**/*", async route=>{
      const url=new URL(route.request().url());
      if (url.pathname==="/api/games/upcoming") return route.fulfill(failure);
      if (url.pathname==="/scores/nba") {
        const day=url.searchParams.get("dates");
        days.push(day);
        return route.fulfill(day==="20261223" ? {json:{events:[event]}} : failure);
      }
      if (url.pathname==="/api/games/best-bets") return route.fulfill({json:{data:[],gameBets:[]}});
      if (url.pathname.startsWith("/api/")) return route.fulfill({json:{}});
      return url.origin===new URL(baseURL).origin ? route.continue() : route.abort();
    });
    await midnight.goto("/dashboard");
    const midnightBackup=midnight.getByRole("region",{name:"ESPN scoreboard"});
    await midnightBackup.locator("a.dash-game-row").waitFor();
    assert.match(await midnight.locator(".dash-hero-eyebrow").innerText(), /December 23.*ET/i);
    assert.equal(await midnight.getByText("Schedule temporarily unavailable",{exact:true}).count(),0);
    await midnight.clock.runFor(11_000);
    await midnightBackup.getByText("ESPN scores are unavailable.").waitFor();
    assert.match(await midnight.locator(".dash-hero-eyebrow").innerText(),/December 24.*ET/i);
    assert.equal(await midnightBackup.locator("a.dash-game-row").count(),0);
    assert.deepEqual(days,["20261223","20261224"]);
    console.log(width + "px Eastern midnight: date header updates, previous day's ESPN rows disappear and the new date is requested");
    await midnight.close();
  }
  // The primary API rolls an hour later than the ESPN fallback. The old
  // session and HTTP cache entries are still fresh ten seconds after mount.
  for (const [width,height] of [[390,844],[1440,900]]) {
    const page = await browser.newPage({baseURL,viewport:{width,height},timezoneId:"UTC",hasTouch:width<=768,isMobile:width<=768});
    page.setDefaultTimeout(7000);
    page.on("pageerror",error=>errors.push(error.message));
    const before = new Date("2026-12-24T05:59:45Z");
    await page.clock.install({time:before});
    await page.clock.pauseAt(new Date(+before+5000));
    const calls = {upcoming:[], "best-bets":[]};
    await page.route("**/*", async route=>{
      const url = new URL(route.request().url());
      const key = url.pathname.split("/").pop();
      if (url.pathname.startsWith("/api/games/") && Object.hasOwn(calls,key)) {
        const day = url.searchParams.get("slateDay");
        calls[key].push(day);
        const id = day === "2026-12-23" ? "yesterday" :
          key === "upcoming" && calls.upcoming.length > 2 ? "refreshed" : "today";
        if (key === "upcoming") return route.fulfill({json:{data:[{...game,id}]}});
        return route.fulfill({json:{data:[{
          generatedAt:"2026-12-24T05:00:00Z",observedAt:"2026-12-24T05:00:00Z",playerId:"p",gameDate:"2026-12-24T20:00:00Z",gameId:"pick-"+id,gameLabel:"DAL @ BOS",teamAbbr:"DAL",stat:"points",
          playerName:"Player "+id,strengthTier:"moderate",edge:1.5,bookLine:21.5,modelMid:23,
          side:"over",expertAgree:1,expertDisagree:0,modelLow:19,modelHigh:27,bookSource:"Test",score:1.3,
        }],gameBets:[]}});
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({json:{}});
      return url.origin===new URL(baseURL).origin ? route.continue() : route.abort();
    });
    await page.goto("/dashboard");
    const row = day => page.locator('a[href="/games/'+day+'"]');
    await row("yesterday").waitFor();
    await row("pick-yesterday").waitFor();
    assert.match(await page.locator(".dash-hero-eyebrow").innerText(),/December 23.*CT/i);
    await page.clock.runFor(11_000);
    await row("today").waitFor();
    await row("pick-today").waitFor();
    assert.equal(await row("yesterday").count()+await row("pick-yesterday").count(),0);
    assert.match(await page.locator(".dash-hero-eyebrow").innerText(),/December 24.*CT/i);
    await page.clock.runFor(61_000);
    for (const days of Object.values(calls)) assert.deepEqual(days,["2026-12-23","2026-12-24"]);
    const visibility = hidden => page.evaluate(value => {
      Object.defineProperty(document,"hidden",{value, configurable:true});
      document.dispatchEvent(new Event("visibilitychange"));
    },hidden);
    await visibility(true);
    await page.clock.runFor(900_000);
    for (const days of Object.values(calls)) assert.deepEqual(days,["2026-12-23","2026-12-24"]);
    await visibility(false);
    await row("refreshed").waitFor();
    assert.equal(await row("today").count(),0);
    assert.deepEqual(calls.upcoming,["2026-12-23","2026-12-24","2026-12-24"]);
    console.log(width+"px Central midnight and same-day refresh, no stale rows or minute polling");
    await page.close();
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  server.httpServer.close();
}
