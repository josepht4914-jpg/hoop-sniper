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
  { id: "alex", firstName: "Alex", lastName: "East", position: "PG", jersey: 12, team: homeTeam,
    externalId:"nba_player_101", espnId:"201" },
  { id: "sam", firstName: "Sam", lastName: "West", position: "C", jersey: 9, team: awayTeam,
    externalId:"nba_player_102", espnId:"202" },
  { id:"other", firstName:"Alex", lastName:"East", position:"F", jersey:3, externalId:"nba_player_103",
    team:{ name:"New Orleans Pelicans", abbreviation:"NOP" } },
  { id:"missing", firstName:"Pat", lastName:"North", position:"C", jersey:1, team:awayTeam,
    externalId:"nba_player_104", espnId:"204" },
  { id:"invalid", firstName:"Chris", lastName:"South", position:"G", jersey:21, team:homeTeam,
    externalId:"nba_player_../105", espnId:"205?bad" },
];
const pick = {
  generatedAt:new Date(Date.now()-60000).toISOString(), observedAt:new Date(Date.now()-60000).toISOString(),
  gameId: game.id, gameLabel: "DAL @ BOS", gameDate: game.date,
  playerId: "alex", playerName: "Alex East", teamAbbr: "BOS", headshotUrl: null,
  stat: "points", side: "over", bookLine: 21, bookSource: "QA",
  modelMid: 23, modelLow: 18, modelHigh: 27, edge: 2, score: 2.1,
  sharpAgreement: false, expertAgree: 1, expertDisagree: 0,
  expertTopRationale: null, rationale: "QA sample", strengthTier: "moderate",
};
const projection = {
  favoredTeam: "away", favoriteName: awayTeam.name, homeWinProb: .35, favoriteWinProb: .65,
  impliedMargin: -3, impliedTotal: 221.1, marginRange: {low:1,high:5}, totalRange: {low:217,high:225}, notes: [],
};
const quote = {book:"QA", market:"spread", team:"BOS", line:-5, fetchedAt:new Date(Date.now()-300_000).toISOString()};
const propGames = [25,21,18,21,23].map((points,i) => ({
  gameId:"p"+i, date:new Date(Date.now()-(i+1)*86400000).toISOString(),
  opponent:i === 0 ? "—" : "DAL", isHome:i === 0 ? null : true, minutes:31, points,
}));
const profileGames = Array.from({length:21}, (_,i) => ({
  ...propGames[0], gameId:"west-"+i, date:new Date(Date.UTC(2026,11,15-i,18)).toISOString(),
  fgMade:10,fgAttempted:20,threesMade:2,threesAttempted:null,ftMade:3,ftAttempted:4,
  rebounds:1,assists:2,result:null,
}));
const capturedAt = new Date(Date.now()-300_000).toISOString();
const savedProp = {
  stat:"points", baseline:22, low:19, mid:23, high:27, factors:[],
  bookLine:{book:"QA",value:21,capturedAt,isPregame:true},
  marketSignal:{expertAgree:2,expertDisagree:0,sharpAgreement:true,movementDelta:.5},
};
const projectionPlayer = {
  playerId:"alex", team:"home", teamAbbr:"BOS", name:"Alex East", low:19, mid:23, high:27,
  recentPpg:22, baselinePpg:22, factors:[], projections:[savedProp],
};
const playerGrade = {
  playerId:"alex", name:"Alex East", teamAbbr:"BOS", stat:"points", statLabel:"PTS",
  modelLow:19, modelMid:23, modelHigh:27, modelLeaning:"over", actualPoints:21, hit:"in_range",
  gradedAgainstBaseline:{line:21, lean:"over", result:"push", strength:"strong", edge:2, lineSource:"book", lineBook:"QA"},
};
const result = {
  gameId:"qa", date:game.date, home:homeTeam, away:awayTeam, hadPrediction:true,
  finalScore:{home:112,away:110,total:222}, moneyline:null,
  total:{predicted:221,actual:222,error:-1,referenceLine:221,lean:"neutral",result:"no_pick"},
  spread:{favorite:"BOS",dog:"DAL",modelMargin:5,actualMargin:2,error:3,errorAbs:3,accuracy:"tight",
    ats:{book:"QA", homeSpread:-5, pickTeam:null, pickLine:null, edgePoints:0, result:"no_pick"}},
  players:[playerGrade, {...playerGrade, stat:"threes",statLabel:"3PM",modelLow:1,modelMid:3,modelHigh:5,actualPoints:4,
    gradedAgainstBaseline:{...playerGrade.gradedAgainstBaseline,line:2,result:"won",edge:1}}],
};
const errors = [];
async function checkFeatures(width, height, touch) {
  const context = await browser.newContext({
    baseURL, viewport: { width, height }, isMobile: touch, hasTouch: touch, timezoneId: "America/Chicago",
  });
  const page = await context.newPage();
  const activate = locator => touch ? locator.tap() : locator.click();
  console.log(`Testing ${width}×${height} ${touch ? "touch" : "desktop"}`);
  async function checkLayout(label) {
    const layout = await page.evaluate(() => [
      document.documentElement.clientWidth, document.documentElement.scrollWidth, window.innerWidth,
    ]);
    assert.deepEqual(layout, [width,width,width], label + " overflow at " + width);
    assert.equal(await page.locator(".lfg-paywall").count(),0);
    if (process.env.QA_SHOTS) await page.screenshot({path: process.env.QA_SHOTS + "/" + label + "-" + width + ".png", fullPage:true});
  }
  assert.equal(await page.evaluate(() => navigator.maxTouchPoints > 0),touch);
  page.setDefaultTimeout(6000);
  page.on("pageerror", err => { console.error(err); errors.push(err.message); });
  let repriced = false;
  let gameDown = true, linesDown = true, adminDown = true, analysisCalls = 0;
  const button = name => page.getByRole("button", { name, exact: true });
  const text = content => page.getByText(content, {exact: true}).first().waitFor();
  const calls = [];
  const photos = [];
  const espn = id => "https://a.espncdn.com/i/headshots/nba/players/full/" + id + ".png";
  const nba = id => "https://cdn.nba.com/headshots/nba/latest/260x190/" + id + ".png";
  let rosterDown = false;
  let withMatchup = false;
  let graded = false;
  let inboxReads = 0;
  let feedbackSent;
  let invalidFeedback = true;
  let lineTip = game.date;
  let projected = projection;
  let issued = new Date(Date.now() - 360_000).toISOString();
  let propLines = {alex:[{book:"Second", market:"player_points", playerName:"Alex East",
    playerId:"alex", line:25, fetchedAt:capturedAt}]};
  let totals = [{book:"QA",market:"total",line:221.1,fetchedAt:capturedAt}];
  let spreads = [quote,{...quote,team:"DAL",line:5},{...quote,book:"Alt",line:-12,isAlternate:true}];
  await page.route("**/*", route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\//, "");
    if (url.pathname.includes("/headshots/")) {
      photos.push(url.href);
      if ([espn(201), espn(206), nba(102), nba(103)].includes(url.href)) {
        return route.fulfill({contentType:"image/svg+xml", body:'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>'});
      }
      return route.fulfill({status:404, body:""});
    }
    if (url.pathname === "/scores/data" && url.searchParams.get("feed") === "directory") {
      assert.equal(req.headers()["x-admin-token"], undefined);
      return route.fulfill({ status: 503, json: { error: "Offline directory fixture" } });
    }
    if (!url.pathname.startsWith("/api/")) {
      return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
    }
    const json = (value, status = 200) => route.fulfill({ status, json: value });
    const data = value => json({ data: value });
    const failure = () => json({error: true, message: "Data temporarily unavailable."}, 503);
    calls.push(url.pathname + url.search);
    if (["ratings","gamelog","shots","defenders"].includes(path)) {
      assert.equal(req.headers()["x-admin-token"], undefined);
      return failure();
    }
    if (path === "health") return json({status:"ok",db:"ok"});
    if (path === "games/upcoming") return data([game]);
    if (path === "games/calibration") return data({reconciledCount:0, rollingSampleSize:0});
    if (path === "games/qa/matchup") return gameDown ? failure() : data({
      game, generatedAt:issued, summary: "Recovered matchup fixture.", homeMismatchScore: 0.11, awayMismatchScore: 0.24,
      homeOffenseTendencies: [], awayOffenseTendencies: [], homeDefenseTendencies: [],
      awayDefenseTendencies: [], playerProjections: [projectionPlayer], modelProjection: projected,
    });
    if (path === "games/qa/lines") return linesDown ? failure() : data({
      gameId:"qa", tip:lineTip, homeTeam:"BOS", awayTeam:"DAL", spread:spreads, total:totals, h2h:[], playerProps:propLines,
      fetchedAt: new Date().toISOString(), errors:[],
    });
    if (path === "games/best-bets") return json({data:[pick], gameBets:[], totalQualifying:1, totalQualifyingGames:0});
    if (path === "picks/analysis") {
      analysisCalls++;
      return json({source:repriced ? {...pick,bookLine:22} : pick,
        analysis:"Fixture analysis from the cached pregame report.", provider:"ai",
        experts:[], relatedExperts:[], cached:true});
    }
    if (path === "players/alex/recent-games") {
      const limit = url.searchParams.get("limit");
      if (limit === "10") return data({games:[null]});
      if (limit === "20") return data({games:[propGames[1],{...propGames[0],minutes:0}]});
      // An older API may ignore the cutoff. The chart must independently
      // hide this game as well as any later result.
      return data({games:[{...propGames[0], gameId:"target", date:game.date, points:55}, ...propGames]});
    }
    if (path === "players") {
      if (rosterDown) return failure();
      const search = url.searchParams.get("search") ?? "";
      const directory = url.searchParams.get("directory") === "1";
      const source = directory ? [...players, { id:"espn_206", firstName:"New", lastName:"Arrival",
        team:awayTeam, espnId:"206", directoryOnly:true }] : players;
      const found = source.filter(p => p.lastName.includes(search));
      return json({data:found, pagination:{page:1,limit:102,total:found.length,totalPages:1}});
    }
    if (path === "players/sam") return data({...players[1], seasonTotals: {
      totalShots:0, shotsMade:0, fgPct:0, totalPoints:0, totalRebounds:0, totalAssists:0,
      totalThrees:0, made2pt:0, made3pt:0, gamesLogged:0, pointsSource:"game_logs",
    }});
    if (path === "players/sam/recent-games") {
      const limit = Number(url.searchParams.get("limit"));
      const offset = Number(url.searchParams.get("offset"));
      const games = profileGames.slice(offset, offset + limit);
      const n = games.length;
      return data({
        games, player:{id:"sam",name:"Sam West"},
        pagination:{offset,limit,total:profileGames.length,hasMore:offset+n<profileGames.length},
        summary:{windowSize:n,ppg:25,fgPct:.5,twoPct:null,threePct:null,ftPct:.75,
          coverage:{steals:0,blocks:0,turnovers:0,personalFouls:0,plusMinus:0},
          totals:{fgMade:10*n,fgAttempted:20*n,fgGames:n,twosMade:null,twosAttempted:null,
            threesMade:2*n,threesAttempted:null,threesGames:0,ftMade:3*n,ftAttempted:4*n,ftGames:n}},
      });
    }
    if (path === "players/sam/game-shots") return data({gameId:url.searchParams.get("gameId"),shots:[]});
    if (path === "players/sam/game-shots/fetch") return data({
      gameId:url.searchParams.get("gameId"),
      shots:[{x:0,y:40,made:true,shotType:"Layup",shotZone:null,shotDistance:4}],
    });
    if (path === "players/sam/onoff") return data(null);
    if (path.endsWith("/shotchart")) return data(url.searchParams.get("zone") === "zone"
      ? {mode:"zone",zones:[{zone:"Aggregate zone",makes:4,attempts:8,fgPct:.5,expectedPoints:1,sampleSize:8}]}
      : {mode:"hex",bins:[],rawShots:[]});
    if (path === "feedback") {
      if (req.method() === "POST") {
        feedbackSent = req.postDataJSON();
        return json({ok:true});
      }
      inboxReads++;
      if (req.headers()["x-admin-token"] !== "qa-local") return json({error:"Inbox requires operator token"},401);
      if (url.searchParams.get("resolved") === "all" && invalidFeedback) {
        return data([{id:"qa",category:"bug",message:"Invalid rating",createdAt:capturedAt,rating:6}]);
      }
      return data([]);
    }
    if (path === "matchups" && withMatchup) return data({
      source:"local", totalContestedShots:4, contestedMakes:2, contestedFgPct:.5, pointsScored:4,
      pointsPerShot:1, zoneBreakdown:[],
    });
    if (path === "matchups") return data({
      totalContestedShots:0, source:"empty", reason:"No shared shots for " + url.searchParams.get("offPlayer"),
    });
    if (path === "elo") return data([{teamId:"bos",teamName:homeTeam.name,abbreviation:"BOS",
      rating:1512, gamesPlayed:3, lastGameDate:null, trend5:12, trendDirection:"up"}]);
    if (path === "elo/bos/history") return data({team:homeTeam,currentRating:1512,gamesPlayed:0,history:[]});
    if (path.startsWith("admin/")) {
      if (req.headers()["x-admin-token"] !== "qa-local") return json({error:"invalid token"},401);
      if (path === "admin/results") return adminDown ? failure() : data(graded ? [result] : []);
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
  await activate(button("Try again"));
  await text("Recovered matchup fixture.");
  const lineError = page.getByRole("alert").filter({hasText:"current lines"});
  await lineError.waitFor();
  linesDown = false;
  const loaded = page.waitForResponse(r => r.url().includes("/games/qa/lines") && r.ok());
  await activate(lineError.getByRole("button"));
  await loaded;
  await lineError.waitFor({state:"hidden"});
  await activate(button("Defense"));
  await text("Recovered matchup fixture.");
  // The absolute margin band is not a signed forecast. The away team is
  // projected to win by 3 and receives 5 points, for an 8-point advantage.
  await page.getByText(/Take DAL \+5\.0/i).first().waitFor();
  const matchup = await page.locator("main").innerText();
  assert.match(matchup, /Model DAL −3\.0 · best edge \+8\.0 pts/i);
  assert.match(matchup, /PASS[\s\S]*?Model 221\.1 · best edge \+0\.0 pts/i);
  assert.doesNotMatch(matchup, /Take (Under|Over) 221|AltBest|NaN/i);
  // A different line from a different book reverses the side. The
  // original quote's experts cannot be used to endorse this new side.
  assert.doesNotMatch(matchup, /2 experts|sharp \+0\.5/i);
  await checkLayout("matchup");
  await activate(page.getByRole("button", {name:/Take Under 25\.0/i}));
  const propChart = page.getByRole("dialog");
  await propChart.getByText(/4 of 4 decided games/).waitFor();
  assert.ok(calls.some(c => c.includes("recent-games?") && new URL(c,baseURL).searchParams.get("before") === game.date));
  assert.match(await propChart.innerText(), /Under 25\.0.*1 push/s);
  await activate(propChart.getByRole("button", {name:"Close"}));
  propLines = {};
  projected = {...projection, favoredTeam:"home", favoriteName:homeTeam.name, homeWinProb:.55,
    favoriteWinProb:.55, impliedMargin:1, marginRange:{low:0,high:3}};
  spreads = [quote];
  const revisit = async () => {
    await page.evaluate(() => sessionStorage.clear());
    await visit("/games/qa");
  };
  const validIssue = issued;
  for (const invalid of [undefined, "bad timestamp", "2026-01-01", new Date(Date.now() + 1800000).toISOString()]) {
    issued = invalid;
    await revisit();
    await page.getByText(/Forecast time unverified/).waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /Take (BOS|DAL|Over|Under)/i);
  }
  issued = validIssue;
  // A newer lines response can know about a moved tip before the cached forecast does.
  const shareText = async () => {
    await page.evaluate(() => Object.defineProperty(navigator, "share", {
      configurable: true, value: async ({ text }) => { window.__shared = text; },
    }));
    await activate(page.getByRole("button", { name: "Share", exact: true }).first());
    return page.evaluate(() => window.__shared);
  };
  lineTip = new Date(Date.now() - 60000).toISOString();
  await revisit();
  await page.getByText(/Forecast time unverified/).waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /Take (BOS|DAL|Over|Under)/i);
  assert.doesNotMatch(await shareText(), /favors|win probability|projected total/i);
  lineTip = game.date;
  await revisit();
  await page.getByText(/Take DAL \+5\.0/i).first().waitFor();
  assert.match(await shareText(), /model favors Boston Celtics/i);
  assert.match(await page.locator("main").innerText(), /Model BOS −1\.0 · best edge \+4\.0 pts/i);
  // If the live sheet disappears, only the saved pregame quote applies.
  await page.getByRole("button", {name:/Take Over 21\.0/i}).waitFor();
  assert.match(await page.locator("main").innerText(), /2 experts/i);
  spreads = [{...quote,line:-1}];
  await revisit();
  await page.getByText("PASS", {exact:true}).first().waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /Take (BOS|DAL)/i);
  totals = [];
  spreads = [quote,{...quote, line:-7}]; // ambiguous book, manual comparison only
  await revisit();
  await page.getByLabel("Spread favorite team").selectOption("away");
  await page.getByLabel("Spread points").fill("5");
  await page.getByText(/edge 6\.0 pts/).waitFor();
  await page.getByLabel("Total points line").fill("241");
  await page.getByText(/Model 221\.1 vs 241\.0 \(-19.9\)/).waitFor();
  // Opening home -1 would pick BOS on a +3 margin. The quote captured
  // with this forecast is -7, yielding the opposite side.
  spreads = [{ ...quote, line: -1 }];
  issued = new Date(Date.now()-60_000).toISOString();
  projected = { ...projected, impliedMargin:3,
    markets: { observedAt: capturedAt, spreadBook: "Paired", homeSpread: -7 } };
  await revisit();
  await page.getByText(/Take DAL \+7\.0/i).first().waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /Take BOS/i);
  const originalGame = { ...game };
  Object.assign(game, { isFinal: true, homeScore: 112, awayScore: 110, date: new Date(Date.now() - 10_000).toISOString() });
  lineTip = game.date;
  await revisit();
  await page.getByText(/Closed · Pregame comparison only/).first().waitFor();
  await page.getByText(/Pregame DAL \+7\.0/i).first().waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /Take (BOS|DAL|Over|Under)/i);
  Object.assign(game, originalGame);
  lineTip = game.date;
  console.log("Game retries, signed spreads, exact totals, saved, live and closed quotes passed");
  await visit("/best-bets");
  const prop = page.locator(".lfg-bet-row").first();
  if (touch) await prop.getByText(pick.playerName).tap();
  else await prop.press("Enter");
  await text("Fixture analysis from the cached pregame report.");
  if (touch) await prop.getByText(pick.playerName).tap();
  else await prop.press("Enter");
  assert.equal(await prop.getAttribute("aria-expanded"), "false");
  if (touch) await prop.getByText(pick.playerName).tap();
  else await prop.press("Space");
  await text("Fixture analysis from the cached pregame report.");
  assert.equal(analysisCalls,1);
  await checkLayout("analysis");
  if (touch) await activate(prop.getByTitle(/last X games/));
  else await prop.getByTitle(/last X games/).press("Enter");
  assert.equal(await prop.getAttribute("aria-expanded"), "true", "chart activation must not collapse analysis");
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/2 of 3 decided games/).waitFor();
  assert.match(await dialog.innerText(), /2 pushes/);
  assert.doesNotMatch(await dialog.innerText(), /@ —/);
  assert.equal(await dialog.locator('rect[fill="var(--warn)"]').count(),2);
  await checkLayout("modal");
  await activate(dialog.getByRole("tab",{name:"10",exact:true}));
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.locator("svg").count(), 0, "old chart under a failed window");
  await activate(dialog.getByRole("tab",{name:"20",exact:true}));
  await dialog.getByText(/No decided games.*1 push/).waitFor();
  assert.equal(await dialog.locator("rect").count(),1, "DNP included in prop chart");
  await activate(dialog.getByRole("button",{name:"Close"}));
  await dialog.waitFor({state:"hidden"});
  // Exercise the non-native sharing menu without sending anything.
  await page.evaluate(() => Object.defineProperty(navigator,"share",{value:async()=>{throw new Error("cancelled")}}));
  await activate(button("Share"));
  const menu = page.getByRole("menu",{name:"Share to"});
  await menu.waitFor();
  assert.ok(await menu.evaluate(el => el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth));
  await activate(button("Share"));
  repriced = true;
  await visit("/best-bets");
  await activate(prop.getByText(pick.playerName));
  await page.getByText(/doesn’t match this saved pick/).waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(),/Fixture analysis from/);
  repriced = false;
  console.log("Pick expansion, collapse, cache, share bounds and repriced analysis checks passed");
  await visit("/elo");
  await page.locator('a[href="/elo/bos"]').waitFor();
  await checkLayout("elo");
  await activate(page.locator('a[href="/elo/bos"]'));
  await page.getByRole("heading",{name:homeTeam.name,exact:true}).waitFor();
  await checkLayout("team");
  photos.length = 0;
  const beforeRoster = calls.length;
  await visit("/players");
  const card = id => {
    const espnId = {alex:"201", sam:"202", missing:"204"}[id];
    return page.locator('a[href="' + (espnId ? "/nba/players/" + espnId : "/players/" + id) + '"]');
  };
  const checkPhoto = async (parent, src) => {
    const image = parent.locator('img[src="' + src + '"]');
    await image.scrollIntoViewIfNeeded();
    await image.evaluate(el => el.decode());
  };
  const arrival = page.locator('a[href="/nba/players/206"]');
  await checkPhoto(arrival, espn(206));
  await arrival.getByText("ESPN profile").waitFor();
  assert.equal(await card("espn_206").count(), 0);
  await checkPhoto(card("alex"), espn(201));
  await checkPhoto(card("sam"), nba(102));
  await checkPhoto(card("other"), nba(103));
  await card("missing").scrollIntoViewIfNeeded();
  for (const id of ["missing", "invalid"]) {
    await card(id).getByRole("img", {name:/no photo available/}).waitFor();
    assert.equal(await card(id).locator("img").count(), 0);
  }
  assert.deepEqual([...photos].sort(), [espn(201),espn(202),nba(102),nba(103),espn(204),nba(104),espn(206)].sort());
  assert.equal(calls.slice(beforeRoster).filter(c => c.startsWith("/api/players")).length, 1);
  const contrast = async () => {
    const code = card("other").getByText("NOP", {exact:true});
    const name = card("other").getByText("Alex East", {exact:true});
    assert.equal(await code.evaluate(el => getComputedStyle(el).color), await name.evaluate(el => getComputedStyle(el).color));
  };
  await contrast();
  await activate(page.locator(".lfg-theme-toggle"));
  await contrast();
  await activate(page.locator(".lfg-theme-toggle"));
  await checkLayout("player-photos");
  console.log("ID-matched photos, same-name separation, failed images and team colors passed");
  await page.getByPlaceholder(/Search players/).fill("West");
  await page.locator('a[href="/players/alex"]').waitFor({state:"hidden"});
  await page.locator('a[href="/players/sam"]').waitFor();
  await checkLayout("players");
  assert.ok(calls.some(c => c.includes("search=West")));
  const skip = page.locator('a[href="#main"]');
  await skip.focus();
  await skip.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "main");
  assert.equal(new URL(page.url()).hash, "");
  assert.equal(await page.getByPlaceholder(/Search players/).inputValue(), "West");
  await card("sam").waitFor();
  await activate(page.getByRole("link", { name:"Archived stats for Sam West" }));
  await page.getByRole("heading", {name:"Sam West",exact:true}).waitFor();
  await checkPhoto(page.locator("main"), nba(102));
  await text("Archived stats through Dec 15, 2026");
  assert.equal(await page.getByRole("link", {name:/View current stats/}).getAttribute("href"), "/nba/players/202");
  await page.locator(".lfg-shooting-split").last().waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /null|NaN|@ —/);
  const chart = page.getByRole("img",{name:/Player shot chart/});
  await chart.waitFor();
  assert.ok(await chart.evaluate(el => el.getBoundingClientRect().width <= el.parentElement.clientWidth+1));
  const windows = page.getByRole("group", {name:"Recent-games averaging window"});
  assert.ok(await windows.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  await checkLayout("profile");
  for (const n of [82,100]) {
    const option = windows.getByRole("button",{name:"Last "+n+" games",exact:true});
    assert.equal(await option.textContent(),String(n));
    await activate(option);
    await text("Only 21 games logged");
    assert.ok(calls.includes("/api/players/sam/recent-games?limit="+n+"&offset=0"));
  }
  await activate(button("Next 20 games"));
  await page.getByText(/Games 21–21 of 21/).waitFor();
  await activate(button("Zone"));
  await text("Aggregate zone");
  const gameRow = page.locator('tr[aria-pressed]');
  if (touch) await gameRow.locator("td").first().tap();
  else await gameRow.press("Enter");
  const shot = chart.locator(".isolated-shots circle");
  await shot.waitFor();
  assert.equal(await page.getByText("Aggregate zone").count(),0);
  assert.equal(await button("Zone").getAttribute("aria-pressed"),"false");
  await checkLayout("isolated-game");
  await activate(page.locator("main").getByRole("link", {name:/^←/}));
  await page.locator('a[href="/players/sam"]').waitFor();
  assert.equal(await page.getByPlaceholder(/Search players/).inputValue(), "West");
  assert.equal(await page.locator('a[href="/players/alex"]').count(), 0);
  await page.goForward();
  await page.getByRole("heading", {name:"Sam West",exact:true}).waitFor();
  await page.getByText(/Games 21–21 of 21/).waitFor();
  await shot.waitFor();
  assert.equal(await gameRow.getAttribute("aria-pressed"),"true");
  assert.equal(await button("Last 100 games").getAttribute("aria-pressed"),"true");
  assert.equal(calls.filter(c => c === "/api/players/sam/game-shots/fetch?gameId=west-20").length,1);
  await activate(button("← All shots"));
  await text("Aggregate zone");
  assert.equal(await button("Zone").getAttribute("aria-pressed"),"true");
  assert.equal(await gameRow.getAttribute("aria-pressed"),"false");
  await activate(button("Last 5 games"));
  assert.equal(await button("Last 5 games").getAttribute("aria-pressed"),"true");
  if (touch) {
    const theme = await page.locator(".lfg-theme-toggle").boundingBox();
    const feedback = await button("Send feedback").boundingBox();
    const nav = await page.locator(".lfg-nav").boundingBox();
    assert.ok(theme.x + theme.width <= feedback.x && feedback.y + feedback.height <= nav.y + nav.height,
      "feedback must stay in the header and clear the theme switch");
  }
  await activate(button("Send feedback"));
  const message = page.locator(".fb-form textarea");
  const email = page.locator('.fb-form input[type="email"]');
  const isFocused = el => el === document.activeElement;
  assert.ok(await message.evaluate(isFocused), "focus the message as soon as the form opens");
  await message.fill("Fixture only. No network submission.");
  await email.fill("fixture@example.test");
  await page.locator(".fb-panel").evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  assert.ok(await email.evaluate(isFocused), "keep email focused through the opening animation");
  assert.equal(await email.inputValue(), "fixture@example.test");
  assert.equal(await message.inputValue(), "Fixture only. No network submission.");
  await checkLayout("feedback");
  const panel = await page.locator(".fb-panel").boundingBox();
  assert.ok(panel.y >= 0 && panel.y + panel.height <= height + 1, "feedback extends beyond viewport");
  await activate(page.locator('.fb-form button[type="submit"]'));
  await text("Got it. Thanks.");
  assert.equal(feedbackSent.email, "fixture@example.test");
  assert.equal(feedbackSent.message, "Fixture only. No network submission.");
  if (width === 390 || width === 1280) {
    await activate(page.locator(".fb-close"));
    await page.waitForTimeout(400);
    await activate(button("Send feedback"));
    await message.fill("Keep my second draft.");
    await page.waitForTimeout(1600);
    assert.equal(await message.inputValue(), "Keep my second draft.");
  }
  await visit("/feedback");
  const guestInbox = "Operator access is required to view submissions.";
  await text(guestInbox);
  const unlockLink = page.getByRole("link",{name:"Open operator console"});
  assert.equal(await unlockLink.getAttribute("href"),"/admin");
  assert.equal(inboxReads,0);
  await activate(unlockLink);
  await button("Unlock").waitFor();
  rosterDown = true;
  await visit("/matchups");
  const retryRoster = button("Retry head-to-head");
  await retryRoster.waitFor();
  rosterDown = false;
  await activate(retryRoster);
  for (const name of ["East","West"]) {
    await page.getByRole("combobox").first().fill(name);
    await activate(page.getByRole("option").filter({hasText:name}).first());
  }
  await text("No shared shots for alex");
  await activate(page.getByTitle("Swap offense and defense"));
  await text("No shared shots for sam");
  await checkLayout("compare");
  if (width <= 1060) await activate(button("Open navigation"));
  await activate(page.locator('#lfg-nav-links a[href="/players"]'));
  await page.locator('a[href="/players/alex"]').waitFor();
  await page.goBack();
  await text("No shared shots for sam");
  await activate(button("Reset"));
  await page.getByRole("combobox").nth(1).waitFor();
  assert.equal(await page.getByTitle("Swap offense and defense").count(), 0);
  assert.ok(!calls.some(c => /billing|subscription|stripe|checkout/i.test(c)));
  if (width >= 1061) {
    // Reload to clear the empty result and render both matchup photos.
    withMatchup = true;
    await visit("/matchups");
    for (const name of ["East","West"]) {
      await page.getByRole("combobox").first().fill(name);
      await activate(page.getByRole("option").filter({hasText:name}).first());
    }
    for (const [off, def] of [[espn(201), nba(102)], [nba(102), espn(201)]]) {
      if (off === nba(102)) await activate(page.getByTitle("Swap offense and defense"));
      await checkPhoto(page.locator("main"), off);
      await checkPhoto(page.locator("main"), def);
      assert.deepEqual(await page.locator('main img[src*="/headshots/"]').evaluateAll(imgs => imgs.map(i => i.src)), [off, def]);
    }
  }
  console.log("Guest Elo, team, player search and matchup swap passed");
  await visit("/admin");
  const unlock = async token => {
    await page.getByLabel("Admin token",{exact:true}).fill(token);
    await activate(button("Unlock"));
  };
  await unlock("qa-invalid");
  await page.getByText(/Token rejected by the server/).waitFor();
  await activate(button("Lock"));
  await unlock("qa-local");
  await page.getByText(/Results are temporarily unavailable/).waitFor();
  adminDown = false;
  const recovered = page.waitForResponse(r => r.url().includes("/admin/results?") && r.ok());
  await activate(button("Try again"));
  await recovered;
  await text("No completed games with predictions");
  await activate(page.getByRole("button",{name:/Refresh experts/}));
  await text("Wrote 2 expert picks across 1 games.");
  await activate(page.getByRole("button",{name:/Pull box scores/}));
  await text("Wrote 4 player rows.");
  graded = true;
  await page.reload();
  await page.getByText("PROP WON", {exact:true}).waitFor();
  assert.equal(await page.locator(".lfg-grade-row").count(), 2);
  assert.match(await page.locator("main").innerText(), /100% · 1 decided · 1 push/);
  assert.equal(await page.getByText("No decided picks",{exact:true}).count(),3);
  assert.equal(await page.locator('[title*="1.0 3PM against the captured line"]').count(),1);
  await checkLayout("admin");
  await visit("/feedback");
  await text("Inbox zero. Nice.");
  await activate(page.getByRole("tab",{name:"Resolved"}));
  await text("Nothing resolved yet.");
  await checkLayout("inbox");
  await activate(page.getByRole("tab",{name:"All",exact:true}));
  await page.getByRole("alert").filter({hasText:"Inbox temporarily unavailable"}).waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /No feedback yet|Invalid rating|0 total/);
  invalidFeedback = false;
  await activate(page.getByRole("button",{name:/Refresh/}));
  await text("No feedback yet.");
  await visit("/admin");
  await activate(button("Lock"));
  await page.reload();
  await button("Unlock").waitFor();
  await checkLayout("locked");
  assert.equal(await page.evaluate(() => localStorage.getItem("hoopsniper.adminToken")),null);
  await visit("/feedback");
  await text(guestInbox);
  // Use a blank same-origin page to trigger real cross-tab storage events.
  const other = await context.newPage();
  await other.route("**/*", route => route.fulfill({contentType:"text/html",body:"<!doctype html>"}));
  await other.goto("/qa-local");
  await other.evaluate(() => localStorage.setItem("hoopsniper.adminToken","qa-local"));
  await text("Inbox zero. Nice.");
  const beforeLogout = inboxReads;
  await other.evaluate(() => localStorage.removeItem("hoopsniper.adminToken"));
  await text(guestInbox);
  assert.equal(inboxReads,beforeLogout);
  assert.equal(await page.getByRole("tablist").count(),0);
  await other.close();
  console.log("Guest inbox gate, malformed rating recovery and cross-tab logout passed");
  assert.deepEqual(errors,[]);
  console.log("Local operator rejection, 503 recovery, mocked refresh actions and relock passed");
  await context.close();
}
try {
  for (const [width, height, touch] of [[320,568,true], [390,844,true], [768,1024,true], [1280,900,false]]) {
    await checkFeatures(width, height, touch);
  }
} finally {
  await browser.close();
  server.httpServer.close();
}
