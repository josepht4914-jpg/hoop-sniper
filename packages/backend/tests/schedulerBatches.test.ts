import * as activeRoster from "../src/services/ingest/activeRoster";
import { ingestNbaRosters } from "../src/services/ingest/nbaRosters";
import fs from "node:fs";
import files from "node:fs/promises";
import { PLAYER_PROJECTION_VERSION } from "../src/services/analytics/projectionVersion";
import { Prisma, type PrismaClient } from "@prisma/client";
import { batchSlot, startScheduler } from "../src/services/scheduler";
import { refreshMatchup, type ScheduledGame } from "../src/services/scheduledMatchups";
import * as nba from "../src/services/ingest/nbaStats";
import * as injury from "../src/services/ingest/nbaInjuries";
import * as model from "../src/services/analytics/matchupAnalyzer";
import * as lines from "../src/services/lines/sportsbookLines";
import { ingestPlayerGameLogs } from "../src/services/ingest/nbaPlayerGameLogs";
import { reconcilePlayerPropPredictions } from "../src/services/analytics/playerPropCalibration";
import { runRefreshTick } from "../src/services/consensus/expertConsensusScheduler";
import { ingestStatsProjections } from "../src/services/ingest/statsProjections";
import prisma from "../src/db";

jest.mock("../src/services/ingest/nbaPlayByPlay");
jest.mock("../src/services/analytics/scheduledElo", () => ({
  createScheduledEloReplay: () => jest.fn().mockResolvedValue({}),
}));
jest.mock("../src/services/analytics/calibration");
jest.mock("../src/services/analytics/playerPropCalibration");
jest.mock("../src/services/ingest/nbaAdvancedStats");
jest.mock("../src/services/ingest/nbaPlayerStats");
jest.mock("../src/services/ingest/nbaPlayerGameLogs");
jest.mock("../src/services/ingest/nbaPlayerMatchups");
jest.mock("../src/services/ingest/nbaGameOfficials");
jest.mock("../src/services/analytics/scheduleContext");
jest.mock("../src/services/ingest/nbaAdvancedPlayerStats");
jest.mock("../src/services/ingest/nbaRosters");
jest.mock("../src/services/consensus/expertConsensusScheduler");
jest.mock("../src/services/ingest/statsProjections");

const start = Date.parse("2026-12-23T20:15:00Z"); // 14:15 CT
const minute = 60_000;
const tip = start + 5 * 60 * minute;
const env = { ...process.env };

function game(id: string, home: string, away: string, date = tip) {
  return {
    id, externalId: "nbagame_002" + id, date: new Date(date),
    homeTeamId: home, awayTeamId: away, homeScore: null, awayScore: null,
    homeTeam: { name: home, abbreviation: home },
    awayTeam: { name: away, abbreviation: away },
    matchupAnalyses: [] as { generatedAt: Date }[],
  };
}

const report = {
  homeTendencies: { offense: [], defense: [] },
  awayTendencies: { offense: [], defense: [] },
  playerProjections: [{ name: "A" }], modelProjection: {},
} as unknown as model.MatchupReport;

beforeEach(() => {
  jest.useFakeTimers({ now: start });
  jest.clearAllMocks();
  for (const key of ["WEBSITE_SITE_NAME", "SLATE_DATA_DIR", "ELO_REFRESH_INTERVAL_MS", "SCORE_FAST_POLL_INTERVAL_MS",
    "INJURY_POLL_INTERVAL_MS", "EXPERT_CONSENSUS_ENABLED", "STATS_PROJECTIONS_ENABLED"]) delete process.env[key];
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  process.env = { ...env };
});

