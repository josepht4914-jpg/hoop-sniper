import type { PrismaClient } from "@prisma/client";
import { recomputeTeammateOutEffects } from "../../src/services/analytics/teammateOutEffects";
import { recomputeOpponentPresenceEffects, loadOpponentPresenceEffects } from "../../src/services/analytics/opponentPresenceEffects";
import { loadNeutralizedPointsByGame } from "../../src/services/analytics/defenderResidualBaseline";
import { recomputeDefenderEffects, loadDefenderEffectsForShooter, createDefenderFallbackCache } from "../../src/services/analytics/defenderEffects";

const tip = new Date("2026-03-01T00:00:00Z");
const day = 86_400_000;
function game(i: number) {
  return { id: "g" + i, date: new Date(+tip - day * i), homeScore: 100, awayScore: 99,
    homeTeamId: "H", awayTeamId: "A" };
}
function log(i: number, playerId: string, teamId: string, points = 10) {
  return { playerId, player: { teamId }, gameId: "g" + i, game: game(i),
    minutes: 30, points, rebounds: 3, assists: 2, threesMade: 1 };
}
function training(logs: ReturnType<typeof log>[]) {
  const effects = { deleteMany: jest.fn(), createMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) };
  const db = {
    $transaction: jest.fn(), team: { findMany: jest.fn().mockResolvedValue([{id:"H"}]) },
    playerGameLog: { findMany: jest.fn().mockResolvedValue(logs) },
    game: { findMany: jest.fn().mockResolvedValue(logs.map(l => l.game)) },
    teammateOutEffect: effects, opponentPresenceEffect: effects,
  };
  return { prisma: db as unknown as PrismaClient, effects, logsQuery: db.playerGameLog.findMany };
}
const windowWhere = { date: { lt: tip }, homeScore: { gt: 0 }, awayScore: { gt: 0 } };
const invalid = [log(0, "p", "H", 100), log(-1, "p", "H", 100),
  {...log(27,"p","H",100), game:{...game(27), homeScore:99}},
  {...log(28,"p","H",100), game:{...game(28), awayScore:0}},
  {...log(29,"p","H",100), game:{...game(29), awayTeamId:"B", homeTeamId:"C"}}];

it("teammate ridge counts only eligible games for this team and keeps a weighted intercept", async () => {
  const rows = Array.from({length:25}, (_,j) => j+1).flatMap(i =>
    i <= 5 ? [log(i,"p","H",22)] : [log(i,"p","H",12),log(i,"teammate","H")]);
  const {prisma, effects, logsQuery} = training([...rows, ...invalid]);
  expect((await recomputeTeammateOutEffects(prisma, tip)).errors).toEqual([]);
  const effect = effects.createMany.mock.calls[0][0].data[0];
  expect(effect).toMatchObject({ beneficiaryId:"p", outTeammateId:"teammate", samples:5, stat:"points" });
  // Closed form weighted ridge with one binary covariate and a free intercept.
  const weights = Array.from({length:25}, (_,i) => 2 ** (-(i+1)/120));
  const w1 = weights.slice(0,5).reduce((s,x) => s+x,0);
  const w0 = weights.slice(5).reduce((s,x) => s+x,0);
  const coef = 10 / (1 + 2 / w0 + 2 / w1);
  expect(effect.baseline).toBeCloseTo(12 + 2 * coef / w0);
  expect(effect.shrunkDelta).toBeCloseTo(coef * 5 / 20);
  expect(logsQuery.mock.calls[0][0].where.game).toMatchObject(windowWhere);
});

it("a newly arrived teammate's first five earlier games are not absences", async () => {
  const rows = Array.from({length:25}, (_,j) => j+1).flatMap(i =>
    i > 20 ? [log(i,"p","H",22)] : [log(i,"p","H",12),log(i,"new","H")]);
  const {prisma, effects} = training(rows);
  expect((await recomputeTeammateOutEffects(prisma, tip)).errors).toEqual([]);
  expect(effects.createMany).not.toHaveBeenCalled();
});

