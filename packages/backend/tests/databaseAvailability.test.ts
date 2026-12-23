import { Prisma, type PrismaClient } from "@prisma/client";
import { withRetry } from "../src/db";
import { DatabaseAvailability } from "../src/services/observability/databaseAvailability";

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
