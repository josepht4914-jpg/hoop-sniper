import type { PrismaClient } from "@prisma/client";
import {
  applyContextFactorsToProjections, buildTeamContext, calibratedMarginProbability,
  gaussianStatRange, projectAllStats, residualPlayoffTotalDeflator,
} from "../../src/services/analytics/matchupAnalyzer";
import { getSourceAccuracy } from "../../src/services/consensus/expertSourceAccuracy";
import type { RecentBaselineContext } from "../../src/services/analytics/recentExposure";

const tip = new Date("2026-01-21T00:00:00Z");
async function contributor(points: number[], threes = 2, minutes = 30, base = true, rebounds?: number[]) {
  const db = {
    team: { findUnique: async () => ({ name: "Home" }) },
    eloHistory: { findFirst: async () => null }, eloRating: { findUnique: async () => null },
    game: { findMany: async () => [] },
    player: { findMany: async () => [{ id: "p", firstName: "Test", lastName: "Player", position: "SF" }] },
    teamAdvancedStats: { findMany: async () => [] },
    playerStats: { findMany: async () => !base ? [] : [{
      playerId: "p", scope: "season", gamesPlayed: 30, minutesPerGame: 30, pointsPerGame: 20,
      reboundsPerGame: 10, assistsPerGame: 10, threesMadePerGame: 2,
    }] },
    playerGameLog: { findMany: async () => points.map((value, i) => ({
      playerId: "p", gameId: "g"+i, minutes, points: value, rebounds: rebounds?.[i] ?? 10, assists: 10, threesMade: threes,
      game: { homeTeamId: "H", awayTeamId: "A", date: new Date(+tip-(i+1)*86_400_000) },
    })) },
    shot: {
      findMany: async () => [
        { playerId: "p", made: true, shotType: "2PT Field Goal", shotZone: "Restricted Area", gameId: "g0" },
      ],
      groupBy: async () => [],
    },
    playerDefenderMatchup: { findMany: async () => [] }, defenderShooterEffect: { findMany: async () => [] },
  } as unknown as PrismaClient;
  return (await buildTeamContext(db, "H", tip)).topContributors[0];
}

describe("season and recent evidence", () => {
  it.each([[16,16.6],[20,20],[24,23.4],[28,26.8]])("uses a single season anchor on seven %i-point games", async (v, expected) => {
    const p = await contributor(Array(7).fill(v));
    expect(p.baselinePpg).toBeCloseTo(expected);
    expect([p.ppgLast3, p.ppgLast5, p.ppgLast7, p.ppgLast10]).toEqual([v,v,v,v]);
  });
  it("keeps a tiny sample from replacing the season and respects drift caps", async () => {
    expect((await contributor([55,55])).baselinePpg).toBe(20);
    expect((await contributor([55,55,55])).baselinePpg).toBe(24.4);
    expect((await contributor(Array(7).fill(55))).baselinePpg).toBe(28);
    expect((await contributor(Array(7).fill(5),0,2)).baselinePpg).toBe(20);
  });
  it("distinguishes a measured drought from an absent sample", async () => {
    const p = await contributor(Array(7).fill(0),0);
    expect(p.threesMadePerGame).toBeCloseTo(0.8);
    expect(p.baselinePpg).toBe(12);
    expect(projectAllStats(p,{},undefined,null)[0].last7).toBe(0);
    const missing = await contributor(Array(7).fill(0),0,0);
    expect(missing.threesMadePerGame).toBe(2);
    expect(missing.baselinePpg).toBe(20);
    expect(projectAllStats(missing,{},undefined,null)[0].last7).toBeUndefined();
  });
  it("uses eligible box scores when the Base snapshot is missing", async () => {
    const p = await contributor(Array(7).fill(25),2,30,false);
    expect(p.baselinePpg).toBe(25);
    expect(p.reboundsPerGame).toBe(10);
    expect(p.recent.sample).toBe(7);
  });
  it("applies the last-three rebound trend once", async () => {
    const p = await contributor(Array(7).fill(20),2,30,true,[14,14,14,10,10,10,10]);
    expect(p.reboundsPerGame).toBe(10);
    const reb = projectAllStats(p,{},undefined,null).find(r => r.stat === "rebounds")!;
    expect(reb.factors.find(f=>f.label==="Heating up")!.delta).toBeCloseTo(0.6);
    expect(reb.mid).toBe(10.6);
  });
  it("removes the residual playoff penalty in proportion to the prior already used", () => {
    const snap = (gamesPlayed:number) => ({scope:"season",gamesPlayed,offRating:110,defRating:107,
      netRating:3,pace:99,tsPct:null,efgPct:null,astPct:null,tovPct:null,orebPct:null,drebPct:null});
    for (const n of [0,1,4,8,16,30]) {
      const t = {season:snap(82),playoffsSeason:snap(n)};
      const result = residualPlayoffTotalDeflator(t,t,true);
      expect(result.weight).toBeCloseTo(n / (8+n),12);
      expect(result.deflator).toBeCloseTo(4.5 * 8 / (8+n),12);
    }
  });
});

