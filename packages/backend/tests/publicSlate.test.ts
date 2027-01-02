import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildServer } from "../src/server";
import { DatabaseAvailability } from "../src/services/observability/databaseAvailability";
import { PLAYER_PROJECTION_VERSION } from "../src/services/analytics/projectionVersion";
import { SlateService, checkpoint } from "../src/services/slates/slateService";
import { dayKey, Fixture, schedule, readModelBatch } from "../src/services/slates/slateInputs";
import { clearGameCaches } from "../src/routes/games";
import * as best from "../src/services/bestBets/bestBetsSnapshot";
import prisma from "../src/db";

const h = 3_600_000;
const tip = Date.parse("2026-12-25T22:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const game: Fixture = {
  id: "912345", tip: iso(tip), home: "NY", away: "GS", homeId: "1", awayId: "2", state: "scheduled",
};
const players = [
  { name: "One", team: "NY", pts: 18, reb: 6, ast: 5 },
  { name: "Two", team: "GS", pts: 22, reb: 5, ast: 4 },
];
const model = (when: number) => ({
  home: "NYK", away: "GSW", tip: iso(tip), generatedAt: iso(when),
  players: [...players, { ...players[0], name: "Three" }],
});

function fixture(file?: string) {
  const t = { now: tip - 24 * h, game: { ...game } };
  const schedule = jest.fn(async (day: string) => day === dayKey(Date.parse(t.game.tip)) ? [t.game] : []);
  const project = jest.fn(async () => players);
  const availability = jest.fn(async (): Promise<{ name: string; team: string; status: string }[]> => []);
  const deps = { now: () => t.now, project, availability, schedule, file };
  return { service: new SlateService(deps), deps, t };
}

afterEach(() => { jest.restoreAllMocks(); clearGameCaches(); });

test("the clock coalesces work and only revisits due games, including the 24-hour boundary after a day off", async () => {
  const { service, deps, t } = fixture();
  t.now = tip - 31 * h;
  await Promise.all([service.tick(), service.tick(), service.tick()]);
  expect(deps.schedule).toHaveBeenCalledTimes(2);
  expect(service.read()?.games[0].phase).toBe("preview");
  t.now += 10_000;
  await service.tick();
  expect(deps.schedule).toHaveBeenCalledTimes(2);
  t.now = tip - 24 * h;
  await service.tick();
  t.now = tip - 3 * h;
  await service.tick();
  const previous = service.read()?.games[0];
  expect(previous?.phase).toBe("pregame");
  t.now = tip - h / 2;
  await service.tick();
  expect(service.read()?.games[0]).toMatchObject({
    phase: "lineup", generatedAt: previous?.generatedAt, checkedAt: iso(t.now),
  });
  expect(deps.availability).toHaveBeenCalledTimes(4);
  expect(deps.project).toHaveBeenCalledTimes(3);
  t.now = tip;
  expect(service.read()?.games[0].phase).toBe("locked");
  await service.acceptModels([model(tip)]);
  expect(deps.project).toHaveBeenCalledTimes(3);
  expect(service.read()?.games[0].players).toEqual(players);
  t.now = tip + 8 * h;
  expect(service.read()?.games).toEqual([]);
});

test("a changed late injury triggers re-projection, a failed check preserves the last timestamp", async () => {
  const { service, deps, t } = fixture();
  t.now = tip - 3 * h;
  await service.tick();
  t.now = tip - h / 2;
  deps.availability.mockRejectedValueOnce(Error("offline"));
  await service.tick();
  expect(service.read()).toMatchObject({ stale: true, games: [{ phase: "pregame", checkedAt: iso(tip - 3 * h) }] });
  t.now += 5 * 60_000;
  deps.availability.mockResolvedValueOnce([{name:"Three",team:"NY",status:"Out"}]);
  await service.tick();
  expect(deps.project).toHaveBeenCalledTimes(2);
  expect(service.read()).toMatchObject({ stale: false, games: [{ phase: "lineup" }] });
});

