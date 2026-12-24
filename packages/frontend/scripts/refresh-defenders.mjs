// Node 24. Run from packages/frontend with "node scripts/refresh-defenders.mjs".
// A single season can be selected with --previous-only or --current-only.
// For a captured feed set TRACKING_INPUT to a directory containing:
// directory.json (ESPN active athletes), players.json (NBA commonallplayers),
// all.json and prevall.json (NBA regular-season league totals), with their
// matching all.h and prevall.h HTTP headers. Preserve the provider Date.
import { readFile, writeFile } from "node:fs/promises";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { strict as assert } from "node:assert";
import { identities, trackedRows } from "../api/defenders.ts";

const captured = process.env.TRACKING_INPUT;
const nba = "https://stats.nba.com/stats/";
const now = new Date();
const year = now.getUTCFullYear() - Number(now.getUTCMonth() < 9);
const label = y => y + "-" + String((y + 1) % 100).padStart(2, "0");
const current = label(year);

async function load(name, url) {
  if (captured) {
    const body = JSON.parse(await readFile(captured + "/" + name + ".json", "utf8"));
    const headers = name.endsWith("all") ? await readFile(captured + "/" + name + ".h", "utf8") : "";
    return { body, date: headers.split(/\r?\n/).filter(l => /^date: /i.test(l)).at(-1)?.slice(6) };
  }
  const headers = url.startsWith(nba) ? {
    Accept: "application/json", Origin: "https://www.nba.com", Referer: "https://www.nba.com/",
    "x-nba-stats-origin": "stats", "x-nba-stats-token": "true",
  } : undefined;
  const res = await fetch(url, { headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(60_000) });
  assert.ok(res.ok, name + " unavailable");
  return { body: await res.json(), date: res.headers.get("date") };
}

const directory = await load("directory", "https://sports.core.api.espn.com/v3/sports/basketball/nba/athletes?limit=1000&active=true");
const roster = await load("players", nba + "commonallplayers?LeagueID=00&IsOnlyCurrentSeason=1&Season=" + current);
const ids = identities(directory.body, roster.body, current);
const keys = [...ids.byEspn.keys()];
const positions = new Map(keys.map((id, index) => [id, index]));
assert.ok(keys.length >= 300, "Unexpectedly small active roster");

for (const previous of [false, true]) {
  const kind = previous ? "previous" : "current";
  if (process.argv.includes(previous ? "--current-only" : "--previous-only")) continue;
  const season = label(year - Number(previous));
  const { body, date } = await load(previous ? "prevall" : "all",
    nba + "leagueseasonmatchups?LeagueID=00&PerMode=Totals&Season=" + season + "&SeasonType=Regular%20Season");
  assert.ok(date && Number.isFinite(Date.parse(date)));
  const checked = new Date(date).toISOString();
  const { parameters } = body;
  assert.ok(parameters.SeasonYear === season && parameters.OffPlayerID === null && parameters.DefPlayerID === null);
  const table = body.resultSets.find(set => set.name === "SeasonMatchups");
  const off = table.headers.indexOf("OFF_PLAYER_ID");
  assert.ok(off >= 0 && table.rowSet.length > 0);
  const index = Map.groupBy(table.rowSet, r => String(r[off]));
  const aggregate = keys.map(id => {
    const scorer = ids.byEspn.get(id);
    const query = { parameters: { ...parameters, OffPlayerID: scorer.nba },
      resultSets: [{ ...table, rowSet: index.get(scorer.nba) ?? [] }] };
    return trackedRows(query, ids, scorer, season).map(m => {
      const tenths = Math.round(m.poss * 10);
      assert.equal(tenths / 10, m.poss);
      return [positions.get(m.id), m.games, m.seconds, tenths, m.fgm, m.fga, m.threeMade, m.threeAtt, m.ftm, m.fta];
    });
  });
  const rows = aggregate.reduce((n, chunk) => n + chunk.length, 0);
  assert.ok(rows > 0 && rows >= table.rowSet.length / 2, "Unexpectedly low coverage");
  const source = Buffer.from(JSON.stringify({ keys, aggregate, unavailable: ids.unavailable }));
  const compressed = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 10 } });
  assert.ok(brotliDecompressSync(compressed).equals(source));
  const snapshot = { season, checked, rows, data: compressed.toString("base64") };
  const path = new URL("../data/defenders-" + kind + ".json", import.meta.url);
  await writeFile(path, JSON.stringify(snapshot) + "\n");
  console.log(kind, season, checked, rows, "directional pairs", snapshot.data.length, "base64 bytes");
}
