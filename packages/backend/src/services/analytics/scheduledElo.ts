import type { PrismaClient } from "@prisma/client";
import { runEloBackfill } from "./eloEngine";

const REBUILD_MS = 24 * 60 * 60 * 1000;

// Only the hourly job can skip a replay. Direct requests and the five-minute
// incremental catch-up always run. Check completed games in Postgres because
// the fast poll can write a final before the hourly schedule ingest sees it.
export function createScheduledEloReplay(prisma: PrismaClient) {
  let previous: { inputs: string; at: number; history: number; ratings: number } | undefined;
  return async () => {
    const games = await prisma.game.aggregate({
      where: { homeScore: { not: null }, awayScore: { not: null }, date: { lt: new Date() } },
      _count: true, _max: { updatedAt: true, date: true },
    });
    const [teams, players, injuries] = await Promise.all([
      prisma.team.aggregate({ _count: true, _max: { updatedAt: true } }),
      prisma.player.aggregate({
        where: { impactValue: { gt: 0 }, teamId: { not: null } },
        _count: true, _max: { updatedAt: true },
      }),
      // Polls touch active reports every few minutes. A report after the
      // latest completed tip can't affect this replay.
      games._max.date ? prisma.injuryReport.aggregate({
        where: { reportedAt: { lte: games._max.date } },
        _count: true, _max: { createdAt: true, reportedAt: true },
      }) : null,
    ]);
    const inputs = JSON.stringify([games, teams, players, injuries]);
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
