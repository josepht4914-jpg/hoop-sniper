import { PrismaClient } from "@prisma/client";
import { ingestStatsProjections } from "../src/services/ingest/statsProjections";
import { fetchExpertConsensus } from "../src/services/consensus/expertConsensus";

const player = { id: "p", firstName: "Test", lastName: "Player", teamId: "a" };
const game = {
  id: "g", date: new Date(Date.now() + 3600000),
  awayTeam: { id: "a", abbreviation: "DAL", name: "Dallas" },
  homeTeam: { id: "b", abbreviation: "GSW", name: "Golden State" },
};
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});
function row(match: string) {
  const values = ["<b>18.1</b>", "", "3", "1", "1", ".4", ".7", "2.5", "0", "34.2", "2"];
  return '<tr class="new"><td><a fp-player-name="Test Player">Test Player</a> <small>(DAL - SG)</small></td>' +
    '<td data-tooltip="defense">' + match + '</td>' +
    values.map(v => '<td class="center">' + v + '</td>').join("") + "</tr>";
}
function statsDb() {
  return {
    player: { findMany: jest.fn().mockResolvedValue([player]) },
    game: { findMany: jest.fn().mockResolvedValue([game]) },
    statsProjection: { upsert: jest.fn() },
  };
}
it("handles real away labels and never shifts columns across an empty stat", async () => {
  const db = statsDb();
  global.fetch = jest.fn().mockResolvedValue(new Response(row("at GSW")));
  db.player.findMany.mockResolvedValue([{...player, id:"wrong",teamId:"b"},player]);
  const r = await ingestStatsProjections(db as unknown as PrismaClient);
  expect(db.statsProjection.upsert.mock.calls[0][0].create.playerId).toBe("p");
  expect(r.errors).toEqual([]);
  expect(db.statsProjection.upsert.mock.calls.map(([a]) => [a.create.stat,a.create.projectedValue,a.create.projectedMinutes]))
    .toEqual([["points",18.1,34.2],["assists",3,34.2],["threes",2.5,34.2]]);
  expect(global.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({signal: expect.any(AbortSignal)}));
});
it("rejects shifted projections when a whole stat cell is missing or added", async () => {
  const db = statsDb();
  const complete = row("at GSW");
  const missing = complete.replace('<td class="center"></td>', "");
  const extra = complete.replace("</tr>", '<td class="center">12</td></tr>');
  global.fetch = jest.fn().mockResolvedValue(new Response(missing + extra));
  const result = await ingestStatsProjections(db as unknown as PrismaClient);
  expect(result.errors).toEqual(["Skipped 2 FantasyPros rows with unexpected stat columns"]);
  expect(db.statsProjection.upsert).not.toHaveBeenCalled();
});
it("uses venue to distinguish consecutive meetings and skips ambiguous bare opponents", async () => {
  const db = statsDb();
  const first = { ...game, id: "home", homeTeam: game.awayTeam, awayTeam: game.homeTeam };
  const second = { ...game, id: "away", date: new Date(+game.date + 86400000) };
  db.game.findMany.mockResolvedValue([first, second]);
  global.fetch = jest.fn().mockResolvedValue(new Response(
    row("at GSW") + row("@ GSW") + row("vs. GSW") + row("GSW")));
  const result = await ingestStatsProjections(db as unknown as PrismaClient);
  expect(result.rowsResolvedGame).toBe(3);
  expect(db.statsProjection.upsert.mock.calls.map(([a]) => a.create.gameId))
    .toEqual(["away", "away", "away", "away", "away", "away", "home", "home", "home"]);
});
it("cannot silently substitute a different opponent or write after tip", async () => {
  const db = statsDb();
  global.fetch = jest.fn().mockResolvedValue(new Response(row("at NYK") + row("vs GSW") + row("at GSW")));
  db.game.findMany.mockResolvedValue([{...game,date:new Date(0)}]);
  const r = await ingestStatsProjections(db as unknown as PrismaClient);
  expect(r.rowsResolvedGame).toBe(1);
  expect(db.statsProjection.upsert).not.toHaveBeenCalled();
});
it("leaves late games out of expert refreshes without contacting providers", async () => {
  const db = { game: { findUnique: jest.fn().mockResolvedValue({...game,date:new Date(0)}) } };
  global.fetch = jest.fn();
  const r = await fetchExpertConsensus(db as unknown as PrismaClient, "g");
  expect(r.picksWritten).toBe(0);
  expect(global.fetch).not.toHaveBeenCalled();
});
it("structured picks still work without an AI key and ambiguous names stay unassigned", async () => {
  const db = {
    game: { findUnique: jest.fn().mockResolvedValue(game) },
    player: { findMany: jest.fn().mockResolvedValue([player, {...player,id:"p2",firstName:"Another"}]) },
    expertPick: { upsert: jest.fn(), create: jest.fn(), findFirst: jest.fn() },
  };
  const prop = {sport:"NBA",market_id:156,event_id:1,participant:{player:{first_name:"Test",last_name:"Player",team:"DAL"}},projection:{recommended_side:"over"},over:{line:10.5}};
  const env = process.env;
  process.env = { ...env, NODE_ENV:"production", ANTHROPIC_API_KEY:"", CLAUDE_API_KEY:"", GEMINI_API_KEY:"" };
  try {
    const event = { id:1, sport:"NBA", status:"scheduled", home:"GSW", visitor:"DAL",
      scheduled:game.date.toISOString().slice(0,19).replace("T"," ") };
    const events = [event, {...event,id:2,status:"closed"}, {...event,id:3,home:"DEN"},
      {...event,id:4,scheduled:new Date(+game.date+86400000).toISOString().slice(0,19).replace("T"," ")},
      {...event,id:5,status:"inprogress"}];
    const props = [prop, {...prop,participant:{player:{first_name:"",last_name:"Player",team:"DAL"}}},
      ...[2,3,4,5,6].map(event_id=>({...prop,event_id,over:{line:10+event_id}}))];
    const slate = JSON.stringify({sport:"NBA",events,pbcsData:{props}});
    global.fetch = jest.fn().mockResolvedValue(new Response(
      '<script type="application/json" class="island-props">' + slate + '</script>'));
    const r = await fetchExpertConsensus(db as unknown as PrismaClient,"g");
    expect(r.picksMatched).toBe(1);
    expect(r.picksWritten).toBe(2);
    expect(db.expertPick.create.mock.calls[0][0].data.playerId).toBeNull();
  } finally { process.env = env; }
});
