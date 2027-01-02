import type { PrismaClient } from "@prisma/client";
import { activePlayers, rosterSnapshot } from "../../src/services/ingest/activeRoster";
import { forecastRoster, marketPlayers } from "../../src/services/analytics/forecastRoster";
import { buildTeamContext } from "../../src/services/analytics/matchupAnalyzer";
import { liveTeamMissing } from "../../src/services/analytics/eloEngine";
import { loadEffectsForBeneficiary } from "../../src/services/analytics/teammateOutEffects";

jest.mock("../../src/services/ingest/activeRoster", () => ({ activePlayers: jest.fn(), rosterSnapshot: jest.fn() }));
const active = jest.mocked(activePlayers);
const now = Date.parse("2027-01-01T15:00Z");
const game = { homeTeamId: "A", awayTeamId: "B", date: new Date(now + 3_600_000) };

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(now);
  jest.mocked(rosterSnapshot).mockReset();
  active.mockReset().mockImplementation(team => ({ id: { in: team === "A" ? ["two-way"] : ["traded"] } }));
});
afterEach(() => { jest.restoreAllMocks(); });

test("pregame matching keeps traded IDs on the right side and never filters a replay by today's roster", () => {
  expect(forecastRoster(game)).toEqual({ OR: [
    { teamId: "A", id: { in: ["two-way"] } },
    { teamId: "B", id: { in: ["traded"] } },
  ] });
  active.mockClear();
  const original = { OR: [{ teamId: "A" }, { teamId: "B" }] };
  expect(forecastRoster({ ...game, date: new Date(now) })).toEqual(original);
  expect(active).not.toHaveBeenCalled();
  active.mockReturnValue({});
  expect(forecastRoster(game)).toEqual(original);
});

test("a former teammate cannot trigger a return effect between model fits", async () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const db = { teammateOutEffect: { findMany } } as unknown as PrismaClient;
  await loadEffectsForBeneficiary(db, "scorer", game.date, "A");
  expect(findMany.mock.calls[0][0].where).toEqual({
    beneficiaryId: "scorer", computedAt: { lte: game.date },
    outTeammate: { teamId: "A", id: { in: ["two-way"] } },
  });
  const past = new Date(now - 1);
  await loadEffectsForBeneficiary(db, "scorer", past, "A");
  expect(findMany.mock.calls[1][0].where).toEqual({
    beneficiaryId: "scorer", computedAt: { lte: past }, outTeammate: { teamId: "A" },
  });
});

test("a waived player with recent shots and high impact cannot displace a rostered contributor", async () => {
  const people = [
    { id: "waived", impactValue: 90, firstName: "Old", lastName: "Player" },
    { id: "two-way", impactValue: 8, firstName: "New", lastName: "Player" },
  ];
  const players = jest.fn(async ({ where }) =>
    people.filter(p => !where.id || where.id.in.includes(p.id)));
  const shots = jest.fn(async ({ where }) =>
    ["waived", "waived", "two-way"].filter(id => where.playerId.in.includes(id))
      .map(playerId => ({ playerId, made: true, gameId: "last", shotType: "2PT", shotZone: "Paint" })));
  const empty = () => ({ findMany: jest.fn().mockResolvedValue([]) });
  const stats = empty(), logs = empty();
  const db = {
    team: { findUnique: async () => ({ name: "Team A" }) },
    eloRating: { findUnique: async () => null },
    player: { findMany: players }, playerStats: stats, playerGameLog: logs,
    game: empty(), teamAdvancedStats: empty(), shot: { findMany: shots, groupBy: async () => [] },
  } as unknown as PrismaClient;
  const context = await buildTeamContext(db, "A", game.date);
  const player = { teamId: "A", id: { in: ["two-way"] } };
  expect(active).toHaveBeenCalledTimes(1);
  expect(players).toHaveBeenCalledTimes(1);
  expect(stats.findMany.mock.calls[0][0].where.player).toEqual(player);
  expect(logs.findMany.mock.calls[0][0].where.player).toEqual(player);
  expect(shots.mock.calls[0][0].where.playerId).toEqual(player.id);
  expect(context.impactByPlayer).toEqual({ "two-way": 8 });
  expect(context.topContributors.map(p => p.playerId)).toEqual(["two-way"]);
});

test("live injury deductions retain the positive-impact threshold and active team membership", async () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const db = { player: { findMany } } as unknown as PrismaClient;
  await liveTeamMissing(db, "A", new Date(now));
  expect(findMany.mock.calls[0][0].where).toEqual({
    teamId: "A", id: { in: ["two-way"] }, impactValue: { gt: 0 },
  });
});

test("both market teams share verified identities without querying Neon or dropping name collisions", async () => {
  const players = ["A", "B", "C"].map(teamId => ({
    id: teamId, teamId, team: { name: teamId, abbreviation: teamId + "BC" },
    externalId: "nba_player_" + teamId.charCodeAt(0),
    firstName: "Same", lastName: "Name", position: null, jersey: null,
  }));
  const findMany = jest.fn().mockResolvedValue([]);
  const db = { player: { findMany } } as unknown as PrismaClient;
  jest.mocked(rosterSnapshot).mockReturnValue({ checked: now, players });
  expect((await marketPlayers(db, game)).map(p => p.id)).toEqual(["A", "B"]);
  expect(await marketPlayers(db, { ...game, date: new Date(now) })).toEqual([]);
  expect(findMany).not.toHaveBeenCalled();
  jest.mocked(rosterSnapshot).mockReturnValue(undefined);
  await marketPlayers(db, game);
  expect(findMany.mock.calls[0][0].where).toEqual({ teamId: { in: ["A", "B"] } });
});
