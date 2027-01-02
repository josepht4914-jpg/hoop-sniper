import type { PrismaClient } from "@prisma/client";
import prisma from "../../src/db";
import { countGamesInLastDays } from "../../src/services/analytics/scheduleContext";
import { loadPlayoffSeriesState, applyPlayoffSeriesAdjustments } from "../../src/services/analytics/playoffSeriesContext";
import { computeSeriesContexts, filterClosedPlayoffSeries } from "../../src/services/playoffSeries";
import { finalScore, ingestNbaSchedule } from "../../src/services/ingest/nbaStats";

afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

it("counts four Eastern calendar dates across spring forward, with tonight only once", () => {
  const tonight = new Date("2026-03-10T00:30Z"); // March 9 ET
  const dates = ["2026-03-06T03:30Z", "2026-03-07T02:00Z", "2026-03-08T19:00Z"].map(d => new Date(d));
  expect(countGamesInLastDays([...dates, tonight], tonight, 4)).toBe(3);
  expect(countGamesInLastDays([...dates, tonight, tonight, new Date(+tonight + 1)], tonight, 6)).toBe(4);
});

function game(n: number, h: number | null, a: number | null) {
  return { id: "g"+n, externalId: "nbagame_004250010"+n,
    date: new Date(Date.UTC(2026, 3, 7+n)), homeTeamId: "H", awayTeamId: "A",
    homeTeam: { abbreviation: "DEN" }, awayTeam: { abbreviation: "UTA" },
    homeScore: h, awayScore: a };
}

it("doesn't give a fourth win to a team on a tied score or pollute momentum", async () => {
  const target = game(5, null, null);
  const prior = [game(1, 100, 110),game(2, 101, 110),game(3, 102, 110),game(4, 105, 105)];
  const db = { game: {
    findUnique: async () => target,
    findMany: jest.fn().mockResolvedValueOnce(prior).mockResolvedValueOnce([...prior,target])
      .mockResolvedValueOnce(prior.slice().reverse()),
  } } as unknown as PrismaClient;
  expect(await filterClosedPlayoffSeries(db, [target])).toEqual([target]);
  expect((await computeSeriesContexts(db, [target])).get(target.id)).toMatchObject({
    gameNumber: 5, homeWins: 0, awayWins: 3, description: "UTA LEADS 3-0",
  });
  expect(await loadPlayoffSeriesState(db, target.id)).toMatchObject({
    gameNumber: 5, homeWinsBefore: 0, awayWinsBefore: 3, recentMomentum: -17,
  });
});

it("respects the target's series window and never counts finals reported after that tip", async () => {
  const target = game(5, null, null);
  const rows = [game(1, 100, 110),game(2, 101, 110),game(3, 102, 110),game(6, 101, 110)];
  const findMany = jest.fn(async ({where: {date}}) => rows.filter(r =>
    +r.date >= +date.gte && (!date.lt || r.date < date.lt)));
  const db = { game: { findMany } } as unknown as PrismaClient;
  expect(await filterClosedPlayoffSeries(db, [target])).toEqual([target]);
  rows[3] = game(4, 100, 110);
  expect(await filterClosedPlayoffSeries(db, [target])).toEqual([]);
});

it("reports the actual capped playoff margin shift across its factors", () => {
  const result = applyPlayoffSeriesAdjustments(30, {
    isPlayoff: true, gameNumber: 7, homeWinsBefore: 3, awayWinsBefore: 3,
    isGame7: true, isCompetitiveLateGame: true, last3HomeMargins: [-18,-22,20], recentMomentum: -40,
  });
  expect(result.marginAdjust).toBe(-10);
  expect(result.factors.reduce((s, f) => s + f.marginDelta, 0)).toBeCloseTo(-10);
});

const tip = new Date("2026-03-10T00:30Z");
const home = { teamId: 1610612743, teamCity: "Denver", teamName: "Nuggets", teamTricode: "DEN", score: "110" };
const away = { teamId: 1610612762, teamCity: "Utah", teamName: "Jazz", teamTricode: "UTA", score: "104" };
const feed = { gameId: "0022500101", gameDateTimeUTC: tip.toISOString(), gameDateEst: "2026-03-09T00:00Z",
  homeTeam: home, awayTeam: away, gameStatus: 3 };
const current = { externalId: "nbagame_" + feed.gameId, homeTeamId: "H", awayTeamId: "A",
  homeScore: 109, awayScore: 104, date: tip, season: "2025-26" };

type StoredGame = Omit<typeof current, "homeScore" | "awayScore"> & { homeScore: number | null; awayScore: number | null };
function setupSchedule(existing: StoredGame = current, rows = [feed]) {
  jest.spyOn(prisma.team, "findMany").mockResolvedValue([home,away].map((t,i) => ({
    id: i ? "A" : "H", externalId: "nba_" + t.teamId, name: t.teamCity + " " + t.teamName, abbreviation: t.teamTricode,
  })) as never);
  jest.spyOn(prisma.game, "findMany").mockResolvedValue([existing] as never);
  const write = jest.spyOn(prisma.game, "upsert").mockResolvedValue({ id: "g1" } as never);
  const fetchImpl = async () => Response.json({leagueSchedule: {seasonYear: "2025-26", gameDates: [{games:rows}]}});
  return {write, fetchImpl};
}