it.each([12, 28])("ignores pre-arrival scoring of %i PPG when evaluating a new teammate", async oldPoints => {
  // P always scores 20 with the new player on the roster, including five DNPs.
  const rows = Array.from({length:30}, (_,j) => j+1).flatMap(i => {
    if (i > 10) return [log(i, "p", "H", oldPoints)];
    const teammate = log(i, "new", "H");
    const dnp = { ...teammate, minutes: 0, points: 0, rebounds: 0, assists: 0, threesMade: 0 };
    return [log(i, "p", "H", 20), i % 2 ? dnp : teammate];
  });
  const {prisma, effects} = training(rows);
  expect((await recomputeTeammateOutEffects(prisma, tip)).errors).toEqual([]);
  expect(effects.createMany).not.toHaveBeenCalled();
});

it("requires shared appearances and estimates a supported pair from its own in and out games", async () => {
  // P sits games 11–15, the only appearances for 'other'. The following
  // ten games alternate between playing with 'new' and missing 'new'.
  const rows = Array.from({length:35}, (_,j) => j+1).flatMap(i => {
    if (i > 15) return [log(i, "p", "H", 8)];
    if (i > 10) return [log(i, "other", "H")];
    return i % 2 ? [log(i, "p", "H", 30)] : [log(i, "p", "H", 20), log(i, "new", "H")];
  });
  // This player's entire roster window predates P. Its all-unknown
  // column must leave the supported pair's fit finite.
  rows.push(...Array.from({length:5}, (_, i) => log(100 + i, "earlier", "H")));
  const {prisma, effects} = training(rows);
  expect((await recomputeTeammateOutEffects(prisma, tip)).errors).toEqual([]);
  const data = effects.createMany.mock.calls[0][0].data;
  expect(data).toHaveLength(1);
  expect(data[0]).toMatchObject({beneficiaryId:"p", outTeammateId:"new", stat:"points", samples:5});
  const weight = (days: number[]) => days.reduce((s, i) => s + 2 ** (-i/120), 0);
  const coef = 10 / (1 + 2 / weight([1,3,5,7,9]) + 2 / weight([2,4,6,8,10]));
  expect(data[0].shrunkDelta).toBeCloseTo(coef * 5 / 20, 8);
});

it.each([5,6])("opponent ridge honors the six-game floor for %i real appearances and drops unrelated team rows", async count => {
  const rows = Array.from({length:25}, (_,j) => j+1).flatMap(i =>
    [log(i,"p","H",i<=count ? 12 : 22), log(i,i<=count ? "opponent" : "other"+i,"A"),
      log(i,"traded","B")]);
  const {prisma, effects, logsQuery} = training([...rows, ...invalid]);
  const result = await recomputeOpponentPresenceEffects(prisma, tip);
  expect(result.gamesScanned).toBe(25);
  expect(logsQuery.mock.calls[0][0].where.game).toMatchObject(windowWhere);
  if (count === 5) {
    expect(effects.createMany).not.toHaveBeenCalled();
  } else {
    const effect = effects.createMany.mock.calls[0][0].data[0];
    expect(effect).toMatchObject({ beneficiaryId:"p", opponentId:"opponent", samples:6, stat:"points" });
    expect(effect.shrunkDelta).toBeLessThan(0);
    expect(effect.shrunkDelta).toBeCloseTo((effect.withMean - effect.baseline) * 6 / 31);
  }
  await loadOpponentPresenceEffects(prisma, "p", tip);
  expect(effects.findMany.mock.calls[0][0].where).toMatchObject({samples:{gte:6},computedAt:{lte:tip,gte:new Date(+tip - 7*day)}});
});

function pair(i:number, defenderId: string, partialPossessions = 14) {
  return { defenderId, shooterId:"p", gameId:"g"+i, game:game(i), partialPossessions,
    matchupMinutes:5, points:5, fga:4, fgm:2, threesAttempted:1, threesMade:1, assists:1 };
}
function defenders(rows: ReturnType<typeof pair>[]) {
  const db = {
    $transaction: jest.fn(), playerDefenderMatchup: {findMany:jest.fn().mockResolvedValue(rows)},
    defenderShooterEffect:{findMany:jest.fn().mockResolvedValue([]),deleteMany:jest.fn(),createMany:jest.fn()},
    playerStats:{findMany:jest.fn().mockResolvedValue([])},
  };
  return {prisma:db as unknown as PrismaClient, db};
}