describe("propagation into the final forecast", () => {
  it("uses the effective context blend, including explicit zero", () => {
    const global = { winProbBlend: 0.1, homeWinProbAdjust: 0.01 };
    const logistic = 1 / (1 + Math.exp(-1));
    expect(calibratedMarginProbability(5.8,{winProbBlendApplied:0.2},global)).toBeCloseTo(0.8 * logistic + 0.11,12);
    expect(calibratedMarginProbability(5.8,{winProbBlendApplied:0},global)).toBeCloseTo(logistic+0.01,12);
    expect(calibratedMarginProbability(5.8,{},global)).toBeCloseTo(0.9*logistic+0.06,12);
  });
  it("integrates the positive part of a normal distribution without random drift", () => {
    const input = {baseline:0,baselineSigma:3,factorDeltas:[4,-4],factorSigmaWeight:0.5};
    const expectedSigma = Math.sqrt(17);
    const r = gaussianStatRange(input);
    expect(r.mid).toBeCloseTo(expectedSigma / Math.sqrt(2*Math.PI),12);
    expect(r.low).toBe(0);
    expect(r.high).toBeCloseTo(1.03643338949379*expectedSigma,12);
    expect(gaussianStatRange(input)).toEqual(r);
    expect(gaussianStatRange({ baseline:1,baselineSigma:1,factorDeltas:[] }).mid).toBeCloseTo(1.0833154705876864,12);
    expect(gaussianStatRange({ baseline:-1,baselineSigma:1,factorDeltas:[] }).mid).toBeCloseTo(0.0833154705876863,12);
    expect(gaussianStatRange({ baseline:3,baselineSigma:0,factorDeltas:[] })).toEqual({low:3,mid:3,high:3});
  });
  it.each([0,3,7])("accounts for pace only once at %i games of exposure", async (n) => {
    const p = await contributor(Array(7).fill(20));
    const baseline = {games:Array.from({length:7},(_,i)=>({opponentTeamId:i<n?"A":"other",isHome:false}))} as RecentBaselineContext;
    const stats = projectAllStats(p,{},undefined,5,{
      exposure:{baseline,opponentTeamId:"A"},
      factorCorrections:{"rebounds::Fast-paced matchup":{scale:1.5,samples:60,rawScale:1.75,hitRate:1}},
    });
    const reb = stats.find(s => s.stat==="rebounds")!;
    const pace = reb.factors.find(f => f.label==="Fast-paced matchup")!;
    expect(pace.rawDelta).toBeCloseTo(0.6*(1-n/7),12);
    expect(pace.delta).toBeCloseTo(0.9*(1-n/7),12);
    const expected = gaussianStatRange({
      baseline:10, baselineSigma:3, factorDeltas:reb.factors.map(f=>f.delta),
    });
    expect(reb.low).toBeCloseTo(expected.low,1);
    expect(reb.high).toBeCloseTo(expected.high,1);
    if(n===7) expect(reb.leaning).toBe("neutral");
    const before = stats.map(s=>s.mid);
    applyContextFactorsToProjections(stats,baseline,{
      schedule:null,refereeCrew:null,injuryReturn:null,opponentDefRatingDelta:null,
      opponentTeamId:"A",paceSurplus:true,careerVsOpponentDelta:null,foulTroubleHistory:null,
      projectedAbsMargin:null,projectedSignedMargin:null,isPlayoffGame:false,
    },p);
    expect(stats.map(s=>s.mid)).toEqual(before);
    expect(stats.flatMap(s=>s.factors).some(f=>f.label.startsWith("Pace surplus"))).toBe(false);
  });
});

it("matches the symmetric 15-win, 15-loss prior and applies the source multiplier once", async () => {
  const rows: Array<{source:string;hit:boolean;_count:number}> = [];
  for(let n=1;n<=100;n++) for(let h=0;h<=n;h++) {
    const source = n+"-"+h;
    if(h) rows.push({source,hit:true,_count:h});
    if(n-h) rows.push({source,hit:false,_count:n-h});
  }
  const all = await getSourceAccuracy({$queryRaw:async()=>rows} as unknown as PrismaClient);
  expect(all).toHaveLength(5150);
  for(const r of all){
    const expected=(r.hits+15)/(r.picks+30);
    if(Math.abs(r.shrunkHitRate-expected)>1e-12 || Math.abs(r.weight-Math.max(0.5,Math.min(1.5,2*expected)))>1e-12)
      throw new Error("source arithmetic mismatch at "+r.source);
  }
});