it("uses the actual UTC tip for both ends of a bounded schedule and accepts verified score corrections", async () => {
  const {write, fetchImpl} = setupSchedule();
  expect(await ingestNbaSchedule({fetchImpl,since: tip,until: tip})).toMatchObject({gamesUpserted:1});
  expect(write.mock.calls[0][0].update).toMatchObject({date:tip, homeScore:110, awayScore:104});
  expect(await ingestNbaSchedule({fetchImpl,until: new Date(+tip-1)})).toMatchObject({gamesUpserted:0});
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([109, 110])("revokes late grades after an earlier tip, previous home score %i", async homeScore => {
  const externalId = "nba_" + feed.gameId;
  const { write, fetchImpl } = setupSchedule({ ...current, externalId, homeScore, date: new Date(+tip + 600000) });
  await ingestNbaSchedule({ fetchImpl });
  const change = write.mock.calls[0][0];
  expect(change.where).toEqual({ externalId });
  expect(change.update).toMatchObject({
    propPredictions: { updateMany: { data: { leaning: "void", reconciledAt: null } } },
  });
  expect(change.update.predictions?.updateMany).toContainEqual({
    where: { reconciledAt: { not: null }, predictedAt: { gte: tip } },
    data: { actualTotal: null, actualHomeMargin: null, actualHomeWon: null, reconciledAt: null },
  });
});

it("applies a narrow final poll to the stored tip when the feed has only a date", async () => {
  const { write, fetchImpl } = setupSchedule(current, [{ ...feed, gameDateTimeUTC: "" }]);
  await ingestNbaSchedule({ fetchImpl, since: tip, until: tip, includeUpcoming: false });
  expect(write.mock.calls[0][0].update).toMatchObject({ date: tip, homeScore: 110 });
  await ingestNbaSchedule({ fetchImpl, until: new Date(+tip - 1), includeUpcoming: false });
  expect(write).toHaveBeenCalledTimes(1);
});

it("quarantines mismatched team IDs instead of attaching a correction to the wrong teams", async () => {
  const {write, fetchImpl} = setupSchedule({...current,homeTeamId:"Z"});
  expect(await ingestNbaSchedule({fetchImpl})).toMatchObject({gamesUpserted:0,skipReasons:{unresolvedTeam:1}});
  expect(write).not.toHaveBeenCalled();
});

it("won't overwrite an established tip with an absent actual tip on an incomplete feed", async () => {
  const {write, fetchImpl} = setupSchedule(current,[{...feed,gameDateTimeUTC:"",gameStatus:2}]);
  await ingestNbaSchedule({fetchImpl});
  expect(write).not.toHaveBeenCalled();
});

it("rejects hexadecimal, scientific notation and corrupt final status", () => {
  expect(finalScore(3, "0x64", 104)).toBeNull();
  expect(finalScore(3, "1e2", 104)).toBeNull();
  expect(finalScore([3], 110, 104)).toBeNull();
  expect(finalScore("3", "110", 104)).toEqual({ homeScore:110, awayScore:104 });
});

it("skips an ambiguous pair of conflicting final scores in the same feed", async () => {
  const second={...feed,homeTeam:{...home,score:"115"}};
  const {write, fetchImpl} = setupSchedule(current,[feed,second]);
  const result=await ingestNbaSchedule({fetchImpl});
  expect(result.gamesUpserted).toBe(0);
  expect(result.gamesSkipped).toBe(2);
  expect(write).not.toHaveBeenCalled();
});

it("uses one official final regardless of duplicate and live entries in a feed", async () => {
  const {write, fetchImpl} = setupSchedule(current,[{...feed,gameStatus:2},feed,feed]);
  const result=await ingestNbaSchedule({fetchImpl});
  expect(result.gamesUpserted).toBe(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][0].update).toMatchObject({homeScore:110,awayScore:104});
});

it("keeps the reconciled outcome in sync with a verified final correction without rewriting the forecast", async () => {
  const correctedAt = new Date(+tip + 86400000);
  jest.useFakeTimers({now: correctedAt});
  const {write, fetchImpl} = setupSchedule({...current,homeScore:103});
  await ingestNbaSchedule({fetchImpl});
  expect(write.mock.calls[0][0].update.predictions).toEqual({
    updateMany: {
      where: {reconciledAt: {not: null}, predictedAt: {lt: tip}},
      data: {actualTotal: 214, actualHomeMargin: 6, actualHomeWon: true, reconciledAt: correctedAt},
    },
  });
});

it("leaves first-time finals to the normal reconciler", async () => {
  const {write, fetchImpl} = setupSchedule({...current,homeScore:null,awayScore:null});
  await ingestNbaSchedule({fetchImpl});
  expect(write.mock.calls[0][0].update).not.toHaveProperty("predictions");
});

it.each([
  null, {}, { leagueSchedule: {} },
  { leagueSchedule: { seasonYear: "2025-26", gameDates: [] } },
  { leagueSchedule: { seasonYear: "2025-26", gameDates: [{ games: [] }] } },
  { leagueSchedule: { seasonYear: "2025-26", gameDates: [{ games: "missing" }] } },
  { leagueSchedule: { seasonYear: "2025-26", gameDates: [{ games: [feed, {}] }] } },
  { leagueSchedule: { seasonYear: "2025-26", gameDates: [{ games: [{ ...feed, awayTeam: null }] }] } },
])("rejects a malformed whole-season response before ingesting a partial feed %#", async payload => {
  const read = jest.spyOn(prisma.team, "findMany").mockResolvedValue([]);
  await expect(ingestNbaSchedule({
    includeUpcoming: false, fetchImpl: async () => Response.json(payload),
  })).rejects.toThrow("Invalid NBA schedule");
  expect(read).not.toHaveBeenCalled();
});

it("accepts a complete schedule with no finals in the requested window", async () => {
  const {write, fetchImpl} = setupSchedule(current, [{...feed, gameStatus: 2}]);
  expect(await ingestNbaSchedule({fetchImpl, includeUpcoming: false, since: tip, until: tip}))
    .toMatchObject({gamesUpserted: 0, skipReasons: {notYetPlayed: 1}});
  expect(write).not.toHaveBeenCalled();
});
