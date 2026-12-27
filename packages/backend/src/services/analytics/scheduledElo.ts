import type { PrismaClient } from "@prisma/client";
import { runEloBackfill } from "./eloEngine";

const REBUILD_MS = 24 * 60 * 60 * 1000;

// Rebuild only when completed games or team metadata change. Current
// rosters, impact values and injury reports do not enter historical Elo.
export function createScheduledEloReplay(prisma: PrismaClient) {
  let previous: { inputs: string; at: number; history: number; ratings: number } | undefined;
  return async () => {
    const [games, teams] = await Promise.all([
      prisma.game.aggregate({
        where: { homeScore: { not: null }, awayScore: { not: null }, date: { lt: new Date() } },
        _count: true, _max: { updatedAt: true, date: true },
      }),
      prisma.team.aggregate({ _count: true, _max: { updatedAt: true } }),
    ]);
    const inputs = JSON.stringify([games, teams]);
    // Rebuild at least daily as a safety net for manual changes that don't
    // advance an update timestamp. Repair incomplete outputs immediately.
    const last = previous;
    if (last && last.inputs === inputs && Date.now() - last.at < REBUILD_MS) {
      const [history, ratings] = await Promise.all([
        prisma.eloHistory.count(), prisma.eloRating.count(),
      ]);
      if (history === last.history && ratings === last.ratings) {
        return { skipped: "unchanged" };
      }
    }
    previous = undefined;
    const result = await runEloBackfill(prisma);
    previous = {
      inputs, at: Date.now(), history: result.gamesProcessed * 2, ratings: result.teamsUpdated,
    };
    return result;
  };
}
