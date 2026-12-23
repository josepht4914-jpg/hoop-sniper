import { FastifyInstance } from "fastify";
import { z } from "zod";
import prisma from "../db";
import { computeWowy } from "../services/analytics/wowy";
import { estimateFromGameLogs } from "../services/analytics/estimator";
import { isoDate, lineupDates, loadLineups } from "./lineupData";
import { priorFinals } from "../services/analytics/scoreEligibility";

const id = z.string().trim().min(1).max(128);
const pairQuery = z.object({ playerA: id, playerB: id })
  .and(lineupDates).refine(p => p.playerA !== p.playerB);
const estimateQuery = z.object({
  playerId: id, opponentTeamId: id.optional(), date: isoDate.optional(),
  threshold: z.number().finite().min(0).max(1000).optional(),
  metric: z.enum(["points", "3pm", "fg%"]),
});

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/wowy", async (request, reply) => {
    const parsed = pairQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({
      error: true, message: "Supply two different player IDs and a valid date range.", statusCode: 400,
    });
    const { playerA, playerB, from, to } = parsed.data;
    const snapshots = await loadLineups([playerA, playerB], {
      date: { ...(from && { gte: new Date(from) }), ...(to && { lte: new Date(to) }) },
    });
    reply.header("Cache-Control", "public, max-age=60");
    return { data: computeWowy(playerA, playerB, snapshots) };
  });

  app.post("/estimate", async (request, reply) => {
    const parsed = estimateQuery.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({
      error: true, message: "Check player ID, metric, date and numeric threshold (0 to 1000).", statusCode: 400,
    });
    const { playerId, opponentTeamId, date } = parsed.data;
    const player = await prisma.player.findUnique({ where: { id: playerId }, select: { id: true } });
    if (!player) return reply.code(404).send({ error: true, message: "Player not found", statusCode: 404 });

    // Keep zero-point appearances, exclude DNPs, and bound the transfer to at
    // most one regular season's worth of compact box scores. Never use a future
    // game or infer a player's historical team from their current roster.
    const cutoff = new Date(Math.min(Date.now(), date ? Date.parse(date) : Infinity));
    const game = priorFinals(cutoff);
    if (opponentTeamId) {
      // Logs lack a player-team key. Require game-specific evidence for the
      // opponent filter. Otherwise a trade can turn a teammate into an opponent.
      const appeared = { playerId, teamId: { not: opponentTeamId } };
      const sameSide = { playerId, teamId: opponentTeamId };
      game.AND = [
        { OR: [{ homeTeamId: opponentTeamId }, { awayTeamId: opponentTeamId }] },
        { OR: [{ plays: { some: appeared } }, { shots: { some: appeared } }] },
        { plays: { none: sameSide }, shots: { none: sameSide } },
      ];
    }
    const logs = await prisma.playerGameLog.findMany({
      where: { playerId, minutes: { gt: 0 }, game },
      select: { points: true, threesMade: true, threesAttempted: true, fgMade: true, fgAttempted: true },
      orderBy: [{ game: { date: "desc" } }, { gameId: "asc" }],
      take: 82,
    });
    const result = estimateFromGameLogs(parsed.data, logs);
    if (!result.sampleSize) return reply.code(422).send({
      error: true, message: "No eligible game data for this estimate.", statusCode: 422,
    });
    return {
      data: result,
      disclaimer: "Statistical estimates only — not financial or legal advice.",
    };
  });
}