test("matching model forecasts take priority, exclude out players, and expire before stale lineup checks", async () => {
  const { service, deps, t } = fixture();
  deps.availability.mockResolvedValue([{ name: "Three Jr.", team: "NY", status: "Out" }]);
  await service.acceptModels([model(tip - 26 * h)]);
  expect(service.read()?.games[0]).toMatchObject({ source: "model", players });
  t.now = tip - 3 * h;
  await service.tick();
  expect(service.read()?.games[0].source).toBe("public");
  t.now = tip - h / 2;
  await service.tick();
  expect(service.read()?.games[0].source).toBe("public");
  await service.acceptModels([model(t.now)]);
  expect(service.read()?.games[0].source).toBe("model");
  expect(service.read()?.games[0].players).toEqual(players);
});

test("a small tip change cannot relabel a model captured for the previous start time", async () => {
  const { service, t, deps } = fixture();
  t.now = tip - 3 * h;
  const old = model(t.now);
  await service.acceptModels([old]);
  expect(service.read()?.games[0].source).toBe("model");
  t.game.tip = iso(tip + 5 * 60_000);
  await service.acceptModels([old]);
  expect(service.read()?.games[0]).toMatchObject({ source: "public", tip: t.game.tip, players });
  expect(deps.project).toHaveBeenCalledTimes(1);
});

test("a delayed older model batch cannot roll back the next lineup check", async () => {
  const { service, t, deps } = fixture();
  t.now = tip - 3 * h;
  const current = model(t.now);
  await service.acceptModels([current]);
  t.now = tip - h / 2;
  const older = model(tip - 4 * h);
  older.players = older.players.map(p => ({ ...p, pts: 0 }));
  await service.acceptModels([older]);
  expect(service.read()?.games[0]).toMatchObject({
    source: "model", phase: "lineup", generatedAt: current.generatedAt, checkedAt: iso(t.now), players: current.players,
  });
  expect(deps.project).not.toHaveBeenCalled();
});

test("mid-computation tip, missing team, postponed game and changed tip cannot publish invalid predictions", async () => {
  const { service, deps, t } = fixture();
  deps.project.mockResolvedValueOnce([players[0]]);
  await service.tick();
  expect(service.read()).toBeUndefined();
  t.now += h;
  await service.tick();
  expect(service.read()?.games).toHaveLength(1);
  t.now += h;
  t.game.state = "removed";
  await service.tick();
  expect(service.read()?.games).toEqual([]);
  t.now += h;
  t.game.state = "scheduled";
  t.game.tip = iso(tip + h);
  deps.project.mockImplementationOnce(async () => { t.now = tip + h; return players; });
  await service.tick();
  expect(service.read()?.games).toEqual([]);
});

test("a restart recovers the model without SQL and a corrupt cache is ignored", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hoop-slate-"));
  const file = join(dir, "board.json");
  try {
    const a = fixture(file);
    a.t.now = tip - 6 * h;
    await a.service.acceptModels([model(a.t.now)]);
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.entries[0].forecast.projectionVersion).toBe(PLAYER_PROJECTION_VERSION);
    // A pre-upgrade forecast must never inherit today's model label on restart.
    delete saved.entries[0].forecast.projectionVersion;
    await writeFile(file, JSON.stringify(saved));
    const b = fixture(file);
    b.t.now = tip - 3 * h;
    await b.service.restore();
    expect(b.service.read()?.games).toHaveLength(1);
    await b.service.tick();
    expect(b.deps.project).not.toHaveBeenCalled();
    expect(b.service.read()?.games[0].projectionVersion).toBeUndefined();
    expect(b.service.read()?.games[0]).toMatchObject({ phase: "pregame", source: "model" });
    await writeFile(file, '{"entries":[{"forecast":{"secret":"bad"}}]}');
    const c = fixture(file);
    await c.service.restore();
    expect(c.service.read()).toBeUndefined();
  } finally { await rm(dir, { force: true, recursive: true }); }
});

