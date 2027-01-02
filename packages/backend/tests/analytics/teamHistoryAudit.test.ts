import { PrismaClient } from "@prisma/client";
import { analyzeMatchup, loadFoulTroubleHistory } from "../../src/services/analytics/matchupAnalyzer";
import { buildTeamFormSummary } from "../../src/services/analytics/formEngine";
import { computeH2HMonteCarloAnchor } from "../../src/services/analytics/gameH2HMonteCarlo";
import { getHomeCourtResiduals, invalidateHomeCourtCache } from "../../src/services/analytics/homeCourtResiduals";
import { eloFairProbability, isEloFinal } from "../../src/services/analytics/eloEngine";
import { updateGame } from "../../src/services/analytics/elo";

const tip = new Date("2026-04-21T01:00:00Z");
const day = 86400000;
const game = (n:number, homeScore=110, awayScore=100) => ({
  id:"g"+n,externalId:"nbagame_002250010"+n,date:new Date(+tip-n*day),
  homeTeamId:"H",awayTeamId:"A", homeScore, awayScore, season:"2025-26",
});

afterEach(() => { invalidateHomeCourtCache(); jest.restoreAllMocks(); });

it.each([-day, day])("bounds shot and foul histories by the earlier of tip and observation (%i ms)", async offset => {
  jest.spyOn(Date, "now").mockReturnValue(+tip + offset);
  const groupBy = jest.fn().mockResolvedValue([]);
  const count = jest.fn().mockResolvedValue(0);
  const findMany = jest.fn().mockResolvedValue([]);
  const db = {
    game: { findUnique: async () => ({ ...game(0), homeTeam: { name: "Home" }, awayTeam: { name: "Away" } }), count },
    shot: { groupBy }, playerGameLog: { findMany },
    injuryReport: { findMany: jest.fn().mockRejectedValue(Error("stop after shot queries")) },
  } as unknown as PrismaClient;
  await expect(analyzeMatchup(db, "g0")).rejects.toThrow("stop after shot queries");
  await loadFoulTroubleHistory(db, "p", tip);
  expect(groupBy).toHaveBeenCalledTimes(4);
  expect(count).toHaveBeenCalledTimes(2);
  expect(findMany).toHaveBeenCalledTimes(1);
  const decided = {
    homeScore: { gt: 0 }, awayScore: { gt: 0 }, NOT: expect.anything(),
    date: { lt: new Date(Math.min(+tip, Date.now())) },
  };
  for (const [{ where }] of [...groupBy.mock.calls, ...findMany.mock.calls]) {
    expect(where.game).toMatchObject(decided);
  }
  for (const [{ where }] of count.mock.calls) expect(where).toMatchObject(decided);
});

it("uses the opponent's pregame rating at each game, ignores equal-time results, and respects a clearance", async () => {
  const player = {firstName:"A",lastName:"Test"};
  const reports = [
    {player,playerId:"p",status:"active",reportedAt:new Date(+tip-100),note:null},
    {player,playerId:"p",status:"out",reportedAt:new Date(+tip-200),note:null},
  ];
  const findMany = jest.fn(async ({where}) => {
    const cutoff = where.AND.find((q:any) => q.date);
    expect(cutoff.NOT.homeScore.equals).toBeDefined();
    const dates = cutoff.date;
    return [game(0),game(1),game(2),game(3,105,105)].filter(g=>dates?.lt?g.date<dates.lt:true);
  });
  const db = {
    game: { findMany }, team:{findUnique:async()=>({id:"H",name:"Home"})},
    eloRating:{findMany:async()=>[{teamId:"A",rating:1800}]},
    eloHistory:{findMany:async()=>[{gameId:"g1",opponentRating:1350},{gameId:"g2",opponentRating:1550}]},
    injuryReport:{findMany:async({where}:any)=>reports.filter(x=>!where.status||where.status.in.includes(x.status))},
    player:{findMany:async()=>[{...player,injuryReports:reports.slice(0,1)}]},
  } as unknown as PrismaClient;
  const result = await buildTeamFormSummary(db,"H",{asOf:tip,useClaude:false});
  expect(result.stats.games.map(g=>[g.gameId,g.opponentRating])).toEqual([["g1",1350],["g2",1550]]);
  expect(result.stats).toMatchObject({wins:2,losses:0,avgOpponentRating:1450,bottomTierOpponentShare:0.5});
  expect(result.injuryNotes).toEqual([]);
});

