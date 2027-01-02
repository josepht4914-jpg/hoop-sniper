import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../../src/server";
import { ModelReview } from "../../src/services/analytics/modelReview";
import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";
import type { PostgameBox } from "../../src/services/analytics/postgameBox";
import type { DatabaseAvailability } from "../../src/services/observability/databaseAvailability";
import type { Snapshot } from "../../src/services/slates/slateInputs";
import type { BestBetsResult } from "../../src/services/bestBets/computeBestBets";

// The independent total estimator has its own history tests. Here we test
// how the review worker stores a projection and a separately timed quote.
jest.mock("../../src/services/analytics/seasonTotal", () => ({ seasonTotal: () => 218.5 }));

const hour = 3600000;
const tip = Date.parse("2026-12-27T01:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const fixture = { id: "123", home: "CHI", away: "DET", tip: iso(tip) };
const captured = iso(tip - 3 * hour);
const score = { home: 106, away: 115 };
const odds = { home: -115, away: 105 };
const prices = (time: number) => ({ book: "Test book", total: 219.5, observed: iso(time), odds });
const ratings = { read: () => undefined };

type History = NonNullable<Parameters<ModelReview["tick"]>[0]>;
function feed(now: number, final?: typeof score): History {
  return {
    checked: iso(now),
    started: captured,
    stale: false,
    season: "2026-27",
    volatile: false,
    games: [
      {
        ...fixture,
        captured,
        homeWin: 0.53,
        final,
        experimental: {
          captured,
          homeWin: 0.53,
          margin: 1.2,
          homeLine: -2,
          book: "Book A",
          observed: captured,
        },
      },
    ],
  };
}
function slate(generatedAt: string, pts: number): Snapshot {
  const stats = { pts, reb: 3, ast: 2 };
  const basis = {
    games: 15,
    season: { ...stats, min: 21 },
    priorPct: 5,
    prior: "G" as const,
    court: 0,
    backToBackPct: 0,
    base: stats,
    min: 24,
    shots: { fga: 13, fgm: 6, tpa: 6, tpm: 2.3, fta: 4 },
    out: ["Teammate"],
    rotation: { minutes: 26, games: 2, absences: ["Teammate"] },
  };
  return {
    ...fixture,
    generatedAt,
    phase: "pregame",
    source: "public",
    players: [
      { name: "Visiting guard", id: "88", team: "DET", ...stats, basis },
      { name: "Home player", id: "23", team: "CHI", ...stats, basis },
    ],
  };
}
function box(pts = 28, home = 106): PostgameBox {
  return {
    id: fixture.id,
    home: { team: "CHI", pts: home },
    away: { team: "DET", pts: 115 },
    players: [
      { name: "Visiting guard", id: "88", team: "DET", pts, reb: 2, ast: 3, threes: 5, min: 32, dnp: false },
      { name: "Home player", id: "23", team: "CHI", dnp: true, reason: "Inactive" },
    ],
  };
}
function detail(review: ModelReview, key = fixture.id) {
  const game = review.read(key);
  if (!game || !("rows" in game)) throw Error("Missing review");
  return game;
}
function overview(review: ModelReview) {
  const result = review.read();
  if (!result?.checks) throw Error("Missing overview");
  return result;
}

describe("forward-only review archive", () => {
  let folder: string, now: number;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "review-"));
    now = tip - 2 * hour;
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test("restores revised pregame forecasts, counts only the final version and serves the results without SQL", async () => {
    const fetchBox = jest.fn(async () => box());
    const opts = { folder, now: () => now, box: fetchBox, prices: async () => prices(now) };
    const first = new ModelReview(opts);
    await first.tick(feed(now), [slate(captured, 15)], ratings);
    now += hour;
    const revised = slate(iso(now), 18);
    await first.tick(feed(now), [revised], ratings);
    await first.tick(feed(now), [revised, slate(captured, 16)], ratings);
    const worker = new ModelReview(opts);
    await worker.restore();
    expect(detail(worker).rows).toEqual(detail(first).rows);
    now = tip + 4 * hour;
    await worker.tick(feed(now, score), [slate(iso(tip - 1), 30)], ratings);
    const { rows } = detail(worker);
    const points = rows.filter((r) => r.playerId === "88" && r.market === "points");
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ predicted: 15, previous: true });
    expect(points[1]).toMatchObject({
      predicted: 18,
      actual: 28,
      error: 10,
      minutesDelta: 6,
      rateDelta: 4,
      result: "Projection",
      out: ["Teammate"],
      rotation: { minutes: 26 },
    });
    expect(rows.filter((r) => r.playerId === "23").map((r) => r.result)).toEqual(Array(10).fill("Void"));
    expect(rows.find((r) => r.market === "pra" && !r.previous && r.playerId === "88")?.actual).toBe(33);
    expect(rows.find((r) => r.market === "threes" && !r.previous && r.playerId === "88")?.actual).toBe(5);
    expect(rows.find((r) => r.market === "winner")).toMatchObject({
      captured,
      predicted: 0.53,
      result: "Lost",
      odds: { ...odds, observed: iso(tip - 2 * hour) },
    });
    expect(rows.find((r) => r.market === "margin")).toMatchObject({ pick: "away", cover: 11, result: "Won" });
    expect(rows.find((r) => r.market === "total")).toMatchObject({
      actual: 221,
      line: 219.5,
      result: "Lost",
    });
    expect(overview(worker).checks.filter((c) => c.market === "points")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ paired: true, observations: 1, bias: 10, status: "collecting" }),
        expect.objectContaining({ paired: false, observations: 1, bias: 10, status: "collecting" }),
      ]),
    );
    const restored = new ModelReview(opts);
    await restored.restore();
    await restored.tick(feed(now, score), []);
    expect(fetchBox).toHaveBeenCalledTimes(1);
    expect(overview(restored).history).toEqual(overview(worker).history);
    expect(overview(restored).volatile).toBe(false);
    const db = { allowRead: jest.fn(async () => false) } as unknown as DatabaseAvailability;
    const app = buildServer(db, undefined, undefined, undefined, restored);
    try {
      const list = await app.inject("/api/reviews");
      expect(list.statusCode).toBe(200);
      expect(list.json().games).toEqual([expect.objectContaining({ id: "123", final: score, box: true })]);
      expect(list.body).not.toContain("Visiting guard");
      const event = await app.inject("/api/reviews?game=123");
      expect(event.statusCode).toBe(200);
      expect(event.json().rows).toHaveLength(rows.length);
      expect((await app.inject("/api/reviews?game=999")).statusCode).toBe(404);
      expect((await app.inject("/api/reviews?game=not-an-id")).statusCode).toBe(400);
      expect((await app.inject("/api/reviews?game=123&game=124")).statusCode).toBe(400);
      expect(db.allowRead).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  test("retries missing prices after restart, preserves the first prediction and restores the later quote", async () => {
    const firstTime = now;
    const quote = jest.fn(async () => (now === firstTime ? undefined : prices(now)));
    const opts = { folder, now: () => now, prices: quote };
    const first = new ModelReview(opts);
    await first.tick(feed(now), [], ratings);
    const total = (review: ModelReview) => detail(review).rows.find((r) => r.market === "total");
    expect(total(first)?.line).toBeUndefined();
    expect(total(first)?.captured).toBe(iso(firstTime));
    now += hour;
    const second = new ModelReview(opts);
    await second.restore();
    await second.tick(feed(now), [], ratings);
    expect(total(second)).toMatchObject({ captured: iso(firstTime), line: 219.5, observed: iso(now) });
    expect(detail(second).rows.find((r) => r.market === "winner")).toMatchObject({
      captured,
      odds: { ...odds, observed: iso(now) },
    });
    const reloaded = new ModelReview(opts);
    await reloaded.restore();
    expect(overview(reloaded).volatile).toBe(false);
    expect(detail(reloaded).rows).toEqual(detail(second).rows);
    now += hour / 2;
    await reloaded.tick(feed(now), [], ratings);
    expect(quote).toHaveBeenCalledTimes(2);
    expect(total(reloaded)?.observed).toBe(iso(firstTime + hour));
  });

  test("a delayed score or box never becomes a zero, and a corrected final invalidates the old box", async () => {
    const fetchBox = jest
      .fn<Promise<PostgameBox | null>, []>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(box())
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(box(25, 116));
    const worker = new ModelReview({ now: () => now, box: fetchBox });
    await worker.tick(feed(now), [slate(captured, 17)]);
    now = tip + 4 * hour;
    await worker.tick(undefined, []);
    await worker.tick({ ...feed(now), stale: true }, []);
    expect(overview(worker).stale).toBe(true);
    expect(detail(worker).rows.every((r) => r.result === "Pending")).toBe(true);
    expect(fetchBox).not.toHaveBeenCalled();
    await worker.tick(feed(now, score), []);
    const guard = () => detail(worker).rows.find((r) => r.playerId === "88" && r.market === "points");
    expect(guard()?.result).toBe("No stats");
    expect(overview(worker).checks.some((c) => c.market === "points")).toBe(false);
    now += hour;
    await worker.tick(feed(now, score), []);
    expect(guard()?.actual).toBe(28);
    now += hour;
    const correction = { ...score, home: 116 };
    await worker.tick(feed(now, correction), []);
    expect(guard()?.actual).toBeUndefined();
    expect(detail(worker).rows.find((r) => r.market === "winner")?.result).toBe("Won");
    now += hour;
    await worker.tick(feed(now, correction), []);
    expect(guard()?.actual).toBe(25);
    expect(overview(worker).checks.find((c) => c.market === "points")?.bias).toBe(8);
  });

  test("keeps the first Best Bets line and distinguishes matchup forecasts and pushes", async () => {
    const worker = new ModelReview({ now: () => now, box: async () => box() });
    await worker.tick(feed(now), []);
    const shared = {
      gameId: "db-1",
      generatedAt: captured,
      projectionVersion: "v34",
      gameLabel: "DET @ CHI",
      gameDate: fixture.tip,
      bookSource: "Book",
      score: 2,
      edge: 5,
      rationale: "private note",
    };
    const bets: BestBetsResult = {
      totalQualifying: 1,
      totalQualifyingGames: 2,
      data: [
        {
          ...shared,
          playerId: "db-guard",
          playerName: "Visiting guard",
          teamAbbr: "DET",
          headshotUrl: null,
          stat: "points",
          bookLine: 20.5,
          observedAt: captured,
          modelLow: 13,
          modelHigh: 34,
          modelMid: 25,
          side: "over",
          sharpAgreement: false,
          expertAgree: 2,
          expertDisagree: 0,
          expertTopRationale: null,
          strengthTier: "strong",
        },
      ],
      gameBets: [
        { ...shared, market: "total", bookLine: 221, side: "over", modelValue: 226, observedAt: captured },
        { ...shared, market: "spread", bookLine: 4.5, side: "away", modelValue: -9.5, observedAt: captured },
      ],
    };
    worker.best(bets);
    bets.data[0].bookLine = 29;
    bets.gameBets[0].bookLine = 223;
    worker.best(bets);
    worker.matchup(
      "CHI",
      "DET",
      fixture.tip,
      {
        impliedMargin: -7,
        impliedTotal: 226,
        homeWinProb: 0.25,
        markets: {
          observedAt: captured,
          homeSpread: 4.5,
          spreadBook: "Book",
          total: 222.5,
          totalBook: "Book",
        },
      },
      [
        {
          name: "Visiting guard",
          team: "away",
          projectionVersion: "v34",
          projections: [
            {
              stat: "assists",
              mid: 4,
              baseline: 5,
              factors: [{ label: "Pace", delta: -1 }],
              bookLine: { value: 2.5, book: "Book", capturedAt: captured },
            },
          ],
        },
      ],
      captured,
    );
    now = tip + 4 * hour;
    await worker.tick(feed(now, score), []);
    const rows = detail(worker).rows;
    expect(rows.filter((r) => r.model.startsWith("Best Bets"))).toHaveLength(3);
    expect(rows.filter((r) => r.model === "Best Bets v34").map(r => r.generated)).toEqual(Array(3).fill(captured));
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ market: "total", line: 221, result: "Push" }),
        expect.objectContaining({ market: "margin", line: 4.5, cover: 4.5, result: "Won" }),
        expect.objectContaining({ market: "points", line: 20.5, result: "Won" }),
        expect.objectContaining({ model: "Matchup v34", market: "winner", predicted: 0.25, result: "Won" }),
        expect.objectContaining({
          market: "assists",
          actual: 3,
          result: "Won",
          factors: [{ label: "Pace", delta: -1 }],
        }),
      ]),
    );
    expect(JSON.stringify(rows)).not.toContain("private note");
  });

  test("repricing a Matchup prop keeps its issue time and grades only the latest verified quote", async () => {
    const opts = { folder, now: () => now, box: async () => box() };
    let worker = new ModelReview(opts);
    await worker.tick(feed(now), []);
    const quote = (line?: number, observed = now, mid = 18, isPregame = true) =>
      worker.matchup("CHI", "DET", fixture.tip, undefined, [{
        name: "Visiting guard", team: "away", projectionVersion: "v35",
        projections: [{
          stat: "points", mid, leaning: line && line > mid ? "under" : "over",
          bookLine: line == null ? null : { value: line, book: "Book", capturedAt: iso(observed), isPregame },
        }],
      }], captured);
    const props = () => detail(worker).rows.filter(r => r.model === "Matchup v35");
    quote();
    now += 60_000;
    const firstPrice = now;
    quote(15);
    expect(props()).toHaveLength(2);
    expect(props()[0]).toMatchObject({ predicted: 18, previous: true, generated: captured });
    expect(props()[0].line).toBeUndefined();
    expect(props()[1]).toMatchObject({
      predicted: 18, generated: captured, captured: iso(now), observed: iso(now), line: 15, pick: "over",
    });
    expect(props()[1].adjusted).toBeUndefined();
    now += 60_000;
    quote(15); // Same quote with a newer download time.
    quote(21, firstPrice + 1); // A delayed price must not flip the pick.
    quote(16, firstPrice);
    quote(16, firstPrice - 1);
    quote(16, now + 1);
    quote(16, now, 19);
    quote(16, now, 18, false);
    expect(props()).toHaveLength(2);
    expect(props()[1]).toMatchObject({
      generated: captured, observed: iso(now), captured: iso(now), line: 15, pick: "over",
    });
    await worker.close();
    // Simulate a previous decision that has since expired. Repricing
    // must not remove or recalculate it.
    const path = join(folder, "123.json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    Object.assign(saved.rows.at(-1), { adjusted: 18.5, rule: "Bias" });
    await writeFile(path, JSON.stringify(saved));
    worker = new ModelReview(opts);
    await worker.restore();
    quote(21, now - 1);
    expect(props()).toHaveLength(2);
    expect(props()[1]).toMatchObject({ observed: iso(now), line: 15, pick: "over" });
    now += 60_000;
    quote(21);
    now = tip + 4 * hour;
    await worker.tick(feed(now, score), []);
    expect(props()).toHaveLength(3);
    expect(props()[1].previous).toBe(true);
    expect(props()[2]).toMatchObject({
      generated: captured, predicted: 18, adjusted: 18.5, rule: "Bias", line: 21, pick: "under", result: "Lost",
    });
    expect(overview(worker).checks.find(c => c.model === "Matchup v35")).toMatchObject({ observations: 1 });
  });

  test("legacy Best Bets remain reviewable but never join calibration after restart", async () => {
    await writeFile(join(folder, "123.json"), JSON.stringify({
      ...fixture,
      rows: [
        { model: "Best Bets v34", market: "margin", predicted: -8, line: 2, captured },
        { model: "Best Bets v35", market: "margin", predicted: -8, line: 2, book: "Book", captured, generated: captured },
        { model: "Best Bets legacy", market: "total", predicted: 214, line: 211, captured, generated: captured },
      ],
    }));
    const worker = new ModelReview({ folder, now: () => now, box: async () => null });
    await worker.restore();
    now = tip + 4 * hour;
    await worker.tick(feed(now, score), []);
    expect(detail(worker).rows.filter(r => r.model.startsWith("Best Bets")).map(r => r.result))
      .toEqual(["Won", "Won", "Won"]);
    expect(overview(worker).checks.map(c => c.model)).toEqual(["Season Elo v1", "Season Elo v1"]);
  });

  test("preserves Board, Matchup and Public versions without relabeling old snapshots", async () => {
    const worker = new ModelReview({ now: () => now, box: async () => box() });
    const oldBoard: Snapshot = { ...slate(captured, 16), source: "model" };
    const current = { ...oldBoard, projectionVersion: PLAYER_PROJECTION_VERSION };
    await worker.tick(feed(now), [oldBoard, current, slate(captured, 17)]);
    worker.matchup("CHI", "DET", fixture.tip, {
      projectionVersion: PLAYER_PROJECTION_VERSION, homeWinProb: 0.4, impliedTotal: 202, impliedMargin: -6,
    }, [], captured);
    now = tip + 4 * hour;
    await worker.tick(feed(now, score), []);
    const models = overview(worker).checks.map(c => c.model);
    expect(models).toEqual(expect.arrayContaining([
      "Board v34", "Board " + PLAYER_PROJECTION_VERSION, "Matchup " + PLAYER_PROJECTION_VERSION,
      "Public v2", "Season Elo v1",
    ]));
  });

  test("future snapshots and requests finishing at tip cannot introduce a postgame price or prediction", async () => {
    const worker = new ModelReview({
      now: () => now,
      prices: async () => {
        now = tip;
        return prices(now);
      },
    });
    await worker.tick(feed(now), [slate(iso(now + hour), 99)], ratings);
    worker.matchup(
      "CHI",
      "DET",
      fixture.tip,
      { impliedTotal: 220, impliedMargin: 2, homeWinProb: 0.55 },
      [],
      captured,
    );
    await worker.tick(feed(now), [slate(captured, 99)]);
    const rows = detail(worker).rows;
    expect(rows.every((r) => !r.odds && !r.name && r.market !== "total")).toBe(true);
    const changed = feed(now);
    changed.games[0].tip = iso(tip + hour);
    await worker.tick(changed, []);
    expect(worker.read("123")).toBeUndefined();
    expect(overview(worker).games).toHaveLength(0);
  });

  test("applies a passed correction only to subsequent fresh forecasts and resets it next season", async () => {
    const worker = new ModelReview({ now: () => now, box: async () => null });
    // Artificially persistent scoring bias makes both candidates pass.
    // Five games per evening, 20 evenings for training and 30 for testing.
    const firstTip = tip - 50 * 24 * hour;
    for (let day = 0; day < 50; day++) {
      const gameTip = firstTip + day * 24 * hour;
      now = gameTip + 4 * hour;
      const daily = feed(now, score);
      const stamp = iso(gameTip - hour);
      daily.games = Array.from({ length: 5 }, (_, i) => ({
        ...daily.games[0],
        id: String(1000 + 5 * day + i),
        tip: iso(gameTip),
        captured: stamp,
        experimental: { ...daily.games[0].experimental!, captured: stamp, observed: stamp },
      }));
      await worker.tick(daily, []);
    }
    const winner = overview(worker).checks.find((c) => c.market === "winner");
    expect(winner).toMatchObject({ status: "validated", adjustment: -0.02, testGames: 150 });
    expect(
      overview(worker)
        .history.filter((h) => h.market === "winner")
        .map((h) => h.status),
    ).toEqual(["validated", "testing", "collecting"]);
    const past = detail(worker, "1249");
    expect(past.rows.every((r) => r.adjusted === undefined)).toBe(true);
    // The capture clock must be strictly later than the validation decision.
    const simultaneous = feed(now);
    simultaneous.games[0] = { ...simultaneous.games[0], id: "125", captured: iso(now) };
    await worker.tick(simultaneous, []);
    expect(detail(worker, "125").rows[0].adjusted).toBeUndefined();
    now += 60_000;
    const next = feed(now);
    next.games[0].captured = iso(now);
    delete next.games[0].experimental;
    await worker.tick(next, []);
    expect(detail(worker).rows[0]).toMatchObject({ predicted: 0.53, rule: "Bias", adjusted: 0.51 });
    expect(overview(worker).checks.find((c) => c.market === "winner")?.games).toBe(250);
    now += 60_000;
    next.games[0] = { ...next.games[0], id: "124", captured: iso(now) };
    await worker.tick({ ...next, stale: true }, []);
    expect(detail(worker, "124").rows[0].adjusted).toBeUndefined();
    now = Date.parse("2027-09-10T12:00:00Z");
    await worker.tick({ ...next, season: "2027-28", checked: iso(now), games: [] }, []);
    expect(overview(worker)).toMatchObject({ checks: [], games: [], history: [] });
  });

  test("a revised result cannot turn a rejected trial into a pass after restart", async () => {
    const opts = { folder, now: () => now, box: async () => null };
    const worker = new ModelReview(opts);
    const firstTip = tip - 50 * 24 * hour;
    let correction: History | undefined;
    for (let day = 0; day < 50; day++) {
      const gameTip = firstTip + day * 24 * hour;
      now = gameTip + 4 * hour;
      const daily = feed(now, score);
      // An evenly split first test window fails when the original is 50%.
      // The other two windows overwhelmingly favor the correction.
      daily.games = Array.from({ length: 5 }, (_, i) => ({
        ...daily.games[0],
        id: String(1000 + 5 * day + i),
        tip: iso(gameTip),
        captured: iso(gameTip - hour),
        experimental: undefined,
        homeWin: day >= 20 ? 0.5 : 0.53,
        final: day >= 20 && day < 30 && i < 2 + day % 2 ? { home: 116, away: 115 } : score,
      }));
      if (day === 29) correction = { ...daily, games: [{ ...daily.games[0], final: score }] };
      await worker.tick(daily, []);
    }
    expect(overview(worker).checks[0]).toMatchObject({ status: "rejected", testGames: 150 });
    // Even when the public history display has moved past the rejection,
    // the full seasonal decision log must remain authoritative.
    const path = join(folder, "history.json");
    const history = JSON.parse(await readFile(path, "utf8"));
    const otherDecisions = Array.from({ length: 100 }, (_, i) => ({
      at: iso(now), market: "total", model: "Other " + i, status: "testing", adjustment: 0,
    }));
    await writeFile(path, JSON.stringify([...otherDecisions, ...history]));
    now += 60_000;
    const restored = new ModelReview(opts);
    await restored.restore();
    await restored.tick({ ...correction!, checked: iso(now) }, []);
    expect(detail(restored, "1145").final).toEqual(score);
    expect(overview(restored).checks[0]).toMatchObject({ status: "rejected", adjustment: 0 });
    expect(overview(restored).history).toEqual(otherDecisions);
  });

  test("changing the original training cohort cannot silently refit a trial after restart", async () => {
    const opts = { folder, now: () => now, box: async () => null };
    const worker = new ModelReview(opts);
    let correction: History | undefined;
    for (let day = 0; day < 21; day++) {
      const gameTip = tip - (22 - day) * 24 * hour;
      now = gameTip + 4 * hour;
      const daily = feed(now, score);
      // 51 home wins in training, then five away wins in the first test slate.
      daily.games = Array.from({ length: 5 }, (_, i) => ({
        ...daily.games[0], id: String(1000 + 5 * day + i),
        tip: iso(gameTip), captured: iso(gameTip - hour), experimental: undefined,
        homeWin: 0.5, final: 5 * day + i < 51 ? { home: 116, away: 115 } : score,
      }));
      if (day === 0) correction = { ...daily, games: [{ ...daily.games[0], final: score }] };
      await worker.tick(daily, []);
    }
    expect(overview(worker).checks[0]).toMatchObject({ status: "testing", candidate: 0.005 });
    now += 60_000;
    const restored = new ModelReview(opts);
    await restored.restore();
    await restored.tick({ ...correction!, checked: iso(now) }, []);
    expect(overview(restored).checks[0]).toMatchObject({ status: "rejected", adjustment: 0 });
  });

  test("a corrupt event file is preserved and marked unavailable for durable updates", async () => {
    const file = join(folder, "123.json");
    await writeFile(file, "{corrupt");
    const worker = new ModelReview({ folder, now: () => now });
    await worker.restore();
    await worker.tick(feed(now), []);
    expect(overview(worker).volatile).toBe(true);
    expect(await readFile(file, "utf8")).toBe("{corrupt");
  });
});

