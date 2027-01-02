import { Prisma } from "@prisma/client";
import fs from "node:fs";
import * as markets from "../src/services/lines/sportsbookLines";
import prisma from "../src/db";
import { connectionIncident } from "../src/services/observability/sentry";
import { buildServer } from "../src/server";

describe("public API failure responses", () => {
  let app: ReturnType<typeof buildServer>;
  const internal = "private host db.example.invalid";
  beforeEach(() => {
    app = buildServer();
    app.get("/test/outage", async () => {
      throw new Prisma.PrismaClientInitializationError(internal, "6", "P1001");
    });
    app.get("/test/fault", async () => { throw new Error(internal); });
  });
  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });
  test("a quota denial on feedback stops subsequent public writes across routes", async () => {
    const denied = new Prisma.PrismaClientInitializationError("quota exceeded", "6", "P1001");
    const create = jest.spyOn(prisma.feedback, "create").mockRejectedValue(denied);
    for (const url of ["/api/feedback", "/api/feedback", "/api/subscribers/identify",
      "/api/analytics/estimate", "/api/players/p/game-shots/fetch"]) {
      const res = await app.inject({ method: "POST", url, payload: { message: "valid feedback" } });
      expect(res.statusCode).toBe(503);
      expect(Number(res.headers["retry-after"])).toBeGreaterThan(3500);
    }
    expect(create).toHaveBeenCalledTimes(1);
  });

  test("health requires a successful database probe and retries only after the cooldown", async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now);
    const query = jest.spyOn(prisma, "$queryRaw");
    query.mockRejectedValueOnce(new Error(internal)).mockResolvedValueOnce([1]);
    const fail = await app.inject({ url: "/api/health" });
    expect(fail.statusCode).toBe(503);
    expect(fail.headers["cache-control"]).toBe("no-store");
    expect(fail.body).not.toContain(internal);
    expect(fail.json()).toMatchObject({ status: "degraded", db: "error" });
    clock.mockReturnValue(now + 29_999);
    expect((await app.inject("/api/health")).statusCode).toBe(503);
    expect(query).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 30_000);
    const ok = await app.inject({ url: "/api/health" });
    expect(ok.statusCode).toBe(200);
    expect(query).toHaveBeenCalledTimes(2);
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
  const driverText = "Invalid query\n\nCan't reach database server at localhost";
  expect(connectionIncident(new Prisma.PrismaClientInitializationError(driverText, "6"))).toEqual(incident);
  expect(connectionIncident(new Error(driverText))).toBeUndefined();
  expect(connectionIncident(failure(driverText, "P1000"))).toBeUndefined();
});