function fixture(rows: ReturnType<typeof game>[]) {
  const query = jest.fn().mockResolvedValue([1]);
  const status = new Map([["bos", "available"]]);
  const persist = jest.fn();
  jest.spyOn(injury, "ingestNbaInjuries").mockImplementation(async (opts) => {
    if (opts?.shouldPersist?.(status)) persist();
    return {} as never;
  });
  const schedule = jest.spyOn(nba, "ingestNbaSchedule").mockResolvedValue({ gamesUpserted: 0 } as never);
  const books = jest.spyOn(lines, "fetchUnderdogNba").mockResolvedValue({ lines: [], errors: [] });
  const analyze = jest.spyOn(model, "analyzeMatchup").mockResolvedValue(report);
  const reprice = jest.spyOn(model, "refreshSavedBookLines").mockImplementation(async (_db, _id, onSaved) => {
    onSaved?.(new Date(start));
    return [];
  });
  const gameFind = jest.fn().mockResolvedValue(rows);
  const current = jest.fn().mockImplementation(async ({where}) => rows.find(g => g.id === where.id));
  const save = jest.fn().mockImplementation(async ({ data }) => {
    const row = Array.isArray(data) ? data[0] : data;
    const item = rows.find(g => g.id === row.gameId);
    if (item) item.matchupAnalyses = [{ generatedAt: row.generatedAt }];
    return { count: 1 };
  });
  const db = {
    $queryRaw: query, game: { findMany: gameFind, findUnique: current },
    matchupAnalysis: {
      createMany: save, updateMany: save,
      findMany: jest.fn().mockResolvedValue(rows.map(row => ({ gameId: row.id }))),
    },
  } as unknown as PrismaClient;
  const afterRefresh = jest.fn().mockResolvedValue(undefined);
  const clearGameCaches = jest.fn();
  const launch = () => startScheduler(db, undefined, undefined, { afterRefresh, clearGameCaches });
  return { launch, db, query, schedule, gameFind, analyze, reprice, current, books, afterRefresh,
    clearGameCaches, status, persist, save };
}