test("a standalone public slate can settle from a verified final without a season rating", async () => {
  let now = tip - hour;
  const review = new ModelReview({ now: () => now, box: async () => box() });
  await review.tick(undefined, [slate(captured, 14)]);
  expect(detail(review).rows).toHaveLength(10);
  now = tip + 4 * hour;
  await review.tick(undefined, []);
  expect(detail(review).rows[0]).toMatchObject({ actual: 28, error: 14 });
  expect(overview(review).stale).toBe(true);
});

test("only sufficiently populated comparison groups appear and each fixture gets a vote", async () => {
  let now = tip - 14 * 24 * hour;
  const review = new ModelReview({ now: () => now, box: async () => null });
  for (let i = 0; i < 10; i++) {
    now += 24 * hour;
    const daily = feed(now, score);
    daily.games[0] = {
      ...daily.games[0],
      id: String(i + 100),
      tip: iso(now - 4 * hour),
      captured: iso(now - 5 * hour),
      experimental: undefined,
    };
    await review.tick(daily, []);
    if (i === 8) expect(overview(review).patterns).toHaveLength(0);
  }
  expect(overview(review).patterns[0]).toMatchObject({ market: "winner", games: 10 });
  expect(overview(review).patterns[0].bias).toBeCloseTo(-0.53);
});