test("an outage and 100 concurrent public reads trigger zero SQL and no additional feed calls", async () => {
  const { service, deps } = fixture();
  const db = new DatabaseAvailability(prisma);
  const gate = jest.spyOn(db, "allowRead");
  const sql = jest.spyOn(prisma, "$queryRaw").mockRejectedValue(Error("no database"));
  db.unavailable();
  const app = buildServer(db, service);
  try {
    expect((await app.inject("/api/slate")).statusCode).toBe(503);
    await service.tick();
    const responses = await Promise.all(Array.from({length:100}, () => app.inject("/api/slate")));
    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      expect(response.json().games[0].players).toEqual(players);
      expect(response.headers["cache-control"]).toContain("s-maxage=60");
      expect(response.body).not.toContain("homeId");
    }
    expect(gate).not.toHaveBeenCalled();
    expect(sql).not.toHaveBeenCalled();
    expect(deps.project).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});

test("empty picks expire after fifteen minutes independently of the schedule and scheduled writes", async () => {
  const app = buildServer();
  const fetch = jest.spyOn(best, "getOrComputeSnapshot").mockResolvedValue({
    source: "route-fallback", slateDate: best.slateDateCT(), cached: false,
    result: { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 },
  });
  const games = jest.spyOn(prisma.game, "findMany").mockResolvedValue([]);
  jest.spyOn(prisma.game, "findFirst").mockResolvedValue(null);
  try {
    const read = async () => {
      expect((await app.inject("/api/games/best-bets")).statusCode).toBe(200);
      expect((await app.inject("/api/games/upcoming")).statusCode).toBe(200);
    };
    await read();
    const clock = Date.now();
    const time = jest.spyOn(Date, "now").mockReturnValue(clock + 60_000);
    await read();
    expect(fetch).toHaveBeenCalledTimes(1);
    time.mockReturnValue(clock + 2 * 60_000);
    await read();
    expect(fetch).toHaveBeenCalledTimes(1);
    time.mockReturnValue(clock + 15 * 60_000);
    await read();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(games).toHaveBeenCalledTimes(1);
    clearGameCaches();
    await read();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(games).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
});

function espnEvent(id: string, name = "STATUS_SCHEDULED") {
  return { id, date: game.tip, status: { type: { state: "pre", name } },
    competitions: [{ competitors: ["home","away"].map((homeAway, i) =>
      ({ homeAway, team: { id: String(i + 1), abbreviation: i ? "GS" : "NY" } })) }] };
}

test("ESPN schedule parsing rejects malformed games, understands DST and treats postponements separately", async () => {
  const event = espnEvent(game.id, "STATUS_POSTPONED");
  const rows = await schedule(dayKey(tip), async () => Response.json({events:[{},event]}));
  expect(rows[0]).toMatchObject({...game, state:"removed"});
  expect(rows.partial).toBe(true);
  await expect(schedule(dayKey(tip), async () => Response.json({events:[{}]}))).rejects.toThrow();
  expect(dayKey(Date.parse("2026-03-08T04:30:00Z"),1)).toBe("20260308");
  expect(dayKey(Date.parse("2026-11-01T04:30:00Z"),1)).toBe("20261102");
  expect(checkpoint(0)).toBe("locked");
});

test("a partial ESPN day preserves missing forecasts, honors postponements and retries in five minutes", async () => {
  const { deps, t } = fixture();
  t.now = tip - 6 * h;
  let events: unknown[] = [espnEvent(game.id), espnEvent("912346")];
  const service = new SlateService({
    ...deps,
    schedule: day => schedule(day, async () => Response.json({ events: day === dayKey(tip) ? events : [] })),
  });
  await service.tick();
  const previous = service.read()!.games;
  expect(previous).toHaveLength(2);
  t.now += h;
  events = [{ ...espnEvent(game.id), competitions: [] }, espnEvent("912346", "STATUS_POSTPONED")];
  await service.tick();
  expect(service.read()).toMatchObject({ stale: true, games: [previous[0]] });
  events = []; // A complete empty day can confirm the remaining removal.
  t.now += 4 * 60_000;
  await service.tick();
  expect(service.read()).toMatchObject({ stale: true, games: [previous[0]] });
  t.now += 60_000;
  await service.tick();
  expect(service.read()).toMatchObject({ stale: false, games: [] });
  expect(deps.project).toHaveBeenCalledTimes(2);
});

test("a single compact database query normalizes ESPN aliases and rejects malformed stats", async () => {
  const row = { gameId:"g", home:"NYK", away:"GSW", tip:new Date(tip), generatedAt:new Date(tip-3*h) };
  const query = jest.spyOn(prisma, "$queryRaw").mockResolvedValue([
    ...players.map((p,i) => ({...p,...row,side:i?"away":"home"})),
    {...row,side:"home",name:"invalid",pts:null,reb:0,ast:0},
  ]);
  const games = await readModelBatch(prisma,new Date(tip-h));
  expect(games[0].players).toEqual(players);
  expect(query).toHaveBeenCalledTimes(1);
});

test("the database batch cannot relabel issued forecasts when both schedules move", async () => {
  const row = { gameId: "g", home: "NYK", away: "GSW", tip: new Date(tip),
    generatedAt: new Date(tip - 3 * h), updatedAt: new Date(tip - 2 * h) };
  const query = jest.spyOn(prisma, "$queryRaw");
  const batch = async (modelProjection: unknown) => {
    query.mockResolvedValueOnce(players.map((p, i) => ({
      ...p, ...row, modelProjection, side: i ? "away" : "home",
    })));
    return readModelBatch(prisma, new Date(tip - h));
  };
  for (const issuedTip of [iso(tip - 300_000), iso(tip + 300_000), "invalid", null]) {
    expect(await batch({ issuedTip })).toEqual([]);
  }
  expect(await batch(null)).toEqual([]); // An edit after an unstamped report requires a fresh forecast.
  expect(await batch({ issuedTip: iso(tip) })).toMatchObject([{ tip: iso(tip), players }]);
  row.updatedAt = new Date(tip - 4 * h);
  expect(await batch(null)).toMatchObject([{ tip: iso(tip), players }]);
});

test("a saved legacy public slate stays visible until an upgraded explanation can replace it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hoop-upgrade-"));
  const file = join(dir, "board.json");
  try {
    const old = fixture(file);
    await old.service.tick();
    const fresh = fixture(file);
    await fresh.service.restore();
    fresh.deps.project.mockRejectedValueOnce(Error("offline"));
    await fresh.service.tick();
    expect(fresh.service.read()?.games[0].players).toEqual(players);
    expect(fresh.service.read()?.stale).toBe(true);
    fresh.t.now += 5 * 60_000;
    const upgraded = players.map(p => ({
      ...p, basis: { prior: "NBA", priorPct: 18, games: 13, season: { ...p, min: 24 },
        court: .5, backToBackPct: 0, base: p, min: 27, out: [] },
    }));
    fresh.deps.project.mockResolvedValueOnce(upgraded);
    await fresh.service.tick();
    expect(fresh.service.read()?.games[0].players[0].basis?.priorPct).toBe(18);
    const second = fixture(file);
    second.t.now = fresh.t.now;
    await second.service.restore();
    await second.service.tick();
    expect(second.deps.project).not.toHaveBeenCalled();
    expect(second.service.read()?.games[0].players[1].basis?.games).toBe(13);
  } finally { await rm(dir, { force: true, recursive: true }); }
});

