import { PrismaClient } from "@prisma/client";
import { getOrComputeSnapshot, writeSnapshot } from "../../src/services/bestBets/bestBetsSnapshot";
import { readSnapshot, saveProvisional } from "../../src/services/bestBets/snapshotStore";
import { computeBestBets } from "../../src/services/bestBets/computeBestBets";

jest.mock("../../src/services/bestBets/computeBestBets", () => ({ computeBestBets: jest.fn() }));
const compute = jest.mocked(computeBestBets);
const now = new Date("2037-01-03T20:00:00.123Z");
const slateDate = "2037-01-03";
const empty = { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 };
beforeEach(() => { compute.mockReset().mockResolvedValue({ ...empty }); });

test("an operator refresh retains started picks and rejects a concurrent publication", async () => {
  const computedAt = new Date(+now - 60000);
  const locked = { gameId: "moved", gameDate: now.toISOString() };
  const open = { gameId: "open", gameDate: new Date(+now + 3600000).toISOString() };
  const board = { ...empty, data: [locked, open], gameBets: [locked] };
  const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
  const db = { dailyBestBetSnapshot: {
    findUnique: async () => ({ source: "scheduler", computedAt, payload: board }), updateMany,
  } } as unknown as PrismaClient;
  const refreshed = await writeSnapshot(db, "admin-recompute", { now });
  expect(compute).toHaveBeenCalledWith(db, now, new Map([["moved", +now]]));
  expect(refreshed.result).toMatchObject({ data: [locked], gameBets: [locked] });
  expect(updateMany.mock.calls[0][0]).toMatchObject({
    where: { slateDate, computedAt, source: "scheduler" },
    data: { source: "admin-recompute", pickCount: 1, gameBetCount: 1 },
  });
  await expect(writeSnapshot(db, "admin-recompute", { now })).rejects.toThrow(/changed/);
});

test("a stale relation mapping switches once, without mistaking it for a missing table", async () => {
  const findUnique = jest.fn().mockRejectedValue({ code: "P2021" });
  const query = jest.fn().mockResolvedValue([{ source: "scheduler", computedAt: now, payload: empty }]);
  const db = { dailyBestBetSnapshot: { findUnique }, $queryRaw: query } as unknown as PrismaClient;
  for (let i = 0; i < 2; i++) {
    const read = await getOrComputeSnapshot(db, { now });
    expect(read).toMatchObject({ source: "scheduler", cached: true, result: empty });
    expect(read.schemaMissing).toBeUndefined();
  }
  expect(findUnique).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledTimes(2);
  expect(compute).not.toHaveBeenCalled();
});

test("a missing table confirmed by Postgres still serves one live board without a write", async () => {
  const query = jest.fn().mockRejectedValue({ code: "P2010", meta: { code: "42P01" } });
  const execute = jest.fn();
  const db = { $queryRaw: query, $executeRaw: execute } as unknown as PrismaClient;
  const result = await getOrComputeSnapshot(db, { now });
  expect(result).toMatchObject({ cached: false, schemaMissing: true, result: empty });
  expect(compute).toHaveBeenCalledTimes(1);
  expect(execute).not.toHaveBeenCalled();
});

test.each([
  { code: "P1001" }, { code: "P2024" }, { code: "P2010", meta: { code: "42501" } },
  new Error("Monthly transfer quota exceeded"),
  new TypeError("Cannot read properties of undefined (reading 'findUnique')"),
])("a non-schema failure cannot trigger extra reads or a slate rebuild %#", async error => {
  const query = jest.fn();
  const db = { dailyBestBetSnapshot: { findUnique: jest.fn().mockRejectedValue(error) },
    $queryRaw: query } as unknown as PrismaClient;
  await expect(getOrComputeSnapshot(db, { now })).rejects.toBe(error);
  expect(query).not.toHaveBeenCalled();
  expect(compute).not.toHaveBeenCalled();
});

test("a different missing model during a malformed-board rebuild is never retried as snapshot failure", async () => {
  const error = { code: "P2021" };
  compute.mockRejectedValueOnce(error);
  const db = { dailyBestBetSnapshot: { findUnique: async () => ({ computedAt: now, payload: {} }) } } as unknown as PrismaClient;
  await expect(getOrComputeSnapshot(db, { now })).rejects.toBe(error);
  expect(compute).toHaveBeenCalledTimes(1);
});

// Confine real SQL to the CI Postgres service. Roll back even on success.
const url = process.env.DATABASE_URL ?? "";
const integration = process.env.CI === "true" && process.env.NODE_ENV === "test" &&
  /^postgresql:\/\/[^@/?#]+@localhost:5432\/lfg_basketball_test\?schema=public$/.test(url) ? test : test.skip;
integration("a client missing its snapshot delegate shares the real table with the generated client", async () => {
  const client = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error("fixture completed");
  try {
    await expect(client.$transaction(async tx => {
      const direct = { $queryRaw: tx.$queryRaw.bind(tx), $executeRaw: tx.$executeRaw.bind(tx) } as unknown as PrismaClient;
      const model = tx as unknown as PrismaClient;
      const first = await getOrComputeSnapshot(direct, { now });
      expect(first.schemaMissing).toBeUndefined();
      expect(first.cached).toBe(false);
      expect(await readSnapshot(model, slateDate)).toEqual({ computedAt: now, source: "route-fallback", payload: empty });
      expect((await getOrComputeSnapshot(direct, { now })).cached).toBe(true);
      expect(compute).toHaveBeenCalledTimes(1);
      const later = new Date(+now + 15 * 60_000);
      await getOrComputeSnapshot(direct, { now: later });
      expect((await readSnapshot(model, slateDate))?.computedAt).toEqual(later);
      const stale = { computedAt: later, source: "route-fallback", payload: empty, pickCount: 0, gameBetCount: 0 };
      expect(await saveProvisional(direct, slateDate, stale, now)).toBe(0);
      expect(await saveProvisional(direct, slateDate, stale)).toBe(0);
      await writeSnapshot(direct, "scheduler", { now: later });
      expect(await saveProvisional(direct, slateDate, stale, later)).toBe(0);
      expect((await getOrComputeSnapshot(model, { now: later })).source).toBe("scheduler");
      throw rollback;
    })).rejects.toBe(rollback);
  } finally { await client.$disconnect(); }
});
