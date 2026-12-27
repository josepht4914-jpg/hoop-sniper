import { finalizePlayerMarkets, type StatProjection } from "../../src/services/analytics/matchupAnalyzer";

function projection(bookLines: NonNullable<StatProjection["bookLines"]>): StatProjection {
  return {
    stat: "points", baseline: 27, mid: 27, low: 22, high: 32, leaning: "neutral",
    factors: [],
    bookLine: { book: "B", value: 22.5, capturedAt: "2026-05-01T18:00:00Z" },
    bookLines,
  };
}
function first(book = "A", value=20.5) {
  return new Map([["points" as const, { book, value, capturedAt: new Date("2026-05-01T12:00:00Z") }]]);
}
describe("market calculation audit", () => {
  it("does not infer movement when preferred source changes but first book remains unchanged", () => {
    const p = projection([{book:"A", line:20.5},{book:"B",line:22.5}]);
    finalizePlayerMarkets([p], first());
    expect(p.leaning).toBe("over");
    expect(p.marketSignal?.movementDelta).toBe(0);
    expect(p.marketSignal?.sharpAgreement).toBeNull();
  });
  it("tracks actual same-book movement despite a different preferred source", () => {
    const p = projection([{book:"A", line:21.5},{book:"B",line:22.5}]);
    finalizePlayerMarkets([p], first());
    expect(p.marketSignal?.movementDelta).toBe(1);
    expect(p.marketSignal?.sharpAgreement).toBe(true);
  });
  it("reports unknown when the original source is missing", () => {
    const p = projection([{book:"B",line:22.5}]);
    finalizePlayerMarkets([p], first());
    expect(p.marketSignal?.movementDelta).toBeNull();
    expect(p.marketSignal?.sharpAgreement).toBeNull();
  });
  it("counts distinct valid book quotes, excluding conflicting or nonfinite entries", () => {
    const p = projection([
      {book:"A",line:20.5},{book:"A",line:20.5},
      {book:"B",line:22.5},{book:"C",line:NaN},{book:"D",line:-1},
      {book:"E",line:10.5},{book:"E",line:30.5}
    ]);
    finalizePlayerMarkets([p], first());
    expect(p.marketSignal).toMatchObject({bookCount:2, medianLine:21.5, spread:2});
    expect(p.mid).toBe(26.2);
  });
});

import { applyContextFactorsToProjections, opponentDefRatingChange } from "../../src/services/analytics/matchupAnalyzer";

const noContext: Parameters<typeof applyContextFactorsToProjections>[2] = {
  schedule: null, refereeCrew: null, injuryReturn: null, opponentDefRatingDelta: null,
  opponentTeamId: null, paceSurplus: false, careerVsOpponentDelta: null,
  foulTroubleHistory: null, projectedAbsMargin: null, projectedSignedMargin: null, isPlayoffGame: false,
};
describe("defensive form and minutes audit", () => {
  it("does not infer a defensive streak from a missing or placeholder rating", () => {
    expect(opponentDefRatingChange(undefined,115)).toBeNull();
    expect(opponentDefRatingChange(110,0)).toBeNull();
    expect(opponentDefRatingChange(NaN,112)).toBeNull();
    expect(opponentDefRatingChange(115,115)).toBe(0);
  });
  it.each([[105, 110, 24.8], [115,110,25.2]])(
    "recent defensive rating %i vs season %i implies scoring mid %f",
    (last5, season, expected) => {
      const p: StatProjection = {stat:"points",mid:25,baseline:25,low:20,high:30,leaning:"neutral",factors:[]};
      applyContextFactorsToProjections([p],null,{...noContext,opponentDefRatingDelta:opponentDefRatingChange(last5,season)},
        {baselinePpg:25,reboundsPerGame:4,assistsPerGame:4});
      expect(p.mid).toBe(expected);
      expect(p.factors[0].delta).toBeCloseTo(expected-25);
    }
  );
  it("a 3-MPG bench player's minutes floor does not manufacture a scoring lift", () => {
    const p: StatProjection = {stat:"points",mid:1,baseline:1,low:0,high:2,leaning:"neutral",factors:[]};
    applyContextFactorsToProjections([p],null,noContext,
      {baselinePpg:1,reboundsPerGame:0.5,assistsPerGame:0.5,minutesPerGame:3,seasonMinutesPerGame:3});
    expect(p.mid).toBe(1);
    expect(p.factors).toHaveLength(0);
  });
});

