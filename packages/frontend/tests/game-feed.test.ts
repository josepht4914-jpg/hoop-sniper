// Run from packages/frontend with bun test tests/game-feed.test.ts
import { afterEach, expect, it, mock, setSystemTime } from "bun:test";
import { fetchPlayers, fetchUpcomingGames, fetchElo, fetchEloHistory, fetchGameLines, fetchGameMatchup } from "../src/api";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

const teams = {
  date:"2026-12-23T22:00:00Z", isFinal:false,
  homeTeam:{name:"Boston",abbreviation:"BOS"}, awayTeam:{name:"Dallas",abbreviation:"DAL"},
};
const response = (id: string, summary: string) =>
  Response.json({ data: { game: { ...teams, id }, summary } });

it("does not let an older request supersede an explicit refresh", async () => {
  let resolveOld!: (response: Response) => void;
  const fetch = mock()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(response("a", "fresh"));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const old = fetchGameMatchup("a");
  await fetchGameMatchup("a", true);
  resolveOld(response("a", "expired"));
  await old;
  expect((await fetchGameMatchup("a")).data.summary).toBe("fresh");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("propagates missing pregame forecasts instead of returning expired data", async () => {
  const start = Date.now();
  const message = "No pregame projection was recorded for this matchup.";
  globalThis.fetch = mock().mockResolvedValueOnce(response("b", "old"))
    .mockResolvedValueOnce(Response.json({ error: true, message }, { status: 404 })) as unknown as typeof globalThis.fetch;
  await fetchGameMatchup("b");
  setSystemTime(start + 301_000);
  await expect(fetchGameMatchup("b")).rejects.toThrow(message);
});

it("retries unavailable and stale line responses without caching them", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({ data: null }))
    .mockResolvedValueOnce(Response.json({ stale: true, data: { gameId: "c" } }))
    .mockResolvedValueOnce(Response.json({ data: { gameId: "c", playerProps: {} } }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchGameLines("c")).rejects.toThrow("Current lines unavailable");
  await expect(fetchGameLines("c")).rejects.toThrow("Current lines unavailable");
  expect((await fetchGameLines("c")).data?.gameId).toBe("c");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("keeps private 5xx messages out of the UI and retries clean empty markets", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({ error: "private database host" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ data: { gameId: "d", playerProps: {} } }))
    .mockResolvedValueOnce(Response.json({ data: { gameId: "d", playerProps: { p: [{ line: 11, book:"QA", market:"player_points" }] } } }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchGameMatchup("d")).rejects.toThrow("Data temporarily unavailable.");
  await fetchGameLines("d");
  expect((await fetchGameLines("d")).data?.playerProps.p).toHaveLength(1);
  await fetchGameLines("d");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("does not cache wrong-game, malformed, or misattributed quotes", async () => {
  const quote = { book:"QA", market:"spread", team:" bos ", line:0 };
  const event = {gameId:"quotes", homeTeam:"BOS", awayTeam:"DAL", spread:[quote]};
  const invalid = [
    { gameId:"wrong" }, { spread:[null] }, { spread:[{...quote, book:null}] },
    { spread:[{...quote, team:"MIA"}] }, { spread:[{...quote, line:"-5"}] },
    { total:[{book:"QA", market:"total", line:0}] }, { playerProps:{p:[null]} },
    { playerProps:{p:[{playerId:"other", market:"player_points", line:22, book:"QA"}]} },
  ];
  const responses = [...invalid, {}];
  const fetch = mock(async () => Response.json({data:{...event, ...responses.shift()}}));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  for (const _ of invalid) await expect(fetchGameLines("quotes")).rejects.toThrow("Current lines unavailable");
  const saved = await fetchGameLines("quotes");
  expect(saved.data?.spread).toEqual([{...quote, team:"BOS"}]);
  expect((await fetchGameLines("quotes")).data?.spread).toEqual(saved.data?.spread);
  expect(fetch).toHaveBeenCalledTimes(invalid.length + 1);
});

it("never labels a tied or incomplete legacy score final", async () => {
  for (const [key, homeScore, awayScore, final] of [
    ["tied", 101, 101, false], ["missing", 120, null, false],
    ["placeholder", 0, 0, false], ["complete", 110, 109, true],
  ] as const) {
    globalThis.fetch = mock(async () => Response.json({data:{
      game:{...teams, id:key, homeScore, awayScore, isFinal:true}, summary:"QA",
    }})) as unknown as typeof globalThis.fetch;
    expect((await fetchGameMatchup(key)).data.game?.isFinal).toBe(final);
  }
});

it("discards an invalid but unexpired legacy schedule from session storage", async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const removeItem = mock(() => {});
  const fetch = mock(async () => Response.json({data:[]}));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: () => JSON.stringify({expiresAt: Date.now() + 60_000, value:{data:[{}]}}),
    removeItem, setItem: () => {},
  }});
  try {
    expect((await fetchUpcomingGames(12)).data).toEqual([]);
    expect(removeItem).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    if (prior) Object.defineProperty(globalThis, "sessionStorage", prior);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

it("does not show expired Elo ratings or history as current during an outage", async () => {
  const now = Date.now();
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({ data: [{ teamId: "qa-elo", rating: 1500, teamName: "Boston", abbreviation: "BOS", gamesPlayed: 3, trend5: 0 }] }))
    .mockResolvedValueOnce(Response.json({ data: { team: { id: "qa-elo", name: "Boston", abbreviation: "BOS" }, history: [] } }))
    .mockImplementation(async () => Response.json({ error: true }, { status: 503 }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await fetchElo();
  await fetchEloHistory("qa-elo");
  setSystemTime(now + 61_000);
  await expect(fetchElo()).rejects.toThrow("Data temporarily unavailable.");
  await expect(fetchEloHistory("qa-elo")).rejects.toThrow("Data temporarily unavailable.");
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("rejects invalid directory and Elo rows and retries without caching unusable feeds", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({data: [null]}))
    .mockResolvedValueOnce(Response.json({data: []}))
    .mockResolvedValueOnce(Response.json({data: [{ teamId: "bad", rating: 1520 }]}))
    .mockResolvedValueOnce(Response.json({data: []}));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchPlayers(44)).rejects.toThrow("Invalid data feed");
  expect((await fetchPlayers(44)).data).toEqual([]);
  setSystemTime(Date.now() + 120_000);
  await expect(fetchElo()).rejects.toThrow("Invalid data feed");
  expect((await fetchElo()).data).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("never caches another game's model report under the requested event", async () => {
  const fetch = mock().mockResolvedValueOnce(response("prior", "Old matchup"))
    .mockResolvedValueOnce(response("current", "Current matchup"));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchGameMatchup("current")).rejects.toThrow("Matchup unavailable");
  expect((await fetchGameMatchup("current")).data.summary).toBe("Current matchup");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("rejects unsafe player card metadata and pagination before caching", async () => {
  const player = { id:"p", firstName:"Alex", lastName:"East" };
  const incoming = [{externalId:42},{position:{}},{jersey:[]},{}];
  const fetch = mock(async () => Response.json({
    data: [{...player, ...incoming.shift()}],
    pagination: {totalPages: incoming.length ? 1 : {}},
  }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  for (let i=0; i<4; ++i) await expect(fetchPlayers(45)).rejects.toThrow("Invalid data feed");
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("rejects partial game details and malformed team history before rendering", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(Response.json({data:{game:{id:"partial"},summary:"Incomplete"}}))
    .mockResolvedValueOnce(Response.json({data:{team:{id:"qa-team",name:"Boston",abbreviation:"BOS"},history:[null]}}));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  await expect(fetchGameMatchup("partial")).rejects.toThrow();
  await expect(fetchEloHistory("qa-team")).rejects.toThrow("Invalid rating history");
});
