import type { PrismaClient } from "@prisma/client";
import { exposureToOpponentPlayer, exposureToTeammateOut, loadRecentBaselineContext } from "../../src/services/analytics/recentExposure";
import { loadScenarioBaseline } from "../../src/services/analytics/scenarioBaseline";
import { recomputeRefereeFoulStats, loadRefereeCrewEffect } from "../../src/services/analytics/refereeEffects";
import { ridgeFit } from "../../src/services/analytics/ridgeRegression";

const asOf = new Date("2026-01-24T18:00Z");
const day = 86_400_000;
const sample = (i: number) => ({
  gameId: "g" + i, playerId: "p", minutes: 25, points: 20, rebounds: 5, assists: 4, threesMade: 2,
  game: { id: "g" + i, date: new Date(+asOf - i * day), homeTeamId: "H", awayTeamId: "A", homeScore: 110, awayScore: 100 },
  player: {teamId: "H"},
});
const asDb = (obj: unknown) => obj as PrismaClient;
test("exposure excludes inactive players, unrelated venues and opponents who played fewer than 15 minutes", async()=>{
  const prior = sample(2);
  const findMany=jest.fn().mockResolvedValueOnce([sample(1),{...prior, game:{...prior.game,homeTeamId:"X"}}])
    .mockResolvedValueOnce([["own","H",0],["starter","A",15],["short","A",14],["other","Y",35]].map(
      ([playerId,teamId,minutes])=>({gameId:"g1",playerId,minutes,player:{teamId}})));
  const ctx=await loadRecentBaselineContext(asDb({playerGameLog:{findMany},player:{findUnique:async()=>({teamId:"H"})},
    playerDefenderMatchup:{findMany:async()=>[]},teamScheduleContext:{findMany:async()=>[]}}),"p",7,asOf);
  expect(ctx.games.map(g=>g.gameId)).toEqual(["g1"]);
  expect(exposureToTeammateOut(ctx,"own")).toBe(1);
  expect(exposureToOpponentPlayer(ctx,"starter")).toBe(1);
  expect(exposureToOpponentPlayer(ctx,"short")).toBe(0);
  expect(exposureToOpponentPlayer(ctx,"other")).toBe(0);
  expect(findMany.mock.calls[0][0].where).toMatchObject({minutes:{gt:0},game:{date:{lt:asOf},awayScore:{gt:0}}});
});
test.each([["future", -1, "H", 0],["later signing", 0.5, "H", 0],["other team", 5, "X", 0],["prior teammate", 5, "H", 3]] as const)(
  "scenario eligibility for %s evidence",async(_,days,teamId,expected)=>{
    const evidence=sample(days);
    const findMany=jest.fn().mockResolvedValueOnce([sample(1),sample(2),sample(3)])
      .mockResolvedValue([{...evidence,playerId:"out",game:{...evidence.game,homeTeamId:teamId}}]);
    const result=await loadScenarioBaseline(asDb({playerGameLog:{findMany}}),"p",null,["out"],365,asOf);
    expect(result?.samples??0).toBe(expected);
    expect(findMany.mock.calls[0][0].where.minutes).toEqual({gt:0});
    expect(findMany.mock.calls[1][0].where.game.date.lt).toEqual(asOf);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
test("a zero-minute teammate does not count as present in a matched game", async()=>{
  const findMany=jest.fn().mockResolvedValueOnce([sample(1),sample(2),sample(3)])
    .mockResolvedValue([{...sample(4),playerId:"out"},{...sample(1),playerId:"out",minutes:0}]);
  const result=await loadScenarioBaseline(asDb({playerGameLog:{findMany}}),"p",null,["out"],365,asOf);
  expect(result?.samples).toBe(3);
});
test("referee free throws exclude finals with missing box scores and keep genuine zero attempts",async()=>{
  const rows=Array.from({length:12},(_,i)=>({id:"g"+i,homeScore:101,awayScore:105,
    gameOfficials:[{officialId:"ref"}],playerGameLogs:i===11?[]:[{ftAttempted:i===10?0:40}]}));
  const createMany=jest.fn();
  const stats=await recomputeRefereeFoulStats(asDb({game:{findMany:async()=>rows},
    refereeFoulStats:{deleteMany:jest.fn(),createMany},$transaction:(jobs: unknown[])=>Promise.all(jobs)}));
  expect(stats.leagueAvgFta).toBeCloseTo(200/11);
  expect(createMany.mock.calls[0][0].data[0].gamesOfficiated).toBe(11);
});
test("ridge fit rejects ragged, non-finite or invalid penalty inputs without poisoning coefficients",()=>{
  expect(ridgeFit([[0],[1,2]],[1,2],10)).toBeNull();
  expect(ridgeFit([[1],[NaN]],[1,2],10)).toBeNull();
  expect(ridgeFit([[1],[2]],[1,Infinity],10)).toBeNull();
  expect(ridgeFit([[1],[2]],[1,2],-1)).toBeNull();
  const good=ridgeFit([[0],[1],[2]],[1,3,5],0)!;
  expect(good.coefs[0]).toBeCloseTo(2);
  expect(good.intercept).toBeCloseTo(1);
});

test("crew adjustments ignore newer or equal-time stats on a historical replay", async()=>{
  const db=asDb({gameOfficial:{findMany:async()=>[-1,0,1].map(i=>({official:{
    name:"ref"+i,refereeStats:{computedAt:new Date(+asOf+i),ftaVsLeague:2+i,totalPointsVsLeague:5+i},
  }}))}});
  expect(await loadRefereeCrewEffect(db,"g1",asOf)).toMatchObject({refsWithStats:1,teamFtaDelta:1,gameTotalDelta:4});
});