import {
  advancedMatchupPace, residualPlayoffTotalDeflator, reconcileWinProbabilityWithMargin,
} from "../../src/services/analytics/matchupAnalyzer";
describe("team totals and win probability audit", () => {
  it.each([[0.3,0.46,0.5],[-0.3,0.54,0.5],[0,0.7,0.5],[3,0.7,0.7],[-3,0.3,0.3]])(
    "margin %f and shifted win prob %f must display a coherent final probability %f",
    (margin,candidate,expected) => expect(reconcileWinProbabilityWithMargin(margin,candidate)).toBe(expected)
  );
  it("equal defenses have symmetric pace weighting unaltered by home designation", () => {
    const fast={pace:105,defRating:110}, slow={pace:95,defRating:110};
    expect(advancedMatchupPace(fast,slow)).toEqual({pace:100,homeWeight:0.5});
    expect(advancedMatchupPace(slow,fast)).toEqual({pace:100,homeWeight:0.5});
    expect(advancedMatchupPace({...fast,defRating:105},slow).pace).toBeCloseTo(101);
    expect(advancedMatchupPace(slow,{...fast,defRating:105}).pace).toBeCloseTo(101);
  });
  const snapshot=(gamesPlayed:number,scope:string) => ({scope,gamesPlayed,offRating:115,defRating:110,netRating:5,pace:100,
    tsPct:null,efgPct:null,astPct:null,tovPct:null,orebPct:null,drebPct:null});
  const home={season:snapshot(82,"season"),playoffsSeason:snapshot(8,"playoffs_season")};
  const away={season:snapshot(82,"season")};
  it("accounts for both teams' playoff blend contributions symmetrically", () => {
    expect(residualPlayoffTotalDeflator(home,away,true)).toEqual({deflator:3.375,weight:0.25});
    expect(residualPlayoffTotalDeflator(away,home,true)).toEqual({deflator:3.375,weight:0.25});
  });
  it("applies the complete playoff offset when advanced totals fallback bypassed the blend", () => {
    expect(residualPlayoffTotalDeflator(home,undefined,false)).toEqual({deflator:4.5,weight:0});
  });
});

import { expectedReturnDaysET } from "../../src/services/analytics/matchupAnalyzer";
describe("consistent temporal inputs", () => {
  it("does not treat conflicting quotes at the preferred source as price movement", () => {
    const p = projection([{book:"A",line:21.5},{book:"A",line:24.5},{book:"B",line:22.5}]);
    p.bookLine={book:"A",value:21.5,capturedAt:"2026-05-01T18:00:00Z"};
    finalizePlayerMarkets([p],first());
    expect(p.marketSignal?.movementDelta).toBeNull();
    expect(p.marketSignal?.sharpAgreement).toBeNull();
  });
  it("does not infer movement from a selected price inconsistent with its current quote", () => {
    const p = projection([{book:"A",line:21.5},{book:"B",line:22.5}]);
    p.bookLine={book:"A",value:23.5,capturedAt:"2026-05-01T18:00:00Z"};
    finalizePlayerMarkets([p],first());
    expect(p.marketSignal?.movementDelta).toBeNull();
  });
  it("uses league calendar dates rather than comparing midnight UTC with a late game", () => {
    const tip = new Date("2026-12-24T03:00:00Z"); // Dec 23, 10pm ET
    expect(expectedReturnDaysET("2026-12-23",tip)).toBe(0);
    expect(expectedReturnDaysET("2026-12-24",tip)).toBe(1);
    expect(expectedReturnDaysET("2026-12-22",tip)).toBe(-1);
    expect(expectedReturnDaysET("2026-02-30",tip)).toBeNull();
  });
});

