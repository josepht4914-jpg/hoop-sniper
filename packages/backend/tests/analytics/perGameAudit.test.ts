import prisma from "../../src/db";
import { buildServer } from "../../src/server";
import { estimateOutcome, binomialCdfComplement, poissonCdfComplement } from "../../src/services/analytics/estimator";
import { computeOnOff } from "../../src/services/analytics/onoff";
import { computeWowy } from "../../src/services/analytics/wowy";
import { pointsForShot, classifyZone, getShotAggregation } from "../../src/services/analytics/shotAggregation";
import { aggregateMatchup } from "../../src/services/analytics/matchup";

const app = buildServer();
afterEach(() => jest.restoreAllMocks());
afterAll(async () => { await app.close(); });

const stint = (gameId: string, homePlayers: string, awayPlayers: string, homePoints: number, awayPoints: number) =>
  ({ gameId, homePlayers, awayPlayers, homePoints, awayPoints });
const lineups = [
  stint("away", "c,d", "a10,b10", 9, 2),
  stint("away", "c,d", "a1, b1", 0, 4),
  stint("home", "a1,b1", "c,d", 6, 0),
  stint("home", "e,f", "c,d", 10, 8),
  stint("other", "x,y", "k,l", 120, 30),
];
test("off stints use the away player's perspective even before their first appearance", () => {
  expect(computeOnOff("a1", lineups)).toMatchObject({
    on: { stints: 2, netPoints: 10 }, off: { stints: 2, netPoints: -5 }, sampleSize: 4, delta: 750,
  });
});
test("WOWY parses whole trimmed IDs and scopes all splits to confirmed shared team games", () => {
  expect(computeWowy("a1", "b1", lineups)).toMatchObject({
    bothOn: { stints: 2, netPoints: 10 }, bothOff: { stints: 2, netPoints: -5 }, sampleSize: 4,
  });
  expect(computeWowy("a1", "c", lineups).sampleSize).toBe(0);
});
test("ambiguous in-game sides never generate a bench attribution", () => {
  expect(computeOnOff("a", [stint("g","a","t",2,1),stint("g","t","a",2,1)]).sampleSize).toBe(0);
});
test("points and dispersion use actual games, including a scoreless appearance", () => {
  const plays = [2,3,0].map((points,i) => ({ points, gameId: i === 2 ? "g2" : "g1", eventType: "shot" }));
  expect(estimateOutcome({playerId:"a",metric:"points",threshold:1}, [], plays))
    .toMatchObject({mean:2.5,median:2.5,stdDev:2.5,probabilityOverThreshold:0.9179});
});
test("three-point attempts are grouped per appearance and zero attempts contribute to the distribution", () => {
  const shots = ["3PT","3PT","2PT"].map((shotType,i)=>({shotType, made:i===0,gameId:i===2?"b":"a",x:0,y:0}));
  expect(estimateOutcome({playerId:"a",metric:"3pm",threshold:1}, shots, []))
    .toMatchObject({mean:0.5,probabilityOverThreshold:0.375});
});
test("exact survival boundaries stay within the support", () => {
  expect(binomialCdfComplement(8,7,.3)).toBe(0);
  expect(poissonCdfComplement(100,10)).toBeGreaterThanOrEqual(0);
});
test("a free throw in a sequence of three is one point, never a field goal", () => {
  expect(pointsForShot("Free Throw 1 of 3", true)).toBe(1);
  expect(pointsForShot("23-foot jump shot",true)).toBe(2);
  expect(pointsForShot("3 ft jump shot",true)).toBe(2);
  expect(pointsForShot("3' layup",true)).toBe(2);
  expect(pointsForShot("FT 1 of 3",true)).toBe(1);
  const shots=[{x:0,y:150,made:true,shotType:"Free Throw 1 of 3"},{x:228,y:30,made:true,shotType:"3PT"}];
  expect(aggregateMatchup("a","b",shots)).toMatchObject({totalContestedShots:1,pointsScored:3,zoneBreakdown:[{zone:"Right Corner 3"}]});
  expect(getShotAggregation(shots,{mode:"zone",minAttempts:1})).toMatchObject({zones:[{attempts:1,expectedPoints:3}]});
  expect(estimateOutcome({playerId:"a",metric:"fg%"},[shots[0],{...shots[1],made:false}],[]).mean).toBe(0);
});
test("23.75 ft arc in tenths of feet does not turn a 23.72 ft shot into a three", () => {
  expect(classifyZone(0,237.2)).toBe("Center Mid-Range");
  expect(classifyZone(0,237.6)).toBe("Center 3");
});

