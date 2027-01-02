import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccuracyLedger } from "../src/services/analytics/accuracy";
import type { SeasonRatings } from "../src/services/analytics/seasonElo";
import { publicSpread } from "../src/services/slates/publicModel";
import { buildServer } from "../src/server";
import type { DatabaseAvailability } from "../src/services/observability/databaseAvailability";

const iso = (n: number) => new Date(n).toISOString();
const tip = Date.parse("2026-12-26T18:00:00Z");
const game = { id: "123", home: "WSH", away: "POR", tip: iso(tip), homeWin: .56 };
function board(now: number, forecasts = [game], scores: unknown[] = [], stale = false, season = "2026-27") {
  return {
    read: (teamId?: string) => teamId ? { team: { history: scores } } : {
      checked: iso(now), season, stale, forecasts,
      rows: [{ teamId: "27", abbreviation: "WSH" }],
    },
  } as unknown as Pick<SeasonRatings, "read">;
}
const final = {
  gameId: "123", gameDate: iso(tip), isHome: true, opponent: { abbreviation: "POR" },
  selfScore: 103, oppScore: 107, expectedWinProb: .91,
};

test("observes public forecasts once, preserves the spread's own model and never backfills from a replay", async () => {
  let now = tip - 25 * 3600000;
  const dir = await mkdtemp(join(tmpdir(), "accuracy-"));
  const file = join(dir, "archive.json");
  const quote = jest.fn(async () => ({ book: "Sportsbook", homeLine: 5.5, observed: now }));
  const opts = { now: () => now, file, quote };
  const store = new AccuracyLedger(opts);
  try {
    await store.observe(board(now));
    expect(store.read()?.games[0]).toMatchObject({ homeWin: .56, captured: iso(now) });
    expect(quote).not.toHaveBeenCalled();
    now = tip - 3600000;
    const next = board(now, [{ ...game, homeWin: .5 }]);
    await Promise.all([store.observe(next), store.observe(next)]);
    expect(quote).toHaveBeenCalledTimes(1);
    const bet = {
      gameId: "db", gameLabel: "POR @ WAS", gameDate: game.tip, market: "spread" as const,
      side: "away" as const, bookLine: -6, bookSource: "Second", modelValue: 2, observedAt: iso(now), generatedAt: iso(now),
      edge: -4, score: 2, rationale: "do not expose",
    };
    await store.recordSpreads([{ ...bet, observedAt: iso(tip) }, { ...bet, side: "home" },
      { ...bet, generatedAt: undefined }, { ...bet, bookSource: "unknown" },
      { ...bet, generatedAt: iso(now - 1) }, { ...bet, generatedAt: iso(now + 1) }]);
    expect(store.read()?.games[0].spread).toBeUndefined();
    await store.recordSpreads([bet, { ...bet, bookLine: -5 }]);
    expect(store.read()?.games[0]).toMatchObject({
      homeWin: .56, experimental: { homeWin: .5, margin: 0, homeLine: 5.5, book: "Sportsbook" },
      spread: { homeLine: -6, book: "Second", side: "away" },
    });
    const restored = new AccuracyLedger(opts);
    await restored.restore();
    expect(restored.read()).toEqual(store.read());
    now = tip + 4 * 3600000;
    await restored.observe(board(now, [], [final, { ...final, gameId: "777" }]));
    const db = { allowRead: jest.fn(async () => false) } as unknown as DatabaseAvailability;
    const server = buildServer(db, undefined, undefined, restored);
    try {
      const res = await server.inject("/api/accuracy");
      expect(res.statusCode).toBe(200);
      expect(res.json().games).toHaveLength(1);
      expect(res.json().games[0]).toMatchObject({ final: { home: 103, away: 107 }, homeWin: .56 });
      expect(res.body).not.toContain("do not expose");
      expect(db.allowRead).not.toHaveBeenCalled();
      const denied = await server.inject("/api/admin/results");
      expect([401, 503]).toContain(denied.statusCode);
      expect(denied.headers["cache-control"]).toBe("private, no-store");
    } finally { await server.close(); }
    await writeFile(file, JSON.stringify({
      ...store.read(), games: [{ ...store.read()?.games[0], experimental: {
        ...store.read()?.games[0].experimental, observed: iso(tip - 1), captured: iso(tip - 1),
      } }],
    }));
    now = tip - 1000;
    const invalid = new AccuracyLedger(opts);
    await invalid.restore();
    expect(invalid.read()).toBeUndefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the observation clock determines whether a cached spread qualifies at the 24-hour boundary", async () => {
  const opens = tip - 24 * 3_600_000;
  let now = opens;
  const quote = jest.fn(async () => ({ book: "A", homeLine: -4, observed: now - 30_000 }));
  const store = new AccuracyLedger({ now: () => now, quote });
  await store.observe(board(now));
  expect(store.read()?.games[0].experimental).toBeUndefined();
  now += 30_000;
  await store.observe(board(now));
  expect(store.read()?.games[0].experimental).toMatchObject({
    observed: iso(opens), captured: iso(now), homeLine: -4,
  });
});

test("a stale feed, expired quote, clock rollover, wrong tip or team cannot generate a hit", async () => {
  let now = tip - 3600000;
  const quote = jest.fn(async () => ({ book: "A", homeLine: -4, observed: now - 61_000 }));
  const store = new AccuracyLedger({ now: () => now, quote });
  await store.observe(board(now, [game], [], true));
  expect(store.read()).toBeUndefined();
  await store.observe(board(now));
  expect(store.read()?.games[0].experimental).toBeUndefined();
  now += 30 * 60_000;
  quote.mockImplementationOnce(async () => {
    now = tip;
    return { book: "A", homeLine: -5, observed: tip - 1 };
  });
  await store.observe(board(now));
  expect(store.read()?.games[0].experimental).toBeUndefined();
  await store.observe(board(tip, [{ ...game, id: "222" }]));
  expect(store.read()?.games).toHaveLength(1);
  now = tip + 4 * 3600000;
  await store.observe(board(now, [], [{ ...final, opponent: { abbreviation: "ATL" } }]));
  expect(store.read()?.games[0]).toHaveProperty("void", true);
  expect(store.read()?.games[0].final).toBeUndefined();
});

test("requires opposing signed quotes on the scheduled teams, rejects live and mismatched events", async () => {
  jest.useFakeTimers({ now: tip - 60_000 });
  const pull = (home: string, away: string, name = "STATUS_SCHEDULED", teamIds?: [string, string], provider = "A") => async () => Response.json({
    header: {
      id: game.id, season: { type: 2 }, competitions: [{
        id: game.id, date: game.tip, status: { type: { name } },
        competitors: [
          { homeAway: "home", team: { id: "1", abbreviation: "WSH" } },
          { homeAway: "away", team: { id: "2", abbreviation: "POR" } },
        ],
      }],
    },
    // A missing injury report should only block player estimates.
    pickcenter: [{ provider: { name: provider }, spread: 5.5,
      ...(teamIds && { homeTeamOdds: { teamId: teamIds[0] }, awayTeamOdds: { teamId: teamIds[1] } }),
      pointSpread: {
        home: { close: { line: home } }, away: { close: { line: away } },
      },
    }],
  });
  try {
    for (const provider of ["unknown", "Implied", " BOOK ", ""]) {
      expect(await publicSpread(game, pull("+5.5", "-5.5", undefined, undefined, provider))).toBeUndefined();
    }
    expect(await publicSpread(game, pull("+5.5", "-5.5"))).toMatchObject({ homeLine: 5.5 });
    expect(await publicSpread(game, pull("-3", "+3"))).toMatchObject({ homeLine: -3 });
    expect(await publicSpread(game, pull("-3", "+3", undefined, ["1", "2"]))).toMatchObject({ homeLine: -3 });
    expect(await publicSpread(game, pull("-3", "+3", undefined, ["2", "1"]))).toBeUndefined();
    expect(await publicSpread(game, pull("-3", "+3", undefined, ["1", "3"]))).toBeUndefined();
    expect(await publicSpread(game, pull("-5.5", "-5.5"))).toBeUndefined();
    expect(await publicSpread(game, pull("5.5", "-5.5"))).toBeUndefined();
    expect(await publicSpread({ ...game, tip: iso(tip + 1) }, pull("+3", "-3"))).toBeUndefined();
    expect(await publicSpread({ ...game, home: "BOS" }, pull("+3", "-3"))).toBeUndefined();
    await expect(publicSpread(game, pull("-3", "+3", "STATUS_IN_PROGRESS"))).rejects.toThrow();
    jest.setSystemTime(tip);
    expect(await publicSpread(game, pull("-3", "+3"))).toBeUndefined();
  } finally { jest.useRealTimers(); }
});

test("persists the old season before replacing the active file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "accuracy-season-"));
  let now = tip - 25 * 3_600_000;
  const file = join(dir, "accuracy-v1.json");
  const store = new AccuracyLedger({ file, now: () => now });
  try {
    await store.observe(board(now));
    now += 365 * 86_400_000;
    await store.observe(board(now, [], [], false, "2027-28"));
    expect(store.read()).toMatchObject({ season: "2027-28", games: [] });
    const old = JSON.parse(await readFile(join(dir, "accuracy-v1.2026-27.json"), "utf8"));
    expect(old.games).toHaveLength(1);
    expect(old.games[0]).toMatchObject({ id: game.id, homeWin: game.homeWin });
    expect(JSON.parse(await readFile(file, "utf8")).season).toBe("2027-28");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("keeps an unreadable or inconsistent archive intact when observing new games", async () => {
  const dir = await mkdtemp(join(tmpdir(), "accuracy-preserve-"));
  const now = tip - 25 * 3_600_000;
  const file = join(dir, "accuracy-v1.json");
  try {
    for (const content of ["{", JSON.stringify({
      season: "2026-27", checked: iso(now + 1000), started: iso(now), games: [],
    })]) {
      await writeFile(file, content);
      const store = new AccuracyLedger({ file, now: () => now });
      await store.restore();
      await store.observe(board(now));
      expect(store.read()?.volatile).toBe(true);
      expect(store.read()?.games).toHaveLength(1);
      expect(await readFile(file, "utf8")).toBe(content);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
