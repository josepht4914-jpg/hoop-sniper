import { Prisma, type PrismaClient } from "@prisma/client";
import { createScheduledEloReplay } from "../src/services/analytics/scheduledElo";
import { startScheduler } from "../src/services/scheduler";
import * as gameLogs from "../src/services/ingest/nbaPlayerGameLogs";
import * as matchups from "../src/services/ingest/nbaPlayerMatchups";
import * as schedule from "../src/services/ingest/nbaStats";
import * as officials from "../src/services/ingest/nbaGameOfficials";
import * as rosters from "../src/services/ingest/nbaRosters";

const hour = 3_600_000;
const tip = new Date("2026-12-12T01:00Z");

function fixture(n = 1) {
  const games = Array.from({ length: n }, (_, i) => ({
    id: String(i), date: new Date(+tip - (n - i - 1) * 24 * hour),
    homeTeamId: "a", awayTeamId: "b", season: "2026-27",
    homeScore: 110, awayScore: 105, externalId: "nbagame_002" + i,
  }));
  const agg = (count: number) => jest.fn().mockResolvedValue({
    _count: count, _max: { updatedAt: tip, date: tip },
  });
  const db = {
    game: { aggregate: agg(n), findMany: jest.fn().mockResolvedValue(games) },
    team: { aggregate: agg(2), findMany: jest.fn().mockResolvedValue([]) },
    player: { aggregate: agg(0), findMany: jest.fn().mockResolvedValue([]) },
    injuryReport: { aggregate: agg(0), findMany: jest.fn().mockResolvedValue([]) },
    eloHistory: {
      count: jest.fn().mockResolvedValue(n * 2),
      createMany: jest.fn(), deleteMany: jest.fn(),
    },
    eloRating: { count: jest.fn().mockResolvedValue(2), upsert: jest.fn(), deleteMany: jest.fn() },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  return { db, replay: createScheduledEloReplay(db as unknown as PrismaClient) };
}

beforeEach(() => { jest.useFakeTimers({ now: +tip }); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test("24 unchanged hourly ticks only load and rewrite the 1,230 games once", async () => {
  const { db, replay } = fixture(1230);
  expect(await replay()).toMatchObject({ gamesProcessed: 1230 });
  for (let i = 1; i < 24; i++) {
    jest.advanceTimersByTime(hour);
    expect(await replay()).toEqual({ skipped: "unchanged" });
  }
  expect(db.game.findMany).toHaveBeenCalledTimes(1);
  expect(db.player.findMany).not.toHaveBeenCalled();
  expect(db.injuryReport.findMany).not.toHaveBeenCalled();
  expect(db.$transaction).toHaveBeenCalledTimes(1);
  expect(db.eloHistory.createMany.mock.calls[0][0].data).toHaveLength(2460);
  jest.advanceTimersByTime(hour);
  expect(await replay()).toMatchObject({ gamesProcessed: 1230 });
});

test.each(["game", "team"] as const)(
  "a changed %s triggers a fresh chronological replay", async table => {
    const { db, replay } = fixture();
    await replay();
    db[table].aggregate.mockResolvedValue({ _count: 1, _max: { date: tip, updatedAt: new Date(+tip + 1) } });
    expect(await replay()).toMatchObject({ gamesProcessed: 1 });
  },
);

test.each(["player", "injuryReport"] as const)(
  "a changed %s cannot invalidate a historical replay", async table => {
    const { db, replay } = fixture();
    await replay();
    db[table].aggregate.mockResolvedValue({ _count: 1, _max: { updatedAt: new Date(+tip + 1) } });
    expect(await replay()).toEqual({ skipped: "unchanged" });
    expect(db[table].aggregate).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  },
);

test("failed replays and missing output rows never suppress the next attempt", async () => {
  const { db, replay } = fixture();
  db.$transaction.mockRejectedValueOnce(Error("unavailable"));
  await expect(replay()).rejects.toThrow("unavailable");
  expect(await replay()).toMatchObject({ gamesProcessed: 1 });
  db.eloHistory.count.mockResolvedValueOnce(1);
  expect(await replay()).toMatchObject({ gamesProcessed: 1 });
  db.eloRating.count.mockResolvedValueOnce(0);
  expect(await replay()).toMatchObject({ gamesProcessed: 1 });
});

test("database outage skips expensive jobs and resumes score and recovery work on the next healthy poll", async () => {
  const env = { ...process.env };
  Object.assign(process.env, {
    EXPERT_CONSENSUS_ENABLED: "false", STATS_PROJECTIONS_ENABLED: "true",
    INJURY_POLL_INTERVAL_MS: "300000", SCORE_FAST_POLL_INTERVAL_MS: "300000",
    ELO_REFRESH_INTERVAL_MS: "3600000",
  });
  jest.spyOn(console, "warn").mockImplementation(() => {});
  const fetch = jest.spyOn(global, "fetch").mockRejectedValue(Error("unexpected request"));
  const logs = jest.spyOn(gameLogs, "ingestPlayerGameLogs").mockResolvedValue({} as never);
  const pairs = jest.spyOn(matchups, "ingestPlayerDefenderMatchups").mockResolvedValue({} as never);
  // Recovery and the regular batch now share one pass. Keep the
  // global-Prisma consumers isolated from the machine's local database.
  jest.spyOn(officials, "ingestNbaGameOfficials").mockResolvedValue({} as never);
  jest.spyOn(rosters, "ingestNbaRosters").mockResolvedValue({} as never);
  const ingest = jest.spyOn(schedule, "ingestNbaSchedule").mockResolvedValue({} as never);
  const outage = new Prisma.PrismaClientInitializationError("connection failure", "6", "P1001");
  const query = jest.fn().mockRejectedValue(outage);
  const findFirst = jest.fn().mockRejectedValue(outage);
  const db = { $queryRaw: query, game: { findFirst, findMany: async () => [] } };
  const scheduler = startScheduler(db as unknown as PrismaClient);
  try {
    await jest.advanceTimersByTimeAsync(5_000);
    expect(query).toHaveBeenCalledTimes(1);
    expect(scheduler.flags.eloInFlight).toBe(false);
    // After the failed startup probe, neither periodic job should make
    // three more round trips trying to read the same unreachable database.
    await jest.advanceTimersByTimeAsync(300_000);
    expect(findFirst).not.toHaveBeenCalled();
    expect(scheduler.flags.scoreFastInFlight).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    expect(pairs).not.toHaveBeenCalled();
    query.mockResolvedValue([1]);
    findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: "g" });
    await jest.advanceTimersByTimeAsync(295_000);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(pairs).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.cancel();
    process.env = env;
  }
});
