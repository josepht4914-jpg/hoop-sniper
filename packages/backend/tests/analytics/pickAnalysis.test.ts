import Fastify from "fastify";
import prisma from "../../src/db";
import { buildAnalysisEntry, picksRoutes } from "../../src/routes/picks";
import { detectModelOutputHallucination } from "../../src/services/ai/longFormAnalysis";
import { claudeMessage } from "../../src/services/ai/claude";
import { geminiMessage } from "../../src/services/ai/gemini";

jest.mock("../../src/db", () => ({
  __esModule: true,
  default: {
    game: { findUnique: jest.fn(), fields: { awayScore: "away" } },
    playerGameLog: { findMany: jest.fn() },
    playerStats: { findFirst: jest.fn() },
    expertPick: { findMany: jest.fn() },
    pickAnalysis: { findUnique: jest.fn(), upsert: jest.fn() },
  },
}));

const now = Date.now();
const past = new Date(now - 300_000);
const future = new Date(now + 300_000);
const homeTeam = { abbreviation: "OKC" };
const awayTeam = { abbreviation: "BOS" };
const game = {
  homeTeam, awayTeam, homeScore: null, awayScore: null, date: future,
  matchupAnalyses: [{ generatedAt: past, playerProjections: [{
    playerId: "p", name: "Player", teamAbbr: "OKC",
    projections: [{ stat: "points", low: 8, mid: 10, high: 12, bookLine: { book: "QA", value: 12, capturedAt: past.toISOString() } }],
  }] }],
};
const find = prisma.game.findUnique as jest.Mock;
const logs = prisma.playerGameLog.findMany as jest.Mock;
const stored = prisma.pickAnalysis.findUnique as jest.Mock;
const persist = prisma.pickAnalysis.upsert as jest.Mock;
const experts = prisma.expertPick.findMany as jest.Mock;
const request = (id: string) => buildAnalysisEntry(id, "p", "points", "under");
const env = process.env;

beforeEach(() => {
  process.env = { ...env };
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "GEMINI_API_KEY"]) delete process.env[name];
  jest.clearAllMocks();
  jest.spyOn(global, "fetch").mockRejectedValue(new Error("unmocked provider"));
  find.mockResolvedValue(game);
  logs.mockResolvedValue([10, 9, 12, 14].map(points => ({ points, game: { homeTeam, awayTeam } })));
  stored.mockResolvedValue(null);
  persist.mockResolvedValue({});
  experts.mockResolvedValue([]);
  (prisma.playerStats.findFirst as jest.Mock).mockResolvedValue(null);
});
afterEach(() => { jest.restoreAllMocks(); process.env = env; });

