import { Prisma, type PrismaClient } from "@prisma/client";
import { withRetry } from "../src/db";
import { DatabaseAvailability, isDatabaseQuotaError } from "../src/services/observability/databaseAvailability";

beforeEach(() => jest.useFakeTimers({ now: 1000 }));
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("shared health deadline does not stack open probes and late success restores reads", async () => {
  let connect!: () => void;
  const query = jest.fn(() => new Promise<void>(resolve => { connect = resolve; }));
  const db = new DatabaseAvailability({ $queryRaw: query } as unknown as PrismaClient);
  const checks = Promise.all([db.healthy(), db.healthy(), db.healthy()]);
  await jest.advanceTimersByTimeAsync(2000);
  expect(await checks).toEqual([false,false,false]);
  expect(query).toHaveBeenCalledTimes(1);
  expect(await db.allowRead()).toBe(false);
  const again = db.healthy();
  connect();
  expect(await again).toBe(true);
  expect(await db.allowRead()).toBe(true);
  expect(query).toHaveBeenCalledTimes(1);
});

test("a stalled query cannot hold the service down indefinitely or override newer recovery", async () => {
  let reject!: (e: Error) => void;
  const query = jest.fn().mockImplementationOnce(() => new Promise((_,r) => {reject = r;})).mockResolvedValue([1]);
  const db = new DatabaseAvailability({ $queryRaw: query } as unknown as PrismaClient);
  const first = db.healthy();
  await jest.advanceTimersByTimeAsync(2000);
  expect(await first).toBe(false);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(await db.allowRead()).toBe(true);
  reject(Error("old transport failure"));
  await jest.advanceTimersByTimeAsync(1);
  expect(await db.allowRead()).toBe(true);
  expect(query).toHaveBeenCalledTimes(2);
});

test("readiness checks share a failed probe's cooldown without caching a successful check", async () => {
  const query = jest.fn().mockRejectedValueOnce(Error("network unavailable")).mockResolvedValue([1]);
  const db = new DatabaseAvailability({ $queryRaw: query } as unknown as PrismaClient);
  expect(await db.healthy()).toBe(false);
  await jest.advanceTimersByTimeAsync(29_999);
  expect(await db.healthy()).toBe(false);
  expect(await db.allowRead()).toBe(false);
  expect(query).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(await db.healthy()).toBe(true);
  expect(await db.healthy()).toBe(true);
  expect(query).toHaveBeenCalledTimes(3);
});

test("quota failures block polling, scheduler probes and reads for one hour, then share recovery", async () => {
  const query = jest.fn().mockRejectedValueOnce(Error("Your project has exceeded the data transfer quota."))
    .mockResolvedValue([1]);
  const db = new DatabaseAvailability({ $queryRaw: query } as unknown as PrismaClient);
  expect(await db.healthy()).toBe(false);
  expect(db.retryAfterMs).toBe(3_600_000);
  await jest.advanceTimersByTimeAsync(30_000);
  db.unavailable(); // An unrelated timeout cannot shorten a quota pause.
  await jest.advanceTimersByTimeAsync(3_569_999);
  expect(await db.allowRead()).toBe(false);
  expect(await db.healthy()).toBe(false);
  await expect(db.probe()).rejects.toThrow("retry pending");
  expect(query).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(await Promise.all([db.allowRead(), db.healthy()])).toEqual([true, true]);
  expect(query).toHaveBeenCalledTimes(2);
  expect(db.retryAfterMs).toBe(0);
});

test("a quota denial with a cold-start code fails once and is never retried in withRetry", async () => {
  const error = new Prisma.PrismaClientInitializationError(
    "Your account or project has exceeded the quota. Upgrade your plan to increase limits.", "6", "P1001");
  const read = jest.fn().mockRejectedValue(error);
  await expect(withRetry(read)).rejects.toBe(error);
  expect(read).toHaveBeenCalledTimes(1);
  expect(isDatabaseQuotaError(error)).toBe(true);
  expect(isDatabaseQuotaError(Error("Model provider quota exceeded"))).toBe(false);
  expect(isDatabaseQuotaError(new Prisma.PrismaClientInitializationError("unreachable", "6", "P1001")))
    .toBe(false);
});

test("a probe launched before a quota denial cannot reopen traffic", async () => {
  let resolve!: () => void;
  const query = jest.fn(() => new Promise<void>(done => { resolve = done; }));
  const db = new DatabaseAvailability({ $queryRaw: query } as unknown as PrismaClient);
  const pending = db.healthy();
  const batch = db.probe();
  await jest.advanceTimersByTimeAsync(1);
  db.unavailable(new Prisma.PrismaClientInitializationError("Compute time quota exceeded", "6", "P1001"));
  resolve();
  expect(await pending).toBe(false);
  await expect(batch).rejects.toThrow("retry pending");
  expect(await db.allowRead()).toBe(false);
  expect(db.retryAfterMs).toBe(3_600_000);
});

test("rapid cold starts may retry while slow connection failures have a single attempt", async () => {
  const err = new Prisma.PrismaClientInitializationError("unreachable","6","P1001");
  jest.spyOn(console,"warn").mockImplementation(() => {});
  const rapid = jest.fn().mockRejectedValueOnce(err).mockResolvedValue(7);
  const response = withRetry(rapid);
  await jest.advanceTimersByTimeAsync(200);
  expect(await response).toBe(7);
  expect(rapid).toHaveBeenCalledTimes(2);

  const slow = jest.fn(async () => {
    await new Promise(resolve => setTimeout(resolve,5000));
    throw err;
  });
  const rejected = expect(withRetry(slow)).rejects.toBe(err);
  await jest.advanceTimersByTimeAsync(5000);
  await rejected;
  expect(slow).toHaveBeenCalledTimes(1);
});
