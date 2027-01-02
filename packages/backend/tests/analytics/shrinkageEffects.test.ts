import { applyMultiDefenderEffectsToProjections, applyScenarioBaselineToProjections, type StatProjection } from "../../src/services/analytics/matchupAnalyzer";
import type { PrismaClient } from "@prisma/client";
import { loadDefenderEffectsForShooter, recomputeDefenderEffects } from "../../src/services/analytics/defenderEffects";
import { computeHomeCourtResiduals, homeCourtMarginDelta } from "../../src/services/analytics/homeCourtResiduals";
import { blendScenarioWithBaseline } from "../../src/services/analytics/scenarioBaseline";
import { computeH2HMonteCarloAnchor } from "../../src/services/analytics/gameH2HMonteCarlo";

const tip = new Date("2026-03-01T00:00:00Z");
const day = 86_400_000;

it.each([[60, 60, 60], [30, 60, 90], [1, 2, 3, 4]])(
  "separates recency-weighted confidence from per-game exposure (%i days first)",
  async (...ages: number[]) => {
    const rows = ages.flatMap((age, i) => ["d", "other"].map(defenderId => ({
      defenderId, shooterId:"p", gameId:"g"+i, partialPossessions:20, matchupMinutes:8,
      game:{date:new Date(+tip-age*day),homeScore:114,awayScore:102},
      points:defenderId === "d" ? 4 : 8, fga:6, fgm:defenderId === "d" ? 2 : 4,
      threesAttempted:2, threesMade:0, assists:1,
    })));
    const createMany = jest.fn(), findMany = jest.fn();
    const db = {
      $transaction: jest.fn(), playerDefenderMatchup: {findMany:async () => rows},
      defenderShooterEffect: {findMany, createMany, deleteMany:jest.fn()},
    } as unknown as PrismaClient;
    await recomputeDefenderEffects(db,tip);
    const effect = createMany.mock.calls[0][0].data[0];
    const n = ages.reduce((sum,age) => sum + 20 * 2 ** (-age/60), 0);
    expect(effect.samples).toBeCloseTo(n);
    expect(effect.ptsPer100).toBeCloseTo(20);
    expect(effect.baselinePtsPer100).toBeCloseTo(30);
    expect(effect.shrunkPtsDelta).toBeCloseTo(-10*n/(75+n));
    findMany.mockResolvedValue([{...effect,defender:{firstName:"One",lastName:"Defender"}}]);
    const lookup = await loadDefenderEffectsForShooter(db,"p","A",new Set(),32,100);
    expect(lookup.all[0].avgPossessionsPerGame).toBeCloseTo(20);
    expect(lookup.single?.avgPossessionsPerGame).toBeCloseTo(20);
    expect(effect.partialPossessions).toBe(20*ages.length);
  },
);

it("pairs each defender's per-100 effect with its own expected game volume in a blend", async () => {
  const pair = (id:string, gamesObserved:number, pts:number) => ({
    defenderId:id, defender:{firstName:"One",lastName:id}, samples:30,
    partialPossessions:40, gamesObserved, shrunkPtsDelta:pts, shrunkThreesDelta:pts/4, shrunkAstDelta:pts/2,
  });
  const db = { defenderShooterEffect: {findMany: async () => [pair("d",1,4),pair("other",4,-4)]} } as unknown as PrismaClient;
  const {single,all} = await loadDefenderEffectsForShooter(db,"p","A",new Set(),36,100);
  expect(single?.source).toBe("blend");
  expect(single?.samples).toBe(60);
  expect(single?.avgPossessionsPerGame).toBe(50);
  // The two assignments contribute +1.60 and -0.40 points/game, respectively.
  for (const stat of ["ptsDeltaPer100","threesDeltaPer100","astDeltaPer100"] as const) {
    const direct = all.reduce((sum,d) => sum + d[stat]*d.avgPossessionsPerGame/100, 0);
    expect(single![stat]*single!.avgPossessionsPerGame/100).toBeCloseTo(direct);
  }
});

