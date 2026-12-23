import type { PrismaClient, Prisma } from "@prisma/client";
import { runEloBackfill, type RunEloOptions } from "../../src/services/analytics/eloEngine";
import { regressToMean } from "../../src/services/analytics/elo";

const game = (id: string, date: string, homeTeamId: string, awayTeamId: string, season: string) => ({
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
type Seed = { history: History[]; ratings: Rating[] };

async function replay(
  input: typeof games, opts: RunEloOptions, seed: Seed = { history: [], ratings: [] },
) {
  const history: History[] = [];
  const ratings: Rating[] = [];
  const client = {
    game: { findMany: async (query: { where: { id?: unknown } }) => query.where.id ? games : input },
    team: { findMany: async () => [] },
    player: { findMany: async () => [] },
    injuryReport: { findMany: async () => [] },
    eloHistory: {
      findMany: async () => seed.history.map((h) => ({
        ...h, game: games.find((g) => g.id === h.gameId),
      })),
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
  return { result, history, ratings };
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
