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

function refereeFixture(games: unknown[], totals: { gameId: string; _sum: { ftAttempted: number | null } }[]) {
  const findMany = jest.fn().mockResolvedValue(games);
  const groupBy = jest.fn().mockResolvedValue(totals);
  const deleteMany = jest.fn().mockReturnValue("delete");
  const createMany = jest.fn().mockReturnValue("insert");
  const transaction = jest.fn();
  const db = asDb({
    game: { findMany }, playerGameLog: { groupBy },
    refereeFoulStats: { deleteMany, createMany }, $transaction: transaction,
  });
  return { db, findMany, groupBy, deleteMany, createMany, transaction };
}

test("referee free throws exclude finals with missing box scores and keep genuine zero attempts", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: "g" + i, homeScore: 101, awayScore: 105, gameOfficials: [{ officialId: "ref" }],
  }));
  const f = refereeFixture(rows, rows.slice(0, 11).map(({ id }, i) => ({
    gameId: id, _sum: { ftAttempted: i === 10 ? 0 : 40 },
  })));
  const stats = await recomputeRefereeFoulStats(f.db);
  expect(stats.leagueAvgFta).toBeCloseTo(200 / 11);
  expect(f.createMany.mock.calls[0][0].data[0].gamesOfficiated).toBe(11);
});

test("a single grouped read preserves league weighting, half attempts and referee shrinkage", async () => {
  // Ten games have 21 attempts and 201 points. The other 90 have 41 and
  // 221, including 75 games with no known crew. Each game gets one vote.
  const games = Array.from({ length: 100 }, (_, i) => ({
    id: "g" + i, homeScore: i < 10 ? 101 : 121, awayScore: 100,
    gameOfficials: [
      ...(i < 10 ? [{ officialId: "A" }] : i < 25 ? [{ officialId: "B" }] : []),
      ...(i < 9 ? [{ officialId: "short" }] : []),
    ],
  }));
  // Represent 2,000 active player lines by their per-game sums. SQL
  // groups have no guaranteed order, so return them in reverse.
  const totals = games.map(({ id }, i) => {
    const attempts = Array.from({ length: 20 }, (_, p) => (i < 10 ? 1 : 2) + Number(p === 0));
    return { gameId: id, _sum: { ftAttempted: attempts.reduce((a, b) => a + b, 0) } };
  });
  const f = refereeFixture(games, totals.reverse());
  expect(await recomputeRefereeFoulStats(f.db)).toEqual({
    refsProcessed: 2, rowsWritten: 2, leagueAvgFta: 19.5, leagueAvgTotal: 219,
  });
  expect(f.findMany).toHaveBeenCalledTimes(1);
  const { where, select } = f.findMany.mock.calls[0][0];
  expect(select).toEqual({
    id: true, homeScore: true, awayScore: true, gameOfficials: { select: { officialId: true } },
  });
  expect(where).toMatchObject({ homeScore: { gt: 0 }, awayScore: { gt: 0 } });
  expect(where.NOT.homeScore.equals).toBeDefined();
  expect(+where.date.lt - +where.date.gte).toBe(180 * day);
  expect(f.groupBy).toHaveBeenCalledTimes(1);
  expect(f.groupBy).toHaveBeenCalledWith({
    by: ["gameId"], where: { gameId: { in: games.map(g => g.id) }, minutes: { gt: 0 } },
    _sum: { ftAttempted: true },
  });
  expect(f.createMany).toHaveBeenCalledWith({ data: [
    { officialId: "A", gamesOfficiated: 10, avgFtaPerTeam: 10.5, avgTotalPoints: 201,
      avgTotalFouls: 0, ftaVsLeague: -3.6, totalPointsVsLeague: -7.2 },
    { officialId: "B", gamesOfficiated: 15, avgFtaPerTeam: 20.5, avgTotalPoints: 221,
      avgTotalFouls: 0, ftaVsLeague: 0.5, totalPointsVsLeague: 1 },
  ] });
  expect(f.transaction).toHaveBeenCalledWith(["delete", "insert"]);
});

test("no finals skip the log query and absent or insufficient data never clears referee history", async () => {
  const games = Array.from({ length: 10 }, (_, i) => ({
    id: "g" + i, homeScore: 110, awayScore: 90, gameOfficials: [{ officialId: "ref" }],
  }));
  const partial = games.map(({ id }, i) => ({ gameId: id, _sum: { ftAttempted: i < 9 ? 40 : null } }));
  for (const [selected, totals, leagueAvgFta] of [[[], [], 0], [games, [], 0], [games, partial, 20]] as const) {
    const f = refereeFixture([...selected], [...totals]);
    expect(await recomputeRefereeFoulStats(f.db)).toEqual({
      refsProcessed: 0, rowsWritten: 0, leagueAvgFta, leagueAvgTotal: leagueAvgFta ? 200 : 0,
    });
    expect(f.groupBy).toHaveBeenCalledTimes(selected.length ? 1 : 0);
    expect(f.deleteMany).not.toHaveBeenCalled();
    expect(f.createMany).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  }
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

test("reuses the filtered scoring window without separate player and game lookups", async () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const findUnique = jest.fn();
  const db = asDb({ playerGameLog:{findMany}, player:{findUnique},
    playerDefenderMatchup:{findMany:async()=>[]}, teamScheduleContext:{findMany:async()=>[]} });
  const selected = [1,2,0].map(n => ({ gameId: "g"+n, date: sample(n).game.date, shooterTeamId:"H",
    opponentTeamId:"A", isHome:true }));
  const ctx = await loadRecentBaselineContext(db, "p", 7, asOf, selected);
  expect(ctx.games.map(g => g.gameId)).toEqual(["g1","g2"]);
  expect(findUnique).not.toHaveBeenCalled();
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(findMany.mock.calls[0][0].where.gameId.in).toEqual(["g1","g2"]);
  await loadRecentBaselineContext(db, "p", 7, asOf, []);
  expect(findMany).toHaveBeenCalledTimes(1);
});