it("anchors team residuals to the league prior with weight 1/2 at fifteen games", async () => {
  const rows = Array.from({length:30}, (_,i) => ({
    preRating:1556,opponentRating:1500,marginOfVictory:i<15?7:3,
    game:{homeTeamId:i<15?"H":"B",awayTeamId:i<15?"A":"C"},
  }));
  const db = {eloHistory:{findMany:async () => rows}} as unknown as PrismaClient;
  const result = await computeHomeCourtResiduals(db,tip);
  expect(result.leagueAvgHomeBoost).toBe(3);
  expect(result.byTeam.get("H")?.shrunkHomeBoost).toBe(4);
  expect(result.byTeam.get("A")?.shrunkRoadDelta).toBe(-4);
  expect(homeCourtMarginDelta(result,"H","A")).toBe(2);
  expect(homeCourtMarginDelta(result,"B","C")).toBe(-2);
});

it.each([0, 0.5, 2, 8, 16])("combines scenario means using the weighted game count %f", n => {
  const result = blendScenarioWithBaseline(12,20,16,n);
  expect(result.weight).toBeCloseTo(n/(n+8));
  expect(result.blended).toBeCloseTo((12*8+20*n)/(8+n));
  expect(result.delta).toBeCloseTo(result.blended-12);
});

function h2h(sameCount:number, missingImpact=0) {
  const games = Array.from({length:3}, (_,i) => ({
    id:"g"+i,externalId:"nbagame_002250000"+i,date:new Date(+tip-(i+1)*day),
    homeTeamId:i<sameCount?"H":"A",awayTeamId:i<sameCount?"A":"H",
    homeScore:110,awayScore:100,
  }));
  const player = {id:"p", impactValue:missingImpact};
  const played = games.slice(sameCount).map(g=>({playerId:"p",gameId:g.id,minutes:30,game:g}));
  return {
    game: {findUnique:async()=>({homeTeamId:"H",awayTeamId:"A",date:tip}), findMany:async()=>games},
    player: {findMany:async({where}:{where:{teamId:string}}) => where.teamId==="H"?[player]:[]},
    playerGameLog: {findMany:async()=>played}, injuryReport:{findMany:async()=>[]},
  } as unknown as PrismaClient;
}

it("does not count an opposite-venue game canceled by the venue correction", async () => {
  const r = await computeH2HMonteCarloAnchor(h2h(2),"target",0,205);
  expect(r?.empiricalHomeMargin).toBeCloseTo(10);
  expect(r?.effectiveSampleSize).toBeCloseTo(2);
  expect(r?.empiricalWeight).toBeCloseTo(0.25);
  expect(r?.marginAdjust).toBeCloseTo(2.5);
  expect(r?.totalAdjust).toBeCloseTo(1.25);
  expect(r?.ci80).toEqual({low:10,high:10});
});

it("keeps a historical H2H replay invariant to later trades and impact revisions", async () => {
  const db = h2h(1,120);
  const playerLookup = jest.spyOn(db.player, "findMany");
  const withRevision = await computeH2HMonteCarloAnchor(db, "target", 0, 205);
  expect(playerLookup).not.toHaveBeenCalled();
  expect(withRevision).toEqual(await computeH2HMonteCarloAnchor(h2h(1, 0), "target", 0, 205));
});

afterEach(() => jest.restoreAllMocks());
it.each([0,25,120])("accounts for the actual venue shares after an injury difference of %i", async impact => {
  jest.spyOn(Date, "now").mockReturnValue(+tip - 1);
  const r = await computeH2HMonteCarloAnchor(h2h(1,impact),"target",0,205);
  const w = Math.exp(-impact/25);
  const homeShare = w/(w+2) + 0.5;
  const margin = 10 * homeShare - 10 * (1-homeShare);
  const evidence = 1/(homeShare ** 2/w + (1-homeShare) ** 2/2);
  expect(r?.empiricalHomeMargin).toBeCloseTo(margin, 9);
  expect(r?.effectiveSampleSize).toBeCloseTo(evidence, 9);
  expect(r?.empiricalWeight).toBeCloseTo(evidence/(evidence+6), 9);
  expect(r?.marginAdjust).toBeCloseTo(margin*evidence/(evidence+6), 9);
  expect(r?.ci80.low).toBeCloseTo(margin, 9);
  expect(r?.ci80.high).toBeCloseTo(margin, 9);
});