const game = {id:"g",externalId:"g",date:new Date("2025-01-05"),homeTeamId:"h",awayTeamId:"a",
  homeTeam:{abbreviation:"BOS"},awayTeam:{abbreviation:"DAL"},homeScore:105,awayScore:100};
const log = {game,points:12,rebounds:2,assists:3,fgMade:4,fgAttempted:10,threesMade:2,threesAttempted:5,
  ftMade:2,ftAttempted:3,minutes:31};
function mockData(logs: unknown[]) {
  jest.spyOn(prisma.player,"findUnique").mockResolvedValue({id:"p",teamId:"h"} as never);
  jest.spyOn(prisma.playerGameLog,"count").mockResolvedValue(logs.length);
  const query = jest.spyOn(prisma.playerGameLog,"findMany").mockResolvedValue(logs as never);
  const shots = jest.spyOn(prisma.shot,"findMany").mockResolvedValue([]);
  const plays = jest.spyOn(prisma.play,"findMany").mockResolvedValue([]);
  return {query,shots,plays};
}
test("two-point medians use row differences, and three-point splits use matched rows", async()=>{
  mockData([log,{...log,fgMade:6,fgAttempted:8,threesMade:6,threesAttempted:8},
    {...log,fgMade:0,fgAttempted:1,threesMade:0,threesAttempted:null}]);
  const response=await app.inject({method:"GET",url:"/api/players/p/recent-games"});
  expect(response.statusCode).toBe(200);
  expect(response.json().data.summary).toMatchObject({twosAttPerGame:2.5,twosMadePerGame:1,threesMadePerGame:4,threePct:8/13});
});
test("unidentified former team is not assigned an away loss",async()=>{
  mockData([{...log,game:{...game,homeTeamId:"old"}}]);
  const data=(await app.inject({method:"GET",url:"/api/players/p/recent-games"})).json().data;
  expect(data.games[0]).toMatchObject({isHome:null,result:null,teamScore:null,opponentScore:null});
});
test("the estimator only fetches a bounded set of prior game logs, including a recorded zero",async()=>{
  const {query,shots,plays}=mockData([log,{...log,points:0}]);
  const res=await app.inject({method:"POST",url:"/api/analytics/estimate",payload:{playerId:"p",metric:"points",date:"2025-02-01"}});
  expect(res.json().data).toMatchObject({mean:6,sampleSize:2,median:6});
  expect(query).toHaveBeenCalledWith(expect.objectContaining({take:82,where:expect.objectContaining({
    minutes:{gt:0},game:expect.objectContaining({date:{lt:new Date("2025-02-01")}})})}));
  expect(shots).not.toHaveBeenCalled();
  expect(plays).not.toHaveBeenCalled();
});
test.each([{metric:"unknown"},{metric:"points",threshold:-1},{metric:"points",date:"2026-02-30"},
  {metric:"points",threshold:"5"}])("bad request rejected before the database %j",async input=>{
  const lookup=jest.spyOn(prisma.player,"findUnique").mockResolvedValue(null);
  const res=await app.inject({method:"POST",url:"/api/analytics/estimate",payload:{playerId:"p",...input}});
  expect(res.statusCode).toBe(400);
  expect(lookup).not.toHaveBeenCalled();
});
test("no known attempts does not produce a fictional 0% field goal estimate",async()=>{
  mockData([{...log,fgAttempted:0,fgMade:0}]);
  expect((await app.inject({method:"POST",url:"/api/analytics/estimate",payload:{playerId:"p",metric:"fg%"}})).statusCode).toBe(422);
});
test.each([[0,0],[106,106],[103,98]])("final state for %i to %i",async(homeScore,awayScore)=>{
  jest.spyOn(prisma.game,"findUnique").mockResolvedValue({...game,homeScore,awayScore} as never);
  jest.spyOn(prisma.matchupAnalysis,"findUnique").mockResolvedValue({generatedAt:new Date("2025-01-03")} as never);
  const result=await app.inject({method:"GET",url:"/api/games/g/matchup"});
  expect(result.json().data.game.isFinal).toBe(homeScore!==awayScore);
});
test("the profile scopes stats to the latest logged season and respects a genuine zero-point season", async()=>{
  jest.spyOn(prisma.player,"findUnique").mockResolvedValue({id:"p",gameLogs:[{game:{season:"2026-27"}}]} as never);
  const aggregate = jest.spyOn(prisma.playerGameLog,"aggregate").mockResolvedValue({
    _count:2,_sum:{points:0,rebounds:4,assists:2,threesMade:0},
  } as never);
  jest.spyOn(prisma.playerStats,"findFirst").mockResolvedValue({gamesPlayed:40,pointsPerGame:12} as never);
  jest.spyOn(prisma.shot,"count").mockResolvedValue(3);
  jest.spyOn(prisma.shot,"groupBy").mockResolvedValue([
    {made:true,shotType:"Free Throw 1 of 3",_count:{_all:3}},
    {made:false,shotType:"3PT Field Goal",_count:{_all:2}},
  ] as never);
  const result=await app.inject({method:"GET",url:"/api/players/p"});
  expect(result.json().data.seasonTotals).toMatchObject({gamesLogged:2,totalPoints:0,totalRebounds:4,
    totalShots:2,shotsMade:0,fgPct:0,pointsSource:"game_logs"});
  expect(aggregate.mock.calls[0][0]?.where?.game).toMatchObject({season:"2026-27"});
  expect(result.json().data).not.toHaveProperty("gameLogs");
});
test("no logged appearances still uses the fallback season for shot groups and accepts zero scoring", async()=>{
  jest.spyOn(prisma.player,"findUnique").mockResolvedValue({id:"p",gameLogs:[]} as never);
  jest.spyOn(prisma.playerStats,"findFirst").mockResolvedValue({season:"2026-27",gamesPlayed:2,pointsPerGame:0,
    reboundsPerGame:4,assistsPerGame:0,threesMadePerGame:0} as never);
  const grouped = jest.spyOn(prisma.shot,"groupBy").mockResolvedValue([] as never);
  const res=await app.inject({method:"GET",url:"/api/players/p"});
  expect(res.json().data.seasonTotals).toMatchObject({season:"2026-27",totalPoints:0,totalRebounds:8,pointsSource:"season_avg"});
  expect(grouped.mock.calls[0][0].where?.game).toMatchObject({season:"2026-27"});
});
test.each(["from=2026-02-30","from=2026-04-02&to=2026-03-02"])("rejects invalid lineup filters %s", async query=>{
  for (const path of ["players/p/onoff?","analytics/wowy?playerA=p&playerB=q&"]) {
    expect((await app.inject({method:"GET",url:"/api/"+path+query})).statusCode).toBe(400);
  }
});

test("archived charts exclude the forecast game before paging or counting", async () => {
  const { query } = mockData([log]);
  const cutoff = new Date("2025-02-01T23:00:00.000Z");
  const path = "/api/players/p/recent-games?limit=5&before=";
  const response = await app.inject({ url: path + cutoff.toISOString() });
  expect(response.statusCode).toBe(200);
  expect(query.mock.calls[0][0]).toMatchObject({ where: { game: { date: { lt: cutoff } } }, take: 5 });
  expect(prisma.playerGameLog.count).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ game: expect.objectContaining({ date: { lt: cutoff } }) }),
  }));
  expect((await app.inject({ url: path + "invalid" })).statusCode).toBe(400);
  expect(query).toHaveBeenCalledTimes(1);
});
