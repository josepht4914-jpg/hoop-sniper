import { Prisma } from "@prisma/client";
import * as markets from "../src/services/lines/sportsbookLines";
import prisma from "../src/db";
import { connectionIncident } from "../src/services/observability/sentry";
import { buildServer } from "../src/server";

describe("public API failure responses", () => {
  const app = buildServer();
  const internal = "private host db.example.invalid";
  beforeAll(() => {
    app.get("/test/outage", async () => {
      throw new Prisma.PrismaClientInitializationError(internal, "6", "P1001");
    });
    app.get("/test/fault", async () => { throw new Error(internal); });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await app.close(); });
  test("health requires a successful database probe and recovers on next check", async () => {
    const query = jest.spyOn(prisma, "$queryRaw");
    query.mockRejectedValueOnce(new Error(internal)).mockResolvedValueOnce([1]);
    const fail = await app.inject({ url: "/api/health" });
    expect(fail.statusCode).toBe(503);
    expect(fail.headers["cache-control"]).toBe("no-store");
    expect(fail.body).not.toContain(internal);
    expect(fail.json()).toMatchObject({ status: "degraded", db: "error" });
    const ok = await app.inject({ url: "/api/health" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "ok", db: "ok" });
  });
  test.each([["outage", 503], ["fault", 500]] as const)("sanitizes %s", async (route, code) => {
    const res = await app.inject({ url: "/test/" + route });
    expect(res.statusCode).toBe(code);
    expect(res.body).not.toContain(internal);
    expect(res.headers["cache-control"]).toBe("no-store");
    if (code === 503) expect(res.headers["retry-after"]).toBe("30");
  });
  test("real operator gate rejects missing/invalid tokens, accepts a local credential and disables safely", async () => {
    const saved = process.env.ADMIN_TOKEN;
    const lookup = jest.spyOn(prisma.player, "findMany").mockResolvedValue([]);
    jest.spyOn(prisma.player, "count").mockResolvedValue(0);
    const get = (token?: string) => app.inject({
      url: "/api/admin/players", headers: token ? { "x-admin-token": token } : {},
    });
    try {
      process.env.ADMIN_TOKEN = "test-only";
      expect((await get()).statusCode).toBe(401);
      expect((await get("incorrect")).statusCode).toBe(401);
      expect(lookup).not.toHaveBeenCalled();
      expect((await get("test-only")).statusCode).toBe(200);
      expect(lookup).toHaveBeenCalledTimes(1);
      delete process.env.ADMIN_TOKEN;
      expect((await get("test-only")).statusCode).toBe(503);
    } finally {
      if (saved === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = saved;
    }
  });
  test("does not cache a line provider failure as an empty market", async () => {
    const url = "/api/games/test-recovery/lines";
    const empty = { gameId:"test-recovery",homeTeam:"BOS",awayTeam:"DAL",
      spread:[],total:[],h2h:[],playerProps:{},fetchedAt:new Date().toISOString() };
    const fetchLines = jest.spyOn(markets, "getLinesForGame")
      .mockResolvedValueOnce({ ...empty, errors:["provider down"] })
      .mockResolvedValueOnce({ ...empty, errors:[] });
    const fail = await app.inject({ url });
    expect(fail.statusCode).toBe(503);
    expect(fail.headers["cache-control"]).toBe("no-store");
    expect((await app.inject({url})).statusCode).toBe(200);
    expect(fetchLines).toHaveBeenCalledTimes(2);
  });
});

test("groups the same unreachable database across routes without hiding other faults", () => {
  const failure = (route: string, code: string) =>
    new Prisma.PrismaClientInitializationError(route, "6", code);
  const incident = connectionIncident(failure("player.findMany", "P1001"));
  expect(incident).toBeDefined();
  expect(connectionIncident(failure("eloRating.findMany", "P1001"))).toEqual(incident);
  expect(connectionIncident(failure("game.findMany", "P1000"))).toBeUndefined();
  expect(connectionIncident(new Error("P1001"))).toBeUndefined();
});
