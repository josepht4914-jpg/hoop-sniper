import Fastify from "fastify";
import prisma from "../../src/db";
import { eloRoutes } from "../../src/routes/elo";
import * as engine from "../../src/services/analytics/eloEngine";
import { expectedScore } from "../../src/services/analytics/elo";

const app = Fastify();
app.register(eloRoutes, { prefix: "/api/elo" });
afterAll(async () => { await app.close(); });
afterEach(() => jest.restoreAllMocks());
const home = { id:"DEN-id", abbreviation:"DEN", name:"Denver Nuggets" };
const away = { id:"UTA-id", abbreviation:"UTA", name:"Utah Jazz" };

function seed() {
  const games = [0,1,2,3].map(n => ({id:"g"+n,season:n===0?"2024-25":"2025-26",
    homeTeam:home,awayTeam:away,homeScore:110,awayScore:100}));
  jest.spyOn(prisma.team,"findUnique").mockResolvedValue(home as never);
  jest.spyOn(prisma.eloRating,"findUnique").mockResolvedValue({rating:1510,gamesPlayed:4} as never);
  const lookup=jest.spyOn(prisma.eloHistory,"findMany").mockImplementation((async (q:any)=>{
    const rows=games.map((g,n)=>({gameId:g.id,gameDate:new Date(Date.UTC(2025,11,n+1)),
      isHome:true,marginOfVictory:10,preRating:1500,opponentRating:1500,won:true,delta:5,postRating:1505}))
      .filter((_,i)=>!q.where.game?.season||games[i].season===q.where.game.season);
    if ((q.orderBy[0]??q.orderBy).gameDate === "desc") rows.reverse();
    return rows.slice(0,q.take);
  }) as never);
  jest.spyOn(prisma.game,"findMany").mockResolvedValue(games as never);
  return lookup;
}

it("applies season and newest-N before returning chronological history and uses the actual home venue", async () => {
  const lookup=seed();
  const result=await app.inject({url:"/api/elo/DEN-id/history?season=2025-26&limit=2"});
  expect(result.statusCode).toBe(200);
  const rows=result.json().data.history;
  expect(rows.map((r:any)=>r.gameId)).toEqual(["g2","g3"]);
  expect(rows[0].expectedWinProb).toBeCloseTo(expectedScore(1500,1500,140));
  expect(lookup.mock.calls[0][0]).toMatchObject({where:{game:{season:"2025-26"}},take:2});
});

it("does not bypass the transfer limit with negative take or partially numeric strings",async()=>{
  const lookup=seed();
  for (const limit of ["-500000","7oops","0"]) {
    const result=await app.inject({url:"/api/elo/DEN-id/history?limit="+limit});
    expect(result.statusCode).toBe(400);
  }
  expect(lookup).not.toHaveBeenCalled();
});

it("does not cache a history response across an in-flight rating rebuild", async () => {
  const lookup = seed();
  jest.spyOn(engine, "eloRevision").mockReturnValueOnce(17).mockReturnValue(18);
  const url = "/api/elo/DEN-id/history?limit=3";
  const raced = await app.inject({url});
  expect(raced.headers["cache-control"]).toBe("no-store");
  const rebuilt = await app.inject({url});
  expect(rebuilt.headers["x-cache"]).toBe("MISS");
  expect((await app.inject({url})).headers["x-cache"]).toBe("HIT");
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("never displays a corrected score alongside a stale Elo win", async () => {
  seed();
  jest.mocked(prisma.game.findMany).mockResolvedValueOnce([{
    id: "g3", season: "2025-26", homeTeam: home, awayTeam: away, homeScore: 100, awayScore: 110,
  }] as never);
  const url = "/api/elo/DEN-id/history?limit=1";
  const raced = await app.inject({ url });
  expect(raced.json().data.history).toEqual([]);
  expect(raced.headers["cache-control"]).toBe("no-store");
  expect((await app.inject({ url })).json().data.history).toHaveLength(1);
});