test("an idle 24h needs only two batches, with no periodic SQL gates or separate recovery sweep", async () => {
  const f = fixture([]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync((24 * 60 - 1) * minute);
  job.cancel();
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(f.schedule).toHaveBeenCalledTimes(2);
  expect(f.schedule.mock.calls[1][0]).toEqual({ since: expect.any(Date), until: expect.any(Date) });
  expect(f.gameFind).toHaveBeenCalledTimes(2);
  expect(f.gameFind.mock.calls[0][0].select.matchupAnalyses.select).toEqual({ generatedAt: true });
  expect(runRefreshTick).toHaveBeenCalledTimes(2);
  expect(ingestStatsProjections).not.toHaveBeenCalled();
  expect(ingestPlayerGameLogs).toHaveBeenCalledTimes(2);
  expect(jest.mocked(ingestPlayerGameLogs).mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(reconcilePlayerPropPredictions).mock.invocationCallOrder[0]);
  expect(f.books).not.toHaveBeenCalled();
  expect(f.afterRefresh).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(24 * 60 * minute);
  expect(f.query).toHaveBeenCalledTimes(2);
});

test("the wall clock still has two distinct slots through both Chicago clock changes", () => {
  expect(batchSlot(Date.parse("2026-03-08T08:14Z"))).toBe("2026-03-07/pm");
  expect(batchSlot(Date.parse("2026-03-08T08:15Z"))).toBe("2026-03-08/am");
  expect(batchSlot(Date.parse("2026-11-01T06:15Z"))).toBe("2026-10-31/pm");
  expect(batchSlot(Date.parse("2026-11-01T07:15Z"))).toBe("2026-10-31/pm");
  expect(batchSlot(Date.parse("2026-11-01T09:15Z"))).toBe("2026-11-01/am");
});

test("pregame checkpoints group tips, skip unchanged teams and never rebuild on an odds-only move", async () => {
  const f = fixture([game("1", "BOS", "NYK"), game("2", "NOP", "DAL"), game("3", "TOR", "CLE", tip + 86_400_000)]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(1);
  expect(f.analyze).toHaveBeenCalledTimes(3);
  expect(f.analyze.mock.calls.map(c => c[2]?.preview)).toEqual([false, false, true]);
  expect(f.afterRefresh).toHaveBeenCalledTimes(1);
  f.status.set("bos", "out");
  await jest.advanceTimersByTimeAsync(120 * minute);
  expect(f.analyze).toHaveBeenCalledTimes(4);
  expect(f.analyze.mock.calls[3][1]).toBe("1");
  expect(f.persist).toHaveBeenCalledTimes(2);
  expect(f.books).toHaveBeenCalledTimes(1);
  expect(f.afterRefresh).toHaveBeenCalledTimes(2);
  f.books.mockResolvedValue({ lines: [{
    book: "Underdog", playerTeam: "DAL", playerName: "Test", market: "player_points",
    line: 23.5, eventStart: new Date(tip).toISOString(), fetchedAt: new Date().toISOString(),
  }], errors: [] });
  await jest.advanceTimersByTimeAsync(150 * minute);
  expect(f.books).toHaveBeenCalledTimes(2);
  expect(f.persist).toHaveBeenCalledTimes(2);
  expect(f.reprice).toHaveBeenCalledTimes(1);
  expect(f.reprice.mock.calls[0][1]).toBe("2");
  expect(f.clearGameCaches).toHaveBeenCalledTimes(3);
  expect(f.afterRefresh).toHaveBeenCalledTimes(2);
  expect(f.query).toHaveBeenCalledTimes(1);
  expect(f.gameFind).toHaveBeenCalledTimes(1);
  f.schedule.mockResolvedValue({ gamesUpserted: 1 } as never);
  await jest.advanceTimersByTimeAsync(241 * minute);
  expect(f.schedule).toHaveBeenCalledTimes(3);
  expect(f.schedule.mock.calls[1][0]).toEqual({
    since: new Date(tip), until: new Date(tip), includeUpcoming: false,
  });
  expect(f.analyze).toHaveBeenCalledTimes(4);
  expect(f.clearGameCaches).toHaveBeenCalledTimes(5);
  expect(f.afterRefresh).toHaveBeenCalledTimes(2);
  job.cancel();
});

test("an odds-only pass discovering a newer on-demand forecast still publishes the public model", async () => {
  const f = fixture([game("1", "BOS", "NYK")]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(119 * minute);
  f.books.mockResolvedValue({ lines: [{
    book: "Underdog", playerTeam: "BOS", playerName: "Test", market: "player_points",
    line: 23.5, eventStart: new Date(tip).toISOString(), fetchedAt: new Date().toISOString(),
  }], errors: [] });
  f.reprice.mockImplementationOnce(async (_db, _id, onSaved) => {
    onSaved?.(new Date(start + minute));
    return [];
  });
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.analyze).toHaveBeenCalledTimes(1);
  expect(f.reprice).toHaveBeenCalledTimes(1);
  expect(f.afterRefresh).toHaveBeenCalledTimes(2);
});

test("a quote refresh keeps the DB forecast clock even when the scheduling metadata is older", async () => {
  const f = fixture([]);
  const g: ScheduledGame = {
    id: "1", teams: ["bos", "nyk"], codes: ["BOS", "NYK"], tip,
    generatedAt: start - 30 * minute, pregamePass: 0, scorePass: 0,
  };
  jest.setSystemTime(tip - 30 * minute);
  const review = jest.fn();
  expect(await refreshMatchup(f.db, g, false, undefined, "changed", review)).toBe(true);
  expect(f.analyze).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledWith("BOS", "NYK", new Date(tip).toISOString(),
    undefined, [], new Date(start).toISOString());
});

test("a late model result or a schedule change cannot create a retroactive forecast", async () => {
  const row = game("1", "BOS", "NYK");
  const f = fixture([row]);
  const g: ScheduledGame = {
    id: "1", teams: ["bos", "nyk"], codes: ["BOS", "NYK"], tip, generatedAt: null, pregamePass: 0, scorePass: 0,
  };
  row.date = new Date(tip + minute);
  expect(await refreshMatchup(f.db, g, true, undefined, undefined)).toBe(false);
  expect(f.analyze).not.toHaveBeenCalled();
  row.date = new Date(tip);
  f.analyze.mockImplementationOnce(async () => { jest.setSystemTime(tip); return report; });
  expect(await refreshMatchup(f.db, g, true, undefined, undefined)).toBe(false);
  expect(f.save).not.toHaveBeenCalled();
});

test("a pregame schedule edit requires a matching report tip even on a cold start", async () => {
  const row = { ...game("1", "BOS", "NYK", tip + 86_400_000), updatedAt: new Date(start) };
  row.matchupAnalyses = [{ generatedAt: new Date(start - minute) }];
  const f = fixture([row]);
  (f.db.matchupAnalysis.findMany as jest.Mock).mockResolvedValue([]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.db.matchupAnalysis.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ OR: [{
      gameId: row.id, modelProjection: { path: ["issuedTip"], equals: row.date.toISOString() },
    }] }),
  }));
  expect(f.analyze).toHaveBeenCalledTimes(1);
});