it("coalesces concurrent opens and separates above, below, and pushes without claiming a ranking", async () => {
  const [a, b] = await Promise.all([request("simultaneous"), request("simultaneous")]);
  expect(a).toEqual(b);
  expect(find).toHaveBeenCalledTimes(1);
  expect(a).toMatchObject({ok:true, entry: {provider: "template", analysis: expect.stringContaining("1 finished above this line, 2 below and 1 exactly")}});
  expect(JSON.stringify(a)).not.toContain("highest-edge");
  expect(persist).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

it("serves historical numbers without calling AI or pulling later trends", async () => {
  find.mockResolvedValue({ ...game, date: new Date(now - 2000) });
  stored.mockResolvedValue({ analysis: "lookahead", generatedAt: new Date(now), provider: "gemini" });
  const res = await request("live");
  expect(res).toMatchObject({ok:true, entry:{provider:"fallback",analysis:expect.stringContaining("Pregame projection")}});
  expect(logs).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
  expect(experts.mock.calls[0][0].where.fetchedAt.lt.getTime()).toBe(now - 2000);
});

it("does not use a report issued for the old start to generate pick analysis", async () => {
  const row = { ...game.matchupAnalyses[0], modelProjection: { issuedTip: future.toISOString() } };
  find.mockResolvedValue({ ...game, date: new Date(+future + 60_000), matchupAnalyses: [row] });
  expect(await request("rescheduled")).toMatchObject({ ok: false });
  expect(stored).not.toHaveBeenCalled();
  expect(logs).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

it("rejects stale prose and excludes unknown, duplicate and other-market signals", async () => {
  stored.mockResolvedValue({ analysis: "old", generatedAt: new Date(+past-1), provider: "gemini" });
  experts.mockResolvedValue(["points", "points", null, "pra"].map(stat => ({source:"A",stat,side:"under",line:12,fetchedAt:past})));
  const res = await request("stale");
  if (!res.ok) throw new Error(res.error);
  expect(res.cached).toBe(false);
  expect(res.entry.experts).toHaveLength(1);
  expect(res.entry.relatedExperts).toHaveLength(1);
});

it("serves current cached prose without re-fetching game logs", async () => {
  stored.mockResolvedValue({ analysis: "current", generatedAt: new Date(now-2000), provider: "gemini" });
  expect(await request("fresh")).toMatchObject({cached:true, entry:{analysis:"current"}});
  expect(logs).not.toHaveBeenCalled();
});

it("rejects invalid parameters before DB activity and accepts anonymous reads", async () => {
  const app = Fastify();
  await app.register(picksRoutes);
  try {
    const url = "/analysis?gameId=public&playerId=p&stat=points&side=";
    expect((await app.inject(url+"bad")).statusCode).toBe(400);
    expect(find).not.toHaveBeenCalled();
    const response = await app.inject(url+"under");
    expect(response.statusCode).toBe(200);
    expect(response.json().provider).toBe("template");
    const source = { gameDate: future.toISOString(), generatedAt: past.toISOString(),
      observedAt: past.toISOString(), bookSource: "QA", bookLine: 12, modelMid: 10 };
    expect(response.json().source).toMatchObject(source);
    const hot = await app.inject(url+"under");
    expect(hot.json().source).toMatchObject(source);
    expect(find).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});

it("rejects unsupported rankings and counts edge mismatches once", () => {
  const pick = { modelMid: 10, modelLow: 8, modelHigh: 12, bookLine: 12, edge: 2, strengthTier: "strong" as const };
  for (const text of ["strongest play", "edge of 8", "8-point edge"]) {
    expect(detectModelOutputHallucination(text, pick).severeCount).toBe(1);
  }
});

it("applies a single deadline across model fallback and rejects truncated responses", async () => {
  process.env.ANTHROPIC_API_KEY = process.env.GEMINI_API_KEY = "mock";
  const fetch = global.fetch as jest.Mock;
  fetch.mockResolvedValueOnce(new Response("not_found_error", {status:404}))
    .mockResolvedValueOnce(Response.json({content:[{type:"text", text:"cut"}], stop_reason:"max_tokens"}))
    .mockResolvedValueOnce(Response.json({candidates:[{finishReason:"MAX_TOKENS",content:{parts:[{text:"cut"}]}}]}));
  jest.spyOn(console, "warn").mockImplementation(() => {});
  await expect(claudeMessage("x", {model: "missing"})).rejects.toThrow("Incomplete");
  await expect(geminiMessage("x")).rejects.toThrow("Incomplete");
  expect(fetch.mock.calls[0][1].signal).toBe(fetch.mock.calls[1][1].signal);
  for (const call of fetch.mock.calls) expect(call[1].signal).toBeInstanceOf(AbortSignal);
});

it.each(["The model projects 77 points.", "His season average is 77.7 points.", "He averages 77 this season."])(
  "tries the next provider on an unsupported claim and persists only the verified response (%s)", async claim => {
  process.env.GEMINI_API_KEY = process.env.ANTHROPIC_API_KEY = "mock";
  jest.spyOn(console, "warn").mockImplementation(() => {});
  (global.fetch as jest.Mock)
    .mockResolvedValueOnce(Response.json({candidates: [{content:{parts:[{text:claim}]}}]}))
    .mockResolvedValueOnce(Response.json({content:[{type:"text",text:"The model projects 10 points."}]}));
  const res = await request("provider-recovery-" + claim.length);
  expect(res).toMatchObject({ok:true, entry:{provider:"claude",analysis:"The model projects 10 points."}});
  expect(persist).toHaveBeenCalledTimes(1);
  expect(persist.mock.calls[0][0].create).toMatchObject({provider:"claude", analysis:"The model projects 10 points."});
});

it.each(["future-report", "unknown-book", "missing-clock", "future-quote", "live", "invalid-band"])(
  "rejects %s before any analysis work or cache write", async reason => {
    const row = structuredClone(game);
    const report = row.matchupAnalyses[0];
    const projection = report.playerProjections[0].projections[0];
    const after = new Date(now + 200000);
    if (reason === "future-report") report.generatedAt = after;
    if (reason === "unknown-book") projection.bookLine.book = "unknown";
    if (reason === "missing-clock") projection.bookLine.capturedAt = "";
    if (reason === "future-quote") projection.bookLine.capturedAt = after.toISOString();
    if (reason === "live") Object.assign(projection.bookLine, { isPregame: false });
    if (reason === "invalid-band") projection.low = 11;
    find.mockResolvedValue(row);
    expect(await request("bad-" + reason)).toMatchObject({ ok: false });
    for (const call of [stored, logs, persist, experts, global.fetch]) expect(call).not.toHaveBeenCalled();
  });
