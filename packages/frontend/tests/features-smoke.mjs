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
  preview: { host: "127.0.0.1", port: 4297 },
});
const baseURL = server.resolvedUrls.local[0];
const homeTeam = { id: "bos", name: "Boston Celtics", abbreviation: "BOS" };
const awayTeam = { id: "dal", name: "Dallas Mavericks", abbreviation: "DAL" };
const game = {
  id: "qa", homeTeam, awayTeam, date: new Date(Date.now() + 3600000).toISOString(),
  homeScore: null, awayScore: null, isFinal: false, hasAnalysis: true,
};
const players = [
  { id: "alex", firstName: "Alex", lastName: "East", position: "PG", jersey: 12, team: homeTeam },
  { id: "sam", firstName: "Sam", lastName: "West", position: "C", jersey: 9, team: awayTeam },
];
const pick = {
  gameId: game.id, gameLabel: "DAL @ BOS", gameDate: game.date,
  playerId: "alex", playerName: "Alex East", teamAbbr: "BOS", headshotUrl: null,
  stat: "points", side: "over", bookLine: 21.5, bookSource: "QA",
  modelMid: 23, modelLow: 18, modelHigh: 27, edge: 1.5, score: 2.1,
  sharpAgreement: false, expertAgree: 1, expertDisagree: 0,
  expertTopRationale: null, rationale: "QA sample", strengthTier: "moderate",
};
const errors = [];
try {
  const page = await browser.newPage({ baseURL, viewport: {width: 1280, height: 900} });
  page.setDefaultTimeout(6000);
  page.on("pageerror", err => { console.error(err); errors.push(err.message); });
  let gameDown = true, linesDown = true, adminDown = true, analysisCalls = 0;
  const button = name => page.getByRole("button", { name, exact: true });
  const text = content => page.getByText(content, {exact: true}).first().waitFor();
  const calls = [];
  await page.route("**/*", route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\//, "");
    if (!url.pathname.startsWith("/api/")) {
      return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
    }
    const json = (value, status = 200) => route.fulfill({ status, json: value });
    const data = value => json({ data: value });
    const failure = () => json({error: true, message: "Data temporarily unavailable."}, 503);
    calls.push(url.pathname + url.search);
    if (path === "health") return json({status:"ok",db:"ok"});
    if (path === "games/upcoming") return data([game]);
    if (path === "games/calibration") return data({reconciledCount:0, rollingSampleSize:0});
    if (path === "games/qa/matchup") return gameDown ? failure() : data({
      game, summary: "Recovered matchup fixture.", homeMismatchScore: 0.11, awayMismatchScore: 0.24,
      homeOffenseTendencies: [], awayOffenseTendencies: [], homeDefenseTendencies: [],
      awayDefenseTendencies: [], playerProjections: [], modelProjection: null,
    });
    if (path === "games/qa/lines") return linesDown ? failure() : data({
      gameId:"qa", homeTeam:"BOS", awayTeam:"DAL", spread:[], total:[], h2h:[], playerProps:{},
      fetchedAt: new Date().toISOString(), errors:[],
    });
    if (path === "games/best-bets") return json({data:[pick], gameBets:[], totalQualifying:1, totalQualifyingGames:0});
    if (path === "picks/analysis") {
      analysisCalls++;
      return json({analysis:"Fixture analysis from the cached pregame report.", provider:"ai",
        experts:[], relatedExperts:[], cached:true});
    }
    if (path === "players") {
      const search = url.searchParams.get("search") ?? "";
      const found = players.filter(p => p.lastName.includes(search));
      return json({data:found, pagination:{page:1,limit:102,total:found.length,totalPages:1}});
    }
    if (path === "players/sam") return data({...players[1], seasonTotals: {
      totalShots:0, shotsMade:0, fgPct:0, totalPoints:0, totalRebounds:0, totalAssists:0,
      totalThrees:0, made2pt:0, made3pt:0, gamesLogged:0, pointsSource:"game_logs",
    }});
    if (path === "players/sam/recent-games") return data({games:[],summary:null,player:{id:"sam",name:"Sam West"}});
    if (path === "players/sam/onoff") return data(null);
    if (path.endsWith("/shotchart")) return data(url.searchParams.get("zone") === "zone"
      ? {mode:"zone",zones:[]} : {mode:"hex",bins:[],rawShots:[]});
    if (path === "feedback") {
      if (req.method() === "POST") return json({ok:true});
      if (req.headers()["x-admin-token"] !== "qa-local") return json({error:"Inbox requires operator token"},401);
      return data([]);
    }
    if (path === "matchups") return data({
      totalContestedShots:0, source:"empty", reason:"No shared shots for " + url.searchParams.get("offPlayer"),
    });
    if (path === "elo") return data([{teamId:"bos",teamName:homeTeam.name,abbreviation:"BOS",
      rating:1512, gamesPlayed:3, lastGameDate:null, trend5:12, trendDirection:"up"}]);
    if (path === "elo/bos/history") return data({team:homeTeam,currentRating:1512,gamesPlayed:0,history:[]});
    if (path.startsWith("admin/")) {
      if (req.headers()["x-admin-token"] !== "qa-local") return json({error:"invalid token"},401);
      if (path === "admin/results") return adminDown ? failure() : data([]);
      if (path === "admin/expert-consensus/refresh" && req.method() === "POST")
        return data([{gameId:"qa",picksWritten:2,errors:[]}]);
      if (path === "admin/results/refresh" && req.method() === "POST")
        return data({rowsWritten:4, errors:[]});
      if (path === "admin/subscribers") return data(null);
    }
    errors.push("Unmocked API call " + path);
    return json({error:"unexpected request"},404);
  });
  async function visit(path) {
    await page.goto(path);
    assert.equal(new URL(page.url()).pathname, path);
    assert.equal(await page.locator(".lfg-paywall").count(),0);
  }
  await visit("/games/qa");
  await page.getByRole("alert").filter({hasText:"matchup"}).waitFor();
  gameDown = false;
  await button("Try again").click();
  await text("Recovered matchup fixture.");
  const lineError = page.getByRole("alert").filter({hasText:"current lines"});
  await lineError.waitFor();
  linesDown = false;
  const loaded = page.waitForResponse(r => r.url().includes("/games/qa/lines") && r.ok());
  await lineError.getByRole("button").click();
  await loaded;
  await lineError.waitFor({state:"hidden"});
  await button("Defense").click();
  await text("Recovered matchup fixture.");
  console.log("Game and line retries passed");
  await visit("/best-bets");
  const prop = page.locator(".lfg-bet-row").first();
  await prop.press("Enter");
  await text("Fixture analysis from the cached pregame report.");
  await prop.press("Enter");
  assert.equal(await prop.getAttribute("aria-expanded"), "false");
  await prop.press("Space");
  await text("Fixture analysis from the cached pregame report.");
  assert.equal(analysisCalls,1);
  console.log("Pick analysis expansion, collapse and cache passed");
  await visit("/elo");
  await page.locator('a[href="/elo/bos"]').click();
  await page.getByRole("heading",{name:homeTeam.name,exact:true}).waitFor();
  await visit("/players");
  await page.locator('a[href="/players/alex"]').waitFor();
  await page.getByPlaceholder(/Search players/).fill("West");
  await page.locator('a[href="/players/alex"]').waitFor({state:"hidden"});
  await page.locator('a[href="/players/sam"]').waitFor();
  assert.ok(calls.some(c => c.includes("search=West")));
  await page.locator('a[href="/players/sam"]').click();
  await page.getByRole("heading", {name:"Sam West",exact:true}).waitFor();
  await page.getByRole("group", {name:"Recent-games averaging window"}).getByRole("button").first().click();
  await button("Send feedback").click();
  await page.locator(".fb-form textarea").fill("Fixture only. No network submission.");
  await page.locator('.fb-form input[type="email"]').fill("fixture@example.test");
  await page.locator('.fb-form button[type="submit"]').click();
  await text("Got it. Thanks.");
  await visit("/feedback");
  await text("Inbox requires operator token");
  await visit("/matchups");
  for (const name of ["East","West"]) {
    await page.getByRole("combobox").first().fill(name);
    await page.getByRole("option").filter({hasText:name}).first().click();
  }
  await text("No shared shots for alex");
  await page.getByTitle("Swap offense and defense").click();
  await text("No shared shots for sam");
  assert.ok(!calls.some(c => /billing|subscription|stripe|checkout/i.test(c)));
  console.log("Guest Elo, team, player search and matchup swap passed");
  await visit("/admin");
  const unlock = async token => {
    await page.getByLabel("Admin token",{exact:true}).fill(token);
    await button("Unlock").click();
  };
  await unlock("qa-invalid");
  await page.getByText(/Token rejected by the server/).waitFor();
  await button("Lock").click();
  await unlock("qa-local");
  await page.getByText(/Results are temporarily unavailable/).waitFor();
  adminDown = false;
  const recovered = page.waitForResponse(r => r.url().includes("/admin/results?") && r.ok());
  await button("Try again").click();
  await recovered;
  await text("No completed games with predictions");
  await page.getByRole("button",{name:/Refresh experts/}).click();
  await text("Wrote 2 expert picks across 1 games.");
  await page.getByRole("button",{name:/Pull box scores/}).click();
  await text("Wrote 4 player rows.");
  await visit("/feedback");
  await text("Inbox zero. Nice.");
  await page.getByRole("tab",{name:"Resolved"}).click();
  await text("Nothing resolved yet.");
  await visit("/admin");
  await button("Lock").click();
  await page.reload();
  await button("Unlock").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hoopsniper.adminToken")),null);
  assert.deepEqual(errors,[]);
  console.log("Local operator rejection, 503 recovery, mocked refresh actions and relock passed");
} finally {
  await browser.close();
  server.httpServer.close();
}