test("a moved matchup cannot supply old player lines or accept a price-only update", async () => {
  const date = new Date(tip + minute);
  const findUnique = jest.fn().mockResolvedValue({
    generatedAt: new Date(start), game: { date, homeScore: null, awayScore: null },
    modelProjection: { issuedTip: new Date(tip).toISOString() },
    playerProjections: [{ name: "Player", projections: [{
      stat: "points", mid: 24, bookLine: { book: "A", value: 20, capturedAt: new Date(start).toISOString() },
    }] }],
  });
  const db = { matchupAnalysis: { findUnique } } as unknown as PrismaClient;
  const getLines = jest.spyOn(lines, "getLinesForGame");
  expect(await model.refreshSavedBookLines(db, "1")).toBeNull();
  expect((await model.loadPreviousBookLines(db, "1", date)).size).toBe(0);
  expect(getLines).not.toHaveBeenCalled();
});

test("a prolonged outage backs off, then performs one recovery in the current slot", async () => {
  const f = fixture([]);
  f.query.mockRejectedValue(new Error("connection failed"));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(6 * 60 * minute);
  expect(f.query).toHaveBeenCalledTimes(10);
  expect(f.schedule).not.toHaveBeenCalled();
  f.query.mockResolvedValue([1]);
  await jest.advanceTimersByTimeAsync(60 * minute);
  expect(f.schedule).toHaveBeenCalledTimes(1);
  job.cancel();
});

test("a stalled startup probe releases the batch lock and a later tick can recover", async () => {
  const f = fixture([]);
  f.query.mockReturnValueOnce(new Promise(() => {}));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(5 * minute);
  expect(job.flags.eloInFlight).toBe(false);
  expect(f.query).toHaveBeenCalledTimes(1);
  expect(f.schedule).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(f.schedule).toHaveBeenCalledTimes(1);
});