it.each([0,3])("preserves single-venue shrinkage with %i matched home games", async same => {
  const r = await computeH2HMonteCarloAnchor(h2h(same),"target",0,205);
  expect(r?.effectiveSampleSize).toBe(3);
  expect(r?.empiricalWeight).toBeCloseTo(1/3);
  expect(r?.empiricalHomeMargin).toBe(same ? 10 : -10);
});

it("caps disjoint defender samples to one game and preserves their shares", async () => {
  const candidates = ["first", "second"].map(id => ({
    defenderId:id, defender:{firstName:"Defender",lastName:id}, samples:40,
    partialPossessions:40, gamesObserved:1, shrunkPtsDelta:4, shrunkThreesDelta:1, shrunkAstDelta:2,
  }));
  const db = { defenderShooterEffect: { findMany: async () => candidates } } as unknown as PrismaClient;
  const { single, all } = await loadDefenderEffectsForShooter(db, "p", "A", new Set(), 32, 100);
  expect(single?.avgPossessionsPerGame).toBeCloseTo(60);
  expect(all).toHaveLength(2);
  for (const d of all) expect(d.avgPossessionsPerGame).toBeCloseTo(30, 10);
  expect(all.reduce((sum, d) => sum + d.avgPossessionsPerGame, 0)).toBeLessThanOrEqual(60);
});

it("a defender-only scoring shift does not swallow teammate effects on other stats", () => {
  const rows = (["points", "rebounds", "assists", "pra"] as const).map((stat, i): StatProjection => {
    const mid = [20, 6, 5, 31][i];
    return { stat, mid, low: mid-2, high: mid+2, baseline: mid, leaning:"neutral", factors: [] };
  });
  const eligible = applyScenarioBaselineToProjections(rows, {
    samples: 4, weightedSamples: 2, matchType: "defender-only", ppg: 25, rebPg: 12,
    astPg: 5, threesPg: 2, minutesPg: 32, useAsPrimary: true, matchedGameDates: [],
  }, "A", new Map(), new Set());
  expect(rows[0].mid).toBe(21);
  expect(eligible.map(sp => sp.stat)).toEqual(["rebounds", "assists"]);
  expect(eligible[0]).toBe(rows[1]);
  expect(rows[1].mid).toBe(6);
});

it("replaces only the matching zone fallback when a direct defender effect actually fires", () => {
  const stat = (stat: "points" | "threes", label: string): StatProjection => ({
    stat, baseline: 20, low: 15, mid: 19, high: 23, leaning: "under", factors: [{ label, delta:-1, detail:"" }],
  });
  const points = stat("points", "Tough matchup");
  const threes = stat("threes", "Leaky 3PT defense");
  const defender = { defenderId:"d", defenderName:"A Defender", samples:100,
    ptsDeltaPer100:-4, threesDeltaPer100:0, astDeltaPer100:0, source:"pair" as const,
    avgPossessionsPerGame:30, expectedPossessions:60 };
  applyMultiDefenderEffectsToProjections([points, threes], [defender], null);
  expect(points.mid).toBe(18.2);
  expect(points.factors.map(f => f.label)).toEqual(["Tough defender: Defender"]);
  expect(threes.factors[0].label).toBe("Leaky 3PT defense");
  applyMultiDefenderEffectsToProjections([threes], [{ ...defender, threesDeltaPer100: -2 }], null);
  expect(threes.mid).toBe(19.1);
  expect(threes.factors.map(f => f.label)).toEqual(["Tough defender: Defender"]);
});