describe("process liveness and outage isolation", () => {
  const disconnected = new Prisma.PrismaClientInitializationError("private host", "6", "P1001");
  let service: ReturnType<typeof buildServer>;
  afterEach(async () => {
    await service?.close();
    jest.restoreAllMocks();
  });

  test.each([
    ["a".repeat(40) + "\n", "a".repeat(40)],
    ["private host in an invalid deployment marker", null],
  ])("exposes only a valid deployment revision (%#)", async (stamp, expected) => {
    const read = fs.readFileSync;
    const mock = jest.spyOn(fs, "readFileSync").mockImplementation(((file, options) => {
      if (String(file).endsWith("revision.txt")) return stamp;
      return read(file, options);
    }) as typeof fs.readFileSync);
    try {
      service = buildServer();
    } finally {
      mock.mockRestore();
    }
    expect((await service.inject("/api/live")).json()).toEqual({ status: "ok", revision: expected });
  });

  test("process probe is independent of readiness and reports no private values", async () => {
    service = buildServer();
    const sql = jest.spyOn(prisma, "$queryRaw").mockRejectedValue(disconnected);
    const live = await service.inject({ url: "/api/live" });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: "ok", revision: null });
    expect(live.headers["cache-control"]).toBe("no-store");
    expect(sql).not.toHaveBeenCalled();
    expect((await service.inject({ url: "/api/health" })).statusCode).toBe(503);
    expect((await service.inject({ url: "/api/live" })).statusCode).toBe(200);
    expect(sql).toHaveBeenCalledTimes(1);
  });

  test("outage short-circuits public reads while keeping credential gates and recovery checks", async () => {
    service = buildServer();
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now);
    const sql = jest.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(disconnected).mockResolvedValueOnce([1]);
    const shots = "/api/players/p/game-shots?gameId=g";
    const find = jest.spyOn(prisma.shot, "findMany").mockResolvedValue([]);
    const directory = jest.spyOn(prisma.player, "findMany").mockResolvedValue([]);
    const count = jest.spyOn(prisma.player, "count").mockResolvedValue(0);
    const original = process.env.ADMIN_TOKEN;
    try {
      process.env.ADMIN_TOKEN = "test-only";
      expect((await service.inject("/api/health")).statusCode).toBe(503);
      for (const url of ["/api/players", "/api/players?s=1", shots, "/api/games/upcoming", "/api/elo"]) {
        const failed = await service.inject({ url });
        expect(failed.statusCode).toBe(503);
        expect(failed.headers["cache-control"]).toBe("no-store");
        expect(failed.headers["retry-after"]).toBe("30");
      }
      expect((await service.inject("/api/admin/players")).statusCode).toBe(401);
      expect(find).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect((await service.inject("/api/health")).statusCode).toBe(503);
      expect(sql).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 30_000);
      expect((await service.inject("/api/health")).statusCode).toBe(200);
      expect((await service.inject(shots)).statusCode).toBe(200);
      expect(find).toHaveBeenCalledTimes(1);
      // SQL recovery is independent of the roster worker. A cold
      // directory must never fall through to the historical player table.
      expect((await service.inject("/api/players")).statusCode).toBe(503);
      expect(directory).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(sql).toHaveBeenCalledTimes(2);
    } finally {
      if (original === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = original;
    }
  });

  test("an observed transport failure blocks repeated reads, then only one probe reopens access", async () => {
    service = buildServer();
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now);
    const sql = jest.spyOn(prisma, "$queryRaw").mockImplementation((async () => {
      await new Promise(resolve => setImmediate(resolve));
      return [1];
    }) as never);
    const noCode = new Prisma.PrismaClientInitializationError("Can't reach database server at localhost", "6");
    const find = jest.spyOn(prisma.shot, "findMany").mockRejectedValueOnce(noCode).mockResolvedValue([]);
    const read = () => service.inject("/api/players/p/game-shots?gameId=g");
    expect((await read()).statusCode).toBe(503);
    expect((await read()).statusCode).toBe(503);
    expect(find).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 30_000);
    const responses = await Promise.all([read(), read(), read()]);
    expect(responses.map(r => r.statusCode)).toEqual([200,200,200]);
    expect(sql).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledTimes(4);
  });
});

test("stale public snapshots stay readable without delaying the next refresh", async () => {
  let stale = true;
  const checked = "2026-12-26T13:00:00Z";
  const app = buildServer(undefined,
    { read: () => ({ updatedAt: checked, games: [], stale }) },
    { read: () => ({ checked, season: "2026-27", rows: [], forecasts: [], stale }) },
  );
  try {
    for (const [url, lifetime] of [["/api/slate", "s-maxage=60"], ["/api/ratings", "s-maxage=300"]]) {
      stale = true;
      const fallback = await app.inject(url);
      expect(fallback.statusCode).toBe(200);
      expect(fallback.json().stale).toBe(true);
      expect(fallback.headers["cache-control"]).toBe("no-store");
      stale = false;
      const refreshed = await app.inject(url);
      expect(refreshed.json().stale).toBe(false);
      expect(refreshed.headers["cache-control"]).toContain(lifetime);
    }
  } finally { await app.close(); }
});