test("a quota denial during publication defers simultaneous finals without replaying the batch", async () => {
  const past = game("past", "DAL", "CLE", start - 30 * minute);
  const f = fixture([past, game("future", "BOS", "NYK")]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(119 * minute);
  f.status.set("bos", "out");
  f.afterRefresh.mockRejectedValueOnce(new Prisma.PrismaClientInitializationError(
    "Your project has exceeded the data transfer quota.", "6", "P1001"));
  // T-180 and T+150 coincide. No final pass may run during the denial.
  await jest.advanceTimersByTimeAsync(60 * minute);
  expect(f.afterRefresh).toHaveBeenCalledTimes(2);
  expect(f.schedule).toHaveBeenCalledTimes(1);
  expect(f.query).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(f.schedule).toHaveBeenCalledTimes(2);
  expect(f.schedule.mock.calls[1][0]).toEqual({ since: past.date, until: past.date, includeUpcoming: false });
  expect(ingestPlayerGameLogs).toHaveBeenCalledTimes(1);
});

test("an explicit database quota failure waits an hour instead of probing every five minutes", async () => {
  const f = fixture([]);
  f.query.mockRejectedValueOnce(Error("quota exceeded"));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(59 * minute);
  expect(f.query).toHaveBeenCalledTimes(1);
  expect(f.schedule).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(f.schedule).toHaveBeenCalledTimes(1);
  expect(ingestPlayerGameLogs).toHaveBeenCalledTimes(1);
});

test("unchanged ESPN player statuses skip roster and injury reads even when notes change", async () => {
  const roster = jest.spyOn(prisma.player, "findMany").mockResolvedValue([]);
  const sql = jest.spyOn(prisma, "$queryRaw").mockResolvedValue([]);
  const group = { displayName: "Boston Celtics", injuries: [
    { athlete: { displayName: "Player Example" }, status: "Out", shortComment: "Status unchanged" },
  ] };
  jest.spyOn(global, "fetch").mockResolvedValue(Response.json({ injuries: [group] }));
  const result = await injury.ingestNbaInjuries({ shouldPersist: statuses => {
    expect(statuses.get("boston celtics")).toBe('[["player example","out"]]');
    return false;
  } });
  expect(result.injuriesTouched).toBe(0);
  expect(roster).not.toHaveBeenCalled();
  expect(sql).not.toHaveBeenCalled();
});

test("a full pass republishes existing model rows without regenerating, even after a previous failed publish", async () => {
  const row = game("1", "BOS", "NYK", tip + 86_400_000);
  row.matchupAnalyses = [{ generatedAt: new Date(start - minute) }];
  const f = fixture([row]);
  f.afterRefresh.mockRejectedValueOnce(new Error("publish failed"));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(13 * 60 * minute);
  job.cancel();
  expect(f.analyze).not.toHaveBeenCalled();
  expect(f.afterRefresh).toHaveBeenCalledTimes(2);
  expect(f.schedule).toHaveBeenCalledTimes(2);
  expect(f.db.matchupAnalysis.findMany).toHaveBeenCalledWith(expect.objectContaining({
    select: { gameId: true },
  }));
});

test("empty model output leaves the row missing and retries once at the next pregame checkpoint", async () => {
  const f = fixture([game("1", "BOS", "NYK")]);
  f.analyze.mockResolvedValueOnce({ ...report, playerProjections: [] });
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(119 * minute);
  expect(f.save).not.toHaveBeenCalled();
  expect(f.analyze).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1 * minute);
  expect(f.analyze).toHaveBeenCalledTimes(2);
  expect(f.save).toHaveBeenCalledTimes(1);
  job.cancel();
});

test("empty output at T-25 retries the last pregame pass and stops after publishing", async () => {
  const f = fixture([game("1", "BOS", "NYK", start + 25 * minute)]);
  f.analyze.mockResolvedValueOnce({ ...report, playerProjections: [] });
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(4 * minute);
  expect(f.analyze).toHaveBeenCalledTimes(1);
  expect(f.save).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(minute);
  expect(f.analyze).toHaveBeenCalledTimes(2);
  expect(f.save).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(25 * minute);
  job.cancel();
  expect(f.analyze).toHaveBeenCalledTimes(2);
  expect(f.gameFind).toHaveBeenCalledTimes(1);
});

test("empty late injury updates preserve the saved forecast and exhaust only two retries", async () => {
  const f = fixture([game("1", "BOS", "NYK")]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(269 * minute);
  expect(f.analyze).toHaveBeenCalledTimes(1);
  f.status.set("bos", "out");
  f.analyze.mockResolvedValue({ ...report, playerProjections: [] });
  await jest.advanceTimersByTimeAsync(45 * minute);
  job.cancel();
  expect(f.analyze).toHaveBeenCalledTimes(4);
  expect(f.save).toHaveBeenCalledTimes(1);
  expect(f.gameFind).toHaveBeenCalledTimes(1);
});

test("older model versions are regenerated even if the stored forecast is recent", async () => {
  const row = game("1", "BOS", "NYK", tip + 86_400_000);
  row.matchupAnalyses = [{ generatedAt: new Date(start - minute) }];
  const f = fixture([row]);
  (f.db.matchupAnalysis.findMany as jest.Mock).mockResolvedValue([]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.analyze).toHaveBeenCalledTimes(1);
  expect(f.save).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ generatedAt: new Date(start - minute), gameId: row.id }),
  }));
});

