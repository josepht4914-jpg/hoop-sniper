import type { PrismaClient, Prisma } from "@prisma/client";
import { eloFairProbability, runEloBackfill, type RunEloOptions } from "../../src/services/analytics/eloEngine";
import { regressToMean } from "../../src/services/analytics/elo";

const game = (id: string, date: string, homeTeamId: string, awayTeamId: string, season: string | null) => ({
  id, date: new Date(date), homeTeamId, awayTeamId, season,
  homeScore: 109, awayScore: 102, externalId: "nbagame_002" + id,
});
const games = [
  game("1", "2025-04-01T23:00Z", "A", "B", "2024-25"),
  game("2", "2025-10-22T23:00Z", "A", "C", "2025-26"),
  game("3", "2025-10-23T23:00Z", "A", "B", "2025-26"),
];

type History = Prisma.EloHistoryCreateManyInput;
type Rating = Prisma.EloRatingCreateManyInput;
type Seed = { history: History[]; ratings: Rating[]; schedule?: typeof games };

async function replay(
  input: typeof games, opts: RunEloOptions, seed: Seed = { history: [], ratings: [] },
  currentRoster: Array<{ id: string; teamId: string; impactValue: number }> = [],
) {
  const history: History[] = [];
  const ratings: Rating[] = [];
  const byId = new Map([...(seed.schedule ?? []), ...input].map(g => [g.id, g]));
  const schedule = [...byId.values()];
  const client = {
    game: { findMany: async (query: { where: { id?: unknown } }) => query.where.id ? schedule : input },
    team: { findMany: async () => [] },
    player: { findMany: async () => currentRoster },
    injuryReport: { findMany: async () => games.map(g => ({
      playerId: "p", status: "out", reportedAt: new Date(+g.date - 3_600_000),
    })) },
    eloHistory: {
      findMany: async () => seed.history.map((h) => ({
        ...h, game: byId.get(h.gameId),
      })),
      findFirst: async ({ where }: { where: { teamId: string; gameDate: { lt: Date } } }) => {
        const row = [...seed.history].reverse().find(h => h.teamId === where.teamId &&
          +h.gameDate < +where.gameDate.lt && byId.get(h.gameId)?.season);
        return row ? { game: byId.get(row.gameId) } : null;
      },
      deleteMany: async () => ({}),
      createMany: async ({ data }: { data: History[] }) => history.push(...data),
    },
    eloRating: {
      findMany: async () => seed.ratings,
      deleteMany: async () => ({}),
      upsert: async ({ create }: { create: Rating }) => ratings.push(create),
    },
    $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
  } as unknown as PrismaClient;
  const result = await runEloBackfill(client, opts);
  return { result, history, ratings, schedule };
}

describe("chronological Elo replay", () => {
  it("incremental and full replay agree across a season change and asymmetric rest", async () => {
    const full = await replay(games, {});
    const seed = await replay(games.slice(0, 2), {});
    const incremental = await replay(games, { reset: false }, seed);
    expect(incremental.result.gamesSkipped).toBe(2);
    expect(incremental.history).toEqual(full.history.slice(-2));
    expect(incremental.history[0].preRating).toBe(seed.history[2].postRating);
    expect(incremental.history[1].preRating).toBe(regressToMean(seed.history[1].postRating));
    const bounded = await replay(games.slice(2), { reset: false, sinceDate: games[2].date }, seed);
    expect(bounded.history).toEqual(incremental.history);
  });

  it("retains the last known season when the newest seed game has no season", async () => {
    const schedule = [games[0], { ...games[1], season: null }, games[2]];
    const full = await replay(schedule, {});
    const seed = await replay(schedule.slice(0, 2), {});
    const incremental = await replay(schedule.slice(2), { reset: false, sinceDate: games[2].date }, seed);
    expect(incremental.history).toEqual(full.history.slice(-2));
    expect(incremental.history[0].preRating).toBe(regressToMean(seed.history[2].postRating));
  });

  it("a later trade or impact revision cannot rewrite historical ratings in any replay mode", async () => {
    const original = [{ id: "p", teamId: "A", impactValue: 30 }];
    const traded = [{ id: "p", teamId: "B", impactValue: 95 }];
    const baseline = await replay(games, {});
    const seed = await replay(games.slice(0, 2), {});
    for (const roster of [original, traded]) {
      expect(await replay(games, {}, undefined, roster)).toEqual(baseline);
      const incremental = await replay(games, { reset: false }, seed, roster);
      expect(incremental.history).toEqual(baseline.history.slice(-2));
      const bounded = await replay(games.slice(2), { sinceDate: games[2].date }, seed, roster);
      expect(bounded.ratings).toEqual(baseline.ratings);
    }
  });

  it("applies current player absences to live forecasts only", async () => {
    const now = new Date("2026-01-15T21:00:00Z");
    jest.useFakeTimers({ now });
    try {
      const roster = jest.fn(async ({ where }) => where.teamId === "A" ? [{
        firstName: "Absent", lastName: "Star", impactValue: 100, injuryReports: [{ status: "out" }],
      }] : []);
      const db = {
        eloRating: { findUnique: async () => ({ rating: 1500, lastGameDate: games[2].date }) },
        team: { findUnique: async () => ({ abbreviation: "BOS" }) },
        player: { findMany: roster },
      } as unknown as PrismaClient;
      const prior = await eloFairProbability(db, "A", "B", "A", undefined, new Date(+now - 86_400_000));
      expect(prior).toBeGreaterThan(.5);
      expect(roster).not.toHaveBeenCalled();
      expect(await eloFairProbability(db, "A", "B", "A")).toBeCloseTo(.5);
      expect(await eloFairProbability(db, "A", "B", "A", undefined, new Date(+now + 3_600_000))).toBeCloseTo(.5);
      expect(roster).toHaveBeenCalledTimes(4);
      for (const [query] of roster.mock.calls) {
        expect(query.select.injuryReports.where.reportedAt.lte).toEqual(now);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("bounded reset restores pre-window counts and teams with no new games", async () => {
    const full = await replay(games, {});
    const seed = await replay(games.slice(0, 2), {});
    const bounded = await replay(games.slice(2), { sinceDate: games[2].date }, seed);
    expect(bounded.history).toEqual(full.history.slice(-2));
    expect(bounded.ratings).toEqual(full.ratings);
  });

  it("does not use a later rating to process an older missing game", async () => {
    const seed = await replay(games.slice(1), {});
    const stale = await replay(games.slice(0, 1), { reset: false }, seed);
    expect(stale.history).toEqual([]);
    expect(stale.result.gamesSkipped).toBe(1);
  });
});
