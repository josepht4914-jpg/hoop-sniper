// Two real tabs in a single browser context. Deterministic clocks and blocked
// outbound requests let the CI runner exercise a full hour without live SQL.
import assert from "node:assert/strict";
import { preview } from "vite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  preview: { host: "127.0.0.1", port: 4308 },
});
const baseURL = server.resolvedUrls.local[0];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
const start = Date.parse("2026-12-26T17:00:00Z");
const minute = 60_000;
const tick = d => new Date(start + d * minute).toISOString();
const tip = new Date(start + 54 * minute + 15_000).toISOString();
const prices = [
  {line:21,mid:24,version:"v36",observed: -3},
  {line:22,mid:24,version:"v36",observed: 12},
  {line:22,mid:25,version:"v37",observed: 42},
];
const pick = i => {
  const {line,mid,version,observed} = prices[i];
  return { gameId:"g", gameLabel:"DAL @ BOS", gameDate:tip, playerId:"p", playerName:"QA Player",
    teamAbbr:"BOS", stat:"points", side:"over", bookLine:line, bookSource:"QA",
    modelLow:18, modelMid:mid, modelHigh:29, edge:mid-line, strengthTier:"moderate", score:2,
    expertAgree:0,expertDisagree:0,generatedAt:tick(i === 2 ? 40 : -4), observedAt:tick(observed),
    projectionVersion:version, sharpAgreement:false, rationale:"QA profile" };
};
const errors = [];
let version = 0;
async function newReader(context, width) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height: 844 });
  page.setDefaultTimeout(6500);
  page.on("pageerror", err => errors.push(err.message));
  const calls = { board:0,analysis:0 };
  const visible = flag => page.evaluate(flag => {
    Object.defineProperty(document,"hidden",{value:!flag,configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
    if (flag) window.dispatchEvent(new Event("focus"));
  },flag);
  await page.addInitScript(() => {
    Object.defineProperty(document,"hidden",{value:false,configurable:true});
  });
  let replyVersion;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(baseURL).origin) return route.abort();
    if (url.pathname === "/api/games/best-bets") {
      calls.board++;
      return route.fulfill({json:{data:[pick(version)],gameBets:[],totalQualifying:1,totalQualifyingGames:0}});
    }
    if (url.pathname === "/api/picks/analysis") {
      calls.analysis++;
      const i = replyVersion ?? version;
      return route.fulfill({json:{source:pick(i), analysis:"Analysis for revision "+i, experts:[],relatedExperts:[]}});
    }
    if (url.pathname.startsWith("/api/")) {
      errors.push("Unexpected request "+url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/best-bets");
  const card = page.locator(".lfg-bet-row");
  await card.waitFor();
  const expand = () => card.press("Enter");
  const label = i => page.getByText("Analysis for revision "+i,{exact:true});
  return {page, card, calls, visible, expand, label, reply:i => {replyVersion=i;}};
}
try {
  const context = await browser.newContext({ baseURL, timezoneId:"America/Chicago", serviceWorkers:"block" });
  await context.clock.install({time:new Date(start)});
  await context.clock.pauseAt(new Date(start+1000));
  const advance = min => context.clock.fastForward(min * minute);
  const a = await newReader(context,1440);
  const b = await newReader(context,390);
  await b.visible(false);
  await a.expand();
  await a.label(0).waitFor();
  assert.equal(await b.card.getAttribute("aria-expanded"),"false");
  version = 1;
  await advance(16);
  await a.page.locator('.lfg-bet-row[aria-expanded="false"]').waitFor();
  assert.equal(await a.label(0).count(),0);
  assert.equal(a.calls.board,2);
  assert.equal(b.calls.board,1);
  console.log("Two tabs: a new line evicted the old analysis, hidden tab made no board requests");
  // The price changed, but the forecast issue time stayed the same.
  a.reply(0);
  await a.expand();
  await a.page.getByRole("alert").filter({hasText:/doesn’t match/}).waitFor();
  assert.equal(await a.label(0).count(),0);
  a.reply(undefined); // Subsequent requests follow the current board revision.
  await a.expand();
  await a.expand();
  await a.label(1).waitFor();
  await b.visible(true);
  await b.card.getByText(/22\.0/).first().waitFor();
  assert.equal(b.calls.board,2,"visibility and focus should coalesce");
  const refreshed = a.page.waitForResponse(r=>r.url().includes("/api/games/best-bets"));
  await advance(16);
  await refreshed;
  assert.equal(await a.card.getAttribute("aria-expanded"),"true");
  await a.label(1).waitFor();
  assert.equal(a.calls.analysis,3);
  console.log("Same price input preserved reading position. Repricing rejected cached prose and recovered");
  version = 2;
  await advance(16);
  await a.page.locator('.lfg-bet-row[aria-expanded="false"]').waitFor();
  assert.equal(await a.label(1).count(),0,"same line with a changed model should retire its old explanation");
  await a.expand();
  await a.label(2).waitFor();
  const beforeTip = a.calls.board;
  await advance(6);
  // The clock started one second past the minute. The pick must still
  // be shareable at 17:54:14.999 and close at 17:54:15 without polling.
  await context.clock.fastForward(13_999);
  await a.page.getByRole("button",{name:"Share",exact:true}).waitFor();
  assert.equal(await a.page.getByRole("region",{name:"Archived picks"}).count(),0);
  await context.clock.fastForward(1);
  await a.page.getByRole("region",{name:"Archived picks"}).waitFor();
  assert.equal(await a.page.getByRole("button",{name:"Share",exact:true}).count(),0);
  assert.equal(a.calls.board,beforeTip,"local tip lock should require zero reads");
  assert.deepEqual(errors,[]);
  console.log("Changed model with an identical line and clock-only archive at tip passed");
} finally {
  await browser.close();
  server.httpServer.close();
}