it("never trains a defender from an undecided, current or future game", async () => {
  const {prisma,db} = defenders([pair(1,"valid"),pair(0,"current"),pair(-1,"future"),
    {...pair(2,"tie"),game:{...game(2),awayScore:100}},
    {...pair(3,"zero"),game:{...game(3),awayScore:0}}]);
  const result = await recomputeDefenderEffects(prisma,tip);
  expect(result.pairsConsidered).toBe(1);
  expect(db.playerDefenderMatchup.findMany.mock.calls[0][0].where.game).toMatchObject(windowWhere);
  expect(db.playerDefenderMatchup.findMany.mock.calls[0][0].where.NOT).toEqual({
    matchupMinutes: {gt:0, lt:1}, partialPossessions: {lt:5},
  });
  const output = db.defenderShooterEffect.createMany.mock.calls[0][0].data[0];
  expect(output).toMatchObject({defenderId:"valid",computedAt:tip});
  expect(output.samples).toBeCloseTo(14 * 2 ** (-1/60));
});

it("uses measured defender possessions only and leaves an uncovered co-defender neutral", async () => {
  const {prisma,db} = defenders([pair(1,"d",12),pair(1,"unknown",10),pair(0,"d",12)]);
  db.defenderShooterEffect.findMany.mockResolvedValue([{defenderId:"d",shrunkPtsDelta:-5,
    defender:{firstName:"A",lastName:"B"}}]);
  const result = await loadNeutralizedPointsByGame(prisma,"p",[
    {gameId:"g1",minutes:36,points:20}, {gameId:"g0",minutes:36,points:20},
  ],tip);
  expect(result.neutralizedByGame.get("g1")).toBeCloseTo(20.6);
  expect(result.neutralizedByGame.has("g0")).toBe(false);
  expect(db.playerDefenderMatchup.findMany.mock.calls[0][0].where.game).toMatchObject(windowWhere);
  expect(db.defenderShooterEffect.findMany.mock.calls[0][0].where.computedAt).toEqual({lte:tip});
});

it("keeps defender pair, fallback and minutes snapshots scoped to the projection time", async () => {
  const {prisma,db} = defenders([]);
  db.defenderShooterEffect.findMany.mockImplementation(async ({where}) => where.shooterId ? [] :
    [{defenderId:"d",defender:{firstName:"A",lastName:"B",position:"G"},samples:150,
      shrunkPtsDelta:-2, shrunkThreesDelta:0, shrunkAstDelta:0}]);
  db.playerStats.findMany.mockResolvedValue([{playerId:"d",minutesPerGame:24},{playerId:"d",minutesPerGame:5}]);
  const cache = createDefenderFallbackCache();
  for (const t of [tip,tip,new Date(+tip-day)]) {
    const picked = await loadDefenderEffectsForShooter(prisma,"p","A",new Set(),36,99,"G",cache,t);
    expect(picked.single?.fallbackMpg).toBe(24);
  }
  expect(db.playerStats.findMany).toHaveBeenCalledTimes(2);
  expect(db.playerStats.findMany.mock.calls[0][0]).toMatchObject({where:{fetchedAt:{lte:tip}},orderBy:{season:"desc"}});
  expect(db.defenderShooterEffect.findMany.mock.calls.map(([q]) => q.where.computedAt.lte))
    .toEqual([tip,tip,tip,new Date(+tip-day),new Date(+tip-day)]);
});

it("retains the entire previous generation when any team history read fails", async () => {
  const { prisma, logsQuery, effects } = training([]);
  logsQuery.mockRejectedValueOnce(Error("history unavailable"));
  const result = await recomputeTeammateOutEffects(prisma, tip);
  expect(result.errors).toHaveLength(1);
  expect(effects.deleteMany).not.toHaveBeenCalled();
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

it("submits deletion and inserts as one serializable replacement", async () => {
  const { prisma, db } = defenders([pair(1,"valid")]);
  db.defenderShooterEffect.deleteMany.mockReturnValue("delete");
  db.defenderShooterEffect.createMany.mockReturnValue("insert");
  await recomputeDefenderEffects(prisma, tip);
  expect(db.$transaction).toHaveBeenCalledWith(["delete","insert"], { isolationLevel: "Serializable" });
});