it("historical Elo quotes ignore results from the target game and later games", async () => {
  const findFirst = jest.fn(async ({where}) => ({postRating:where.teamId==="H"?1500:1600,gameDate:new Date(+tip-2*day)}));
  const db = {
    eloRating:{findUnique:async()=>({rating:1900,lastGameDate:tip})},
    eloHistory:{findFirst}, player:{findMany:async()=>[]}, team:{findUnique:async()=>({abbreviation:"BOS"})},
  } as unknown as PrismaClient;
  expect(await eloFairProbability(db,"H","A","H",undefined,tip)).toBeCloseTo(0.5);
  expect(findFirst.mock.calls[0][0].where.gameDate).toEqual({lt:tip});
});

it("excludes legacy NBA exhibition IDs and malformed finals", () => {
  expect(isEloFinal({...game(1),externalId:"nba_0012500001"})).toBe(false);
  expect(isEloFinal({...game(1),externalId:"0032500001"})).toBe(false);
  expect(isEloFinal(game(1,100.5))).toBe(false);
});

it("a huge underdog win cannot lower the winner's rating or generate infinity", () => {
  for (const away of [2350,2400]) {
    const result=updateGame({...game(1),gameId:"upset"},1000,away);
    expect(Number.isFinite(result.home.delta)).toBe(true);
    expect(result.home.delta).toBeGreaterThan(0);
    expect(result.home.delta).toBeCloseTo(-result.away.delta);
  }
});

function h2h(rows: ReturnType<typeof game>[]) {
  const findMany = jest.fn(async ({where}) => rows.filter(g=>!where.season||where.season===g.season));
  const rosterLogQuery = jest.fn().mockResolvedValue([]);
  const db = {
    game: {findUnique:async()=>game(0),findMany},player:{findMany:async()=>[]},
    playerGameLog:{findMany:rosterLogQuery},injuryReport:{findMany:async()=>[]},
  } as unknown as PrismaClient;
  return {db, findMany, rosterLogQuery};
}

it("requires three comparable results this season, excluding exhibitions and tied scores", async () => {
  const {db, rosterLogQuery} = h2h([game(1),game(2),game(3,100),{...game(4),season:"2024-25"},
    {...game(5),externalId:"nbagame_0012500005"}]);
  expect(await computeH2HMonteCarloAnchor(db,"g0",0,210)).toBeNull();
  expect(rosterLogQuery).not.toHaveBeenCalled();
});

it("a 2-to-1 home sample cannot overshoot every observed margin or total under a venue shift", async () => {
  jest.spyOn(Date, "now").mockReturnValue(+tip - 1);
  const {db, rosterLogQuery} = h2h([game(1),game(2),{...game(3,100,90),homeTeamId:"A",awayTeamId:"H"}]);
  const result = await computeH2HMonteCarloAnchor(db,"g0",0,210);
  expect(result).toMatchObject({venueMode:"venue-shift",samples:3,empiricalHomeMargin:10,empiricalTotal:210});
  expect(rosterLogQuery.mock.calls[1][0].where).toMatchObject({
    minutes: { gt: 0 }, game: { date: { lt: new Date(+tip - 1) }, homeScore: { gt: 0 }, awayScore: { gt: 0 }, NOT: expect.anything() },
  });
});

it("shares one home-court scan for simultaneous upcoming projections, including a retry after a failure", async () => {
  const findMany = jest.fn().mockRejectedValueOnce(Error("unavailable")).mockResolvedValue([]);
  const db = {eloHistory:{findMany}} as unknown as PrismaClient;
  await expect(getHomeCourtResiduals(db)).rejects.toThrow("unavailable");
  await Promise.all([getHomeCourtResiduals(db),getHomeCourtResiduals(db),getHomeCourtResiduals(db)]);
  expect(findMany).toHaveBeenCalledTimes(2);
});

it("invalidating during a scan never repopulates the live cache with old Elo", async () => {
  let finish!: (value: unknown[])=>void;
  const findMany = jest.fn().mockReturnValueOnce(new Promise(resolve=>{ finish=resolve; })).mockResolvedValue([]);
  const db = {eloHistory:{findMany}} as unknown as PrismaClient;
  const first=getHomeCourtResiduals(db);
  invalidateHomeCourtCache();
  await getHomeCourtResiduals(db);
  finish([{game:{homeTeamId:"H",awayTeamId:"A"},marginOfVictory:8,preRating:1500,opponentRating:1500}]);
  await first;
  expect((await getHomeCourtResiduals(db)).totalGames).toBe(0);
});