test.each([false, true])("retire an omitted player only on a complete roster refresh, same issue time %s", async sameIssue => {
  let now = tip - 2 * hour;
  const worker = new ModelReview({ now: () => now, box: async () => box() });
  const first = { ...slate(captured, 20), checkedAt: iso(now) };
  await worker.tick(feed(now), [first]);
  now += 1000;
  const next = { ...slate(sameIssue ? captured : iso(now), 20), checkedAt: iso(now) };
  const active = () => detail(worker).rows.filter(r => !r.previous && r.playerId === "88");
  await worker.tick(feed(now), [{ ...next, players: next.players.slice(1) }]);
  expect(active()).toHaveLength(5);
  next.players[0] = { ...next.players[0], id: "777", name: "Replacement" };
  await worker.tick(feed(now), [next, first]);
  expect(active()).toHaveLength(0);
  expect(detail(worker).rows.filter(r => r.playerId === "88")).toHaveLength(5);
  now = tip + 4 * hour;
  await worker.tick(feed(now, score), []);
  expect(overview(worker).checks.some(c => c.market === "points")).toBe(false);
});

test("a full matchup replaces the roster, partial or delayed repricing cannot retire or revive players", async () => {
  let now = tip - 2 * hour;
  const worker = new ModelReview({ now: () => now, box: async () => box() });
  await worker.tick(feed(now), []);
  const projection = { projectionVersion: "v36", impliedMargin: 2, impliedTotal: 222, homeWinProb: .6 };
  const player = (name: string, team: string) => ({
    name, team, projectionVersion: "v36", projections: [{ stat: "points", mid: 20 }],
  });
  const guard = player("Visiting guard", "away");
  const home = player("Home player", "home");
  const send = (items: typeof guard[], issue: string, full = true) =>
    worker.matchup("CHI", "DET", fixture.tip, full ? projection : undefined, items, issue);
  send([guard, home], captured);
  const active = () => detail(worker).rows.filter(r => r.name === guard.name && !r.previous);
  now += 1000;
  send([home], captured, false);
  expect(active()).toHaveLength(1);
  send([home, player("New player", "away")], iso(now));
  send([guard], captured, false);
  expect(active()).toHaveLength(0);
  expect(detail(worker).rows.filter(r => r.name === guard.name)).toHaveLength(1);
});