test("only prices for this tip and opponent survive back-to-back player matching", async () => {
  const date = new Date(tip);
  const feed = {
    players: [{ id: "p", sport_id: "NBA", team_id: "home", first_name: "John", last_name: "Example" }],
    teams: [{ id: "home", abbr: "BOS" }, { id: "away", abbr: "NYK" }, { id: "other", abbr: "DAL" }],
    games: [
      { id: "today", home_team_id: "home", away_team_id: "away", scheduled_at: date.toISOString() },
      { id: "wrong", home_team_id: "home", away_team_id: "other", scheduled_at: date.toISOString() },
      { id: "tomorrow", home_team_id: "home", away_team_id: "away", scheduled_at: new Date(tip + 86_400_000).toISOString() },
    ],
    appearances: ["today", "wrong", "tomorrow", "missing"].map(id => ({ id, player_id: "p", match_id: id })),
    over_under_lines: ["today", "wrong", "tomorrow", "missing"].map((id, i) => ({
      id, stat_value: 20.5 + i,
      over_under: { appearance_stat: { appearance_id: id, stat: "points" } },
    })),
  };
  jest.spyOn(prisma.game, "findUnique").mockResolvedValue(game("1", "BOS", "NYK") as never);
  jest.spyOn(prisma.player, "findMany").mockResolvedValue([
    { id: "player", firstName: "John", lastName: "Example", teamId: "BOS" },
  ] as never);
  jest.spyOn(global, "fetch").mockImplementation(async () => Response.json({}));
  await lines.fetchUnderdogNba({ forceRefresh: true, fetchImpl: async () => Response.json(feed) });
  const prices = await lines.getLinesForGame("1");
  expect(prices?.playerProps.player.map(p => p.line)).toEqual([20.5]);
});

