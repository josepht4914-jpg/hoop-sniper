import { FastifyInstance } from "fastify";
import prisma from "../db";
import { computeWowy } from "../services/analytics/wowy";
import { estimateOutcome, EstimateRequest } from "../services/analytics/estimator";

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/analytics/wowy — With-Or-Without-You comparison
  app.get("/wowy", async (request, reply) => {
    const { playerA, playerB, from, to } = request.query as {
      playerA?: string;
      playerB?: string;
      from?: string;
      to?: string;
    };

    if (!playerA || !playerB) {
      return reply.status(400).send({
        error: true,
        message: "playerA and playerB query params are required",
        statusCode: 400,
      });
    }

    const dateFilter: { date?: { gte?: Date; lte?: Date } } = {};
    if (from) dateFilter.date = { ...dateFilter.date, gte: new Date(from) };
    if (to) dateFilter.date = { ...dateFilter.date, lte: new Date(to) };

    // Filter in Postgres, not JS (July 2026 perf audit — same fix as
    // /players/:id/onoff). This used to load the ENTIRE
    // lineup_snapshots table per request and let computeWowy walk it.
    // The on-court splits are any snapshot whose CSV lineup contains
    // either player (the `contains` arms — covers pre-trade stints);
    // the both-off split only means anything within the two players'
    // teams' games, so we scope to those instead of counting every
    // unrelated league game as a "both off" stint (which the old
    // full-table scan silently did). Most-recent-first + cap bounds
    // the worst case; two teams play ~5k stints a season combined, so
    // the cap only bites on multi-season backfills, and drops the
    // oldest data first when it does.
    const SNAPSHOT_CAP = 25_000;
    const pair = await prisma.player.findMany({
      where: { id: { in: [playerA, playerB] } },
      select: { teamId: true },
    });
    const teamIds = [
      ...new Set(
        pair.map((p) => p.teamId).filter((t): t is string => t != null),
      ),
    ];
    const snapshots = await prisma.lineupSnapshot.findMany({
      where: {
        game: dateFilter,
        OR: [
          ...(teamIds.length > 0
            ? [
                { game: { homeTeamId: { in: teamIds } } },
                { game: { awayTeamId: { in: teamIds } } },
              ]
            : []),
          { homePlayers: { contains: playerA } },
          { awayPlayers: { contains: playerA } },
          { homePlayers: { contains: playerB } },
          { awayPlayers: { contains: playerB } },
        ],
      },
      select: {
        homePlayers: true,
        awayPlayers: true,
        homePoints: true,
        awayPoints: true,
      },
      orderBy: { game: { date: "desc" } },
      take: SNAPSHOT_CAP,
    });

    const result = computeWowy(playerA, playerB, snapshots);

    reply.header("Cache-Control", "public, max-age=60");
    return { data: result };
  });

  // POST /api/analytics/estimate — probability/EV estimator
  app.post("/estimate", async (request, reply) => {
    const body = request.body as EstimateRequest;

    if (!body.playerId || !body.metric) {
      return reply.status(400).send({
        error: true,
        message: "playerId and metric are required",
        statusCode: 400,
      });
    }

    const player = await prisma.player.findUnique({ where: { id: body.playerId } });
    if (!player) {
      return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
    }

    // Gather historical data for the player. Bounded with `take` so a
    // paid subscriber can't DoS the DB by spamming this endpoint with
    // arbitrary playerIds — a single high-volume player has tens of
    // thousands of shot rows, and unbounded findMany would pull all of
    // them into memory per request. 5000 shots ≈ a season+ of attempts
    // for a starter, plenty of sample for the estimator. Most-recent
    // ordering means the cap drops the oldest data first, which is
    // also the right correctness choice (recent regime > stale data).
    const QUERY_CAP = 5_000;
    const shots = await prisma.shot.findMany({
      where: {
        playerId: body.playerId,
        ...(body.opponentTeamId ? { game: { OR: [{ homeTeamId: body.opponentTeamId }, { awayTeamId: body.opponentTeamId }] } } : {}),
      },
      select: { made: true, shotType: true, x: true, y: true },
      orderBy: { game: { date: "desc" } },
      take: QUERY_CAP,
    });

    const plays = await prisma.play.findMany({
      where: {
        playerId: body.playerId,
        ...(body.opponentTeamId ? { game: { OR: [{ homeTeamId: body.opponentTeamId }, { awayTeamId: body.opponentTeamId }] } } : {}),
      },
      select: { points: true, eventType: true },
      orderBy: { game: { date: "desc" } },
      take: QUERY_CAP,
    });

    const result = estimateOutcome(body, shots, plays);
    return {
      data: result,
      disclaimer: "Statistical estimates only — not financial or legal advice.",
    };
  });
}