import { weightedStatMedian, teamGameContext } from "../../src/services/analytics/matchupAnalyzer";
describe("historical player split calculations", () => {
  it("uses the midpoint for even equal-weight samples", () => {
    expect(weightedStatMedian([10,30].map(value=>({value,weight:1})))).toBe(20);
    expect(weightedStatMedian([0,5,10,20].map(value=>({value,weight:1})))).toBe(7.5);
  });
  it("honors unequal weights and excludes ineligible zero weights", () => {
    expect(weightedStatMedian([{value:10,weight:1},{value:20,weight:2},{value:30,weight:1}])).toBe(20);
    expect(weightedStatMedian([{value:10,weight:0},{value:20,weight:0}])).toBeNull();
    expect(weightedStatMedian([{value:10,weight:0.5},{value:30,weight:0.5}])).toBe(20);
  });
  it("does not assign a current-team venue or opponent to unrelated historical games", () => {
    expect(teamGameContext("H","H","A")).toEqual({isHome:true,opponentTeamId:"A"});
    expect(teamGameContext("H","A","H")).toEqual({isHome:false,opponentTeamId:"A"});
    expect(teamGameContext("H","C","D")).toEqual({isHome:null,opponentTeamId:null});
  });
});

import { selectCapturedGameMarkets, blendCapturedGameMarkets, finalMarginProbability } from "../../src/services/analytics/matchupAnalyzer";
import type { GameLines } from "../../src/services/lines/sportsbookLines";
describe("game market independence", () => {
  const base: GameLines = {gameId:"g",homeTeam:"H",awayTeam:"A",spread:[],total:[],h2h:[],playerProps:{},
    fetchedAt:"2026-05-01T18:00:00Z",errors:[]};
  it("captures and blends a total while spread unavailable or unidentified", () => {
    const quote = selectCapturedGameMarkets({...base,
      spread:[{book:"B",market:"spread",line:-5,team:"other",fetchedAt:base.fetchedAt}],
      total:[{book:"B",market:"total",line:240,fetchedAt:base.fetchedAt}],
    },"H");
    expect(quote).toEqual({total:240,totalBook:"B"});
    expect(blendCapturedGameMarkets(5,220,quote!)).toEqual({margin:5,total:226});
  });
  it("rejects conflicting main quotes per book and market before grading", () => {
    const spread = (book: string, team: string, line: number, isAlternate = false) =>
      ({ book, market: "spread" as const, team, line, isAlternate, fetchedAt: base.fetchedAt });
    const total = (book: string, line: number, isAlternate = false) =>
      ({ book, market: "total" as const, line, isAlternate, fetchedAt: base.fetchedAt });
    const conflict = [spread("B", "H", -5), spread(" b ", "A", 7), spread("B", "A", 5)];
    expect(selectCapturedGameMarkets({ ...base, spread: conflict,
      total: [total("B", 221), total("b", 227)] }, "H")).toBeNull();
    expect(selectCapturedGameMarkets({ ...base,
      spread: [...conflict, spread("C", "H", -3), spread("C", "A", 3), spread("C", "H", -1, true)],
      total: [total("B", 220), total("B", 220), total("B", 219, true)] }, "H"))
      .toEqual({ homeSpread: -3, spreadBook: "C", total: 220, totalBook: "B" });
    expect(selectCapturedGameMarkets({ ...base,
      spread: [spread("B", "A", 0), spread("B", "H", 0)],
      total: [total("B", 221), total("B", 227)] }, "H"))
      .toEqual({ homeSpread: 0, spreadBook: "B" });
  });
  it("normalizes away spread to home margin and leaves missing total unchanged", () => {
    const quote = selectCapturedGameMarkets({...base,spread:[
      {book:"B",market:"spread",team:"A",line:-3,fetchedAt:base.fetchedAt},
    ]},"H");
    expect(quote).toEqual({homeSpread:3,spreadBook:"B"});
    const blend=blendCapturedGameMarkets(5,220,quote!);
    expect(blend.margin).toBe(2.6);
    expect(blend.total).toBe(220);
    expect(finalMarginProbability(blend.margin)).toBeCloseTo(1/(1+Math.exp(-2.6/5.8)), 12);
  });
  it("enters a spread once through the home margin", () => {
    const blend = blendCapturedGameMarkets(0, 222, { homeSpread: -10 });
    expect(blend).toEqual({ margin: 3, total: 222 });
    expect(finalMarginProbability(blend.margin)).toBeCloseTo(1/(1+Math.exp(-3/5.8)), 12);
  });
});