test("includes compact full-model context without exporting the raw input or dropping older model rows", async () => {
  const row = { gameId: "g", home: "NYK", away: "GSW", tip: new Date(tip), generatedAt: new Date(tip - h),
    base: { pts: 17.8, reb: 6, ast: 5 }, seasonPts: 16,
    factors: [{ label: "Pace", delta: .2, detail: "Never sent" }] };
  jest.spyOn(prisma, "$queryRaw").mockResolvedValue([
    { ...players[0], ...row, side: "home" },
    { ...players[1], ...row, base: null, side: "away" },
  ]);
  const [batch] = await readModelBatch(prisma, new Date(tip - h));
  expect(batch.players[0].model).toEqual({
    base: row.base, seasonPts: 16, factors: [{ label: "Pace", delta: .2 }],
  });
  expect(batch.players[1]).toEqual(players[1]);
  expect(JSON.stringify(batch)).not.toContain("Never sent");
});

test("Atom and Best Bets share one cold snapshot and open-game check, then read from memory", async () => {
  const app = buildServer();
  const gameDate = new Date(Date.now() + h);
  const generatedAt = new Date(Date.now() - 30_000);
  const price = { gameId: "g", gameLabel: "NY @ GS", gameDate: gameDate.toISOString(),
    generatedAt: generatedAt.toISOString(), observedAt: generatedAt.toISOString(),
    market: "spread" as const, side: "away" as const, bookSource: "QA", bookLine: -5,
    modelValue: 1, edge: -4, score: 1, rationale: "" };
  const read = jest.spyOn(best, "getOrComputeSnapshot").mockResolvedValue({
    source: "scheduler", slateDate: best.slateDateCT(), cached: true,
    result: { data: [], gameBets: [price], totalQualifying: 0, totalQualifyingGames: 1 },
  });
  const lookup = jest.spyOn(prisma.game, "findMany").mockResolvedValue([
    { id: "g", date: gameDate, matchupAnalyses: [{ generatedAt }] } as never,
  ]);
  try {
    const requests = Array.from({ length: 60 }, (_, i) => i % 2 ? "/feed.xml" : "/api/games/best-bets");
    const responses = await Promise.all(requests.map(path => app.inject(path)));
    expect(responses.every(r => r.statusCode === 200)).toBe(true);
    expect(responses[1].body).toContain("AWAY +5.0");
    expect((await app.inject("/api/games/best-bets")).json().gameBets).toEqual([price]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    clearGameCaches();
    lookup.mockResolvedValueOnce([]);
    expect((await app.inject("/feed.xml")).body).toContain("No open picks");
    expect(read).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
});

test("all concurrent readers discard a board invalidated during a database read", async () => {
  const { publicBoard } = await import("../src/services/bestBets/publicBoard");
  const app = buildServer();
  const row = { source: "scheduler", slateDate: best.slateDateCT(), cached: true,
    result: { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 },
  } as const;
  const saved = { computedAt: new Date(Date.now() - 1000), source: row.source, payload: row.result };
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const read = jest.spyOn(prisma.dailyBestBetSnapshot, "findUnique")
    .mockImplementationOnce(() => pause.then(() => saved) as never).mockResolvedValue(saved as never);
  try {
    const first = Promise.allSettled(Array.from({ length: 20 }, () => publicBoard(app.log)));
    expect(read).toHaveBeenCalledTimes(1);
    clearGameCaches();
    const next = publicBoard(app.log);
    release();
    const old = await first;
    expect(old.every(x => x.status === "rejected")).toBe(true);
    expect((await next).result).toEqual(row.result);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { release(); await app.close(); }
});

test("sequential feed and Best Bets visitors share even a memory-only board until expiry or publication", async () => {
  const app = buildServer();
  const start = Date.now();
  const clock = jest.spyOn(Date, "now").mockReturnValue(start);
  const read = jest.spyOn(best, "getOrComputeSnapshot").mockResolvedValue({
    source: "route-fallback", cached: false, schemaMissing: true, slateDate: best.slateDateCT(),
    result: { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 },
  });
  try {
    const path = "/api/games/best-bets";
    expect((await app.inject(path)).json()).toMatchObject({ _cached: false, _schemaMissing: true });
    for (let i = 0; i < 10; i++) expect((await app.inject("/feed.xml")).statusCode).toBe(200);
    clock.mockReturnValue(start + 15 * 60_000 - 1);
    expect((await app.inject(path)).json()).toMatchObject({ _cached: true, _schemaMissing: true });
    expect(read).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(start + 15 * 60_000);
    expect((await app.inject(path)).json()._cached).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
    clearGameCaches();
    expect((await app.inject(path)).json()._cached).toBe(false);
    expect(read).toHaveBeenCalledTimes(3);
  } finally { clock.mockRestore(); await app.close(); }
});

test("a public injury fallback cannot erase the last model timestamp", async () => {
  const { service, t, deps } = fixture();
  t.now = tip - 4 * h;
  await service.acceptModels([model(t.now)]);
  deps.availability.mockResolvedValue([{ name: "Three", team: "NY", status: "Out" }]);
  t.now = tip - 3 * h;
  const old = model(tip - 5 * h);
  old.players = old.players.map(p => ({ ...p, pts: 0 }));
  await service.acceptModels([old]);
  expect(service.read()?.games[0].source).toBe("public");
  t.now = tip - h / 2;
  await service.tick();
  expect(service.read()?.games[0]).toMatchObject({ phase: "lineup", source: "public", players });
});