test("the primary pass records a game-day prediction even if its early preview is only six hours old", async () => {
  const row = game("1", "BOS", "NYK", start + 9 * 60 * minute);
  const f = fixture([row]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(6 * 60 * minute);
  expect(f.analyze.mock.calls.map(c => c[2]?.preview)).toEqual([true, false]);
  expect(f.persist).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(150 * minute);
  expect(f.analyze).toHaveBeenCalledTimes(2);
  expect(f.reprice).not.toHaveBeenCalled();
  job.cancel();
});

test("a failed last pregame pass retries only that window and stops after success", async () => {
  const f = fixture([game("1", "BOS", "NYK")]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(269 * minute);
  const before = f.books.mock.calls.length;
  f.books.mockResolvedValueOnce({ lines: [], errors: ["upstream timeout"] });
  await jest.advanceTimersByTimeAsync(5 * minute);
  expect(f.books).toHaveBeenCalledTimes(before + 1);
  await jest.advanceTimersByTimeAsync(1 * minute);
  expect(f.books).toHaveBeenCalledTimes(before + 2);
  await jest.advanceTimersByTimeAsync(25 * minute);
  job.cancel();
  expect(f.books).toHaveBeenCalledTimes(before + 2);
  expect(f.gameFind).toHaveBeenCalledTimes(1);
});

test("a sustained final pregame feed failure gets at most two retries", async () => {
  const f = fixture([game("1", "BOS", "NYK", start + 25 * minute)]);
  f.books.mockRejectedValue(Error("provider down"));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(45 * minute);
  job.cancel();
  expect(f.books).toHaveBeenCalledTimes(3);
  expect(f.gameFind).toHaveBeenCalledTimes(1);
});

// In-memory disk lets the real scheduler resume twice in the same batch
// slot without waiting on filesystem timing under the fake clock.
function resumeCheckpoint(rows: ReturnType<typeof game>[], version?: string) {
  process.env.SLATE_DATA_DIR = "/tmp/scheduler-checkpoint-test";
  let contents = JSON.stringify({
    projectionVersion: version, lastBatch: start, lastImpact: start - minute,
    games: rows.map(row => ({
      id: row.id, tip: +row.date, teams: ["bos", "nyk"], codes: ["BOS", "NYK"],
      generatedAt: start - minute, outdated: false, pregamePass: 2,
      scorePass: +row.date <= start ? 1 : 0,
    })),
  });
  const read = fs.readFileSync;
  jest.spyOn(fs, "readFileSync").mockImplementation((path, options) =>
    String(path).endsWith("/scheduler-v1.json") ? contents : read(path, options));
  jest.spyOn(files, "mkdir").mockResolvedValue(undefined);
  jest.spyOn(files, "writeFile").mockImplementation(async (_path, data) => { contents = String(data); });
  jest.spyOn(files, "rename").mockResolvedValue(undefined);
  return () => JSON.parse(contents);
}

test("the service data directory prevents an idle restart from waking the database outside Azure", async () => {
  resumeCheckpoint([], PLAYER_PROJECTION_VERSION);
  delete process.env.SLATE_DATA_DIR;
  const f = fixture([]);
  const job = startScheduler(f.db, undefined, undefined, { dataDir: "/tmp/scheduler-checkpoint-test" });
  await jest.advanceTimersByTimeAsync(60 * minute);
  job.cancel();
  expect(fs.readFileSync).toHaveBeenCalledWith("/tmp/scheduler-checkpoint-test/scheduler-v1.json", "utf8");
  expect(f.query).not.toHaveBeenCalled();
  expect(f.schedule).not.toHaveBeenCalled();
  expect(f.gameFind).not.toHaveBeenCalled();
});

test.each([undefined, "v35"])("upgrades a %s checkpoint with a narrow active-slate pass and no history replay", async version => {
  const rows = [
    game("last-pass", "BOS", "NYK", start + 25 * minute),
    game("preview", "HOU", "UTA", start + 12 * 60 * minute),
    game("current", "NOP", "DAL", start + 25 * minute),
    game("started", "TOR", "CLE", start - 160 * minute),
  ];
  for (const row of rows) row.matchupAnalyses = [{ generatedAt: new Date(start - minute) }];
  const saved = resumeCheckpoint(rows, version);
  const f = fixture(rows);
  (f.db.matchupAnalysis.findMany as jest.Mock).mockResolvedValue([{ gameId: "current" }]);
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(minute);
  job.cancel();
  expect(f.analyze.mock.calls.map(c => c[1])).toEqual(["last-pass", "preview"]);
  expect(f.afterRefresh).toHaveBeenCalledTimes(1);
  expect(saved()).toMatchObject({
    projectionVersion: PLAYER_PROJECTION_VERSION, lastBatch: start, lastImpact: start - minute,
    games: [
      { id: "last-pass", pregamePass: 2, outdated: false },
      { id: "preview", pregamePass: 0, outdated: false },
      { id: "current", pregamePass: 2, generatedAt: start - minute },
      { id: "started", scorePass: 1, generatedAt: start - minute },
    ],
  });
  const restarted = f.launch();
  await jest.advanceTimersByTimeAsync(minute);
  restarted.cancel();
  expect(f.analyze).toHaveBeenCalledTimes(2);
  expect(f.gameFind).toHaveBeenCalledTimes(1);
  expect(f.schedule).not.toHaveBeenCalled();
  expect(f.query).not.toHaveBeenCalled();
  expect(ingestPlayerGameLogs).not.toHaveBeenCalled();
  expect(runRefreshTick).not.toHaveBeenCalled();
});

test("an outdated preview outside the pregame window retries only on its bounded schedule", async () => {
  const row = game("preview", "BOS", "NYK", start + 12 * 60 * minute);
  row.matchupAnalyses = [{ generatedAt: new Date(start - minute) }];
  const saved = resumeCheckpoint([row], "v35");
  const f = fixture([row]);
  (f.db.matchupAnalysis.findMany as jest.Mock).mockResolvedValue([]);
  f.analyze.mockRejectedValue(new Error("provider unavailable"));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(4 * minute);
  expect(f.analyze).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(30 * minute);
  job.cancel();
  expect(f.analyze).toHaveBeenCalledTimes(3);
  expect(f.schedule).not.toHaveBeenCalled();
  expect(f.gameFind).toHaveBeenCalledTimes(1);
  expect(saved().games[0]).toMatchObject({ outdated: true, pregamePass: 0 });
});

test("a malformed finals response leaves the pass eligible until a valid empty result", async () => {
  const row = game("past", "BOS", "NYK", start - 215 * minute);
  const saved = resumeCheckpoint([row], PLAYER_PROJECTION_VERSION);
  const ingest = nba.ingestNbaSchedule;
  const f = fixture([row]);
  f.schedule.mockImplementationOnce(opts => ingest({
    ...opts, fetchImpl: async () => Response.json({ error: "retry later" }),
  }));
  const job = f.launch();
  await jest.advanceTimersByTimeAsync(4 * minute);
  expect(f.schedule).toHaveBeenCalledTimes(1);
  expect(saved().games[0].scorePass).toBe(1);
  await jest.advanceTimersByTimeAsync(15 * minute);
  job.cancel();
  expect(f.schedule).toHaveBeenCalledTimes(2);
  expect(saved().games[0].scorePass).toBe(2);
  expect(f.gameFind).not.toHaveBeenCalled();
});

test("first roster warmup runs alone, updates changed future teams and leaves tipped games untouched", async () => {
  const rows = [game("future", "BOS", "NYK"), game("past", "BOS", "NYK", start - minute)];
  rows[0].matchupAnalyses = [{ generatedAt: new Date(start - minute) }];
  resumeCheckpoint(rows, PLAYER_PROJECTION_VERSION);
  const f = fixture(rows);
  jest.mocked(ingestNbaRosters).mockResolvedValueOnce({
    season: "2026-27", changedCodes: ["BOS"], playersUpserted: 1, activePlayerIds: [],
    teamsProcessed: 30, teamsFailed: 0, unmatchedByTeam: {},
  });
  const job = startScheduler(f.db, undefined, undefined, { rosterFile: "/tmp/roster-fixture.json" });
  await jest.advanceTimersByTimeAsync(30 * minute);
  job.cancel();
  expect(ingestNbaRosters).toHaveBeenCalledTimes(1);
  expect(f.schedule).not.toHaveBeenCalled();
  expect(ingestPlayerGameLogs).not.toHaveBeenCalled();
  expect(f.analyze.mock.calls.map(c => c[1])).toEqual(["future"]);
});

test("failed initial roster sync has a fixed retry budget without repeating history", async () => {
  resumeCheckpoint([], PLAYER_PROJECTION_VERSION);
  const f = fixture([]);
  jest.mocked(ingestNbaRosters).mockRejectedValue(new Error("incomplete"));
  const job = startScheduler(f.db, undefined, undefined, { rosterFile: "/tmp/roster-fixture.json" });
  await jest.advanceTimersByTimeAsync(60 * minute);
  job.cancel();
  expect(ingestNbaRosters).toHaveBeenCalledTimes(3);
  expect(f.schedule).not.toHaveBeenCalled();
  expect(f.query).not.toHaveBeenCalled();
  expect(f.analyze).not.toHaveBeenCalled();
});

test("a warm directory with verified and pending profiles skips startup roster work", async () => {
  resumeCheckpoint([], PLAYER_PROJECTION_VERSION);
  const f = fixture([]);
  jest.spyOn(activeRoster, "rosterSnapshot").mockReturnValue({ players: [], checked: start, directory: [], exclusions: [] });
  const job = startScheduler(f.db, undefined, undefined, { rosterFile: "/tmp/roster-fixture.json" });
  await jest.advanceTimersByTimeAsync(30 * minute);
  job.cancel();
  expect(ingestNbaRosters).not.toHaveBeenCalled();
  expect(f.query).not.toHaveBeenCalled();
  expect(f.schedule).not.toHaveBeenCalled();
});
