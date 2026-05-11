import { FastifyInstance } from "fastify";
import { z } from "zod";

// The shape we use from `@fastify/multipart`'s augmented `request.file()`.
// We can't rely on the module augmentation reaching this file under the
// Docker build's `npm ci` layout (it works locally, fails in CI), so we
// declare a local minimal interface and cast at the callsite. Plugin is
// registered in server.ts; the method exists at runtime.
interface MultipartFileLike {
  filename: string;
  toBuffer: () => Promise<Buffer>;
}
type RequestWithFile = { file: () => Promise<MultipartFileLike | undefined> };
import { authenticate } from "../middleware/auth";
import prisma from "../db";
import { SampleCsvAdapter } from "../adapters/SampleCsvAdapter";
import { SampleJsonAdapter } from "../adapters/SampleJsonAdapter";
import { BaseAdapter } from "../adapters/BaseAdapter";
import { ingestNbaSchedule, NBA_TEAM_IDS } from "../services/ingest/nbaStats";
import { deleteNonRosterPlayers, ingestNbaRosters } from "../services/ingest/nbaRosters";
import { ingestNbaInjuries } from "../services/ingest/nbaInjuries";
import {
  backfillMissingPlayByPlay,
  ingestGamePlayByPlay,
} from "../services/ingest/nbaPlayByPlay";
import { seedPlayerImpact } from "../services/analytics/playerImpact";

const NbaScheduleBody = z
  .object({
    since: z.string().datetime().optional(),
    until: z.string().datetime().optional(),
    includeUpcoming: z.boolean().optional(),
  })
  .partial();

export async function ingestRoutes(app: FastifyInstance): Promise<void> {
  // SECURITY GATE — every route registered below this hook requires a
  // valid auth token. Previously only POST "/" had `preHandler:
  // [authenticate]` and the rest (cleanup-non-nba, nba-schedule,
  // nba-rosters with prune=true, etc.) were publicly callable.
  // /cleanup-non-nba does deleteMany on Game/Player/Team — anyone could
  // wipe the prod DB. Admin-gating everything in this router locks that
  // door. The hook attaches before the route's own preHandler so both
  // run; `authenticate` is idempotent in that case.
  app.addHook("preHandler", authenticate);

  // POST /api/ingest — upload CSV or JSON for ingestion
  app.post("/", async (request, reply) => {
    const data = await (request as unknown as RequestWithFile).file();
    if (!data) {
      return reply.status(400).send({ error: true, message: "No file uploaded", statusCode: 400 });
    }

    const buffer = await data.toBuffer();
    const content = buffer.toString("utf-8");
    const filename = data.filename.toLowerCase();

    let adapter: BaseAdapter;
    if (filename.endsWith(".csv")) {
      adapter = new SampleCsvAdapter();
    } else if (filename.endsWith(".json")) {
      adapter = new SampleJsonAdapter();
    } else {
      return reply.status(400).send({
        error: true,
        message: "Unsupported file type. Use .csv or .json",
        statusCode: 400,
      });
    }

    // Determine data type from filename convention: games_*.csv, plays_*.csv, shots_*.csv
    let result: { count: number; type: string };

    if (filename.includes("game")) {
      const games = await adapter.parseGames(content);
      const created = await prisma.game.createMany({ data: games, skipDuplicates: true });
      result = { count: created.count, type: "games" };
    } else if (filename.includes("play")) {
      const plays = await adapter.parsePlays(content);
      const created = await prisma.play.createMany({ data: plays, skipDuplicates: true });
      result = { count: created.count, type: "plays" };
    } else if (filename.includes("shot")) {
      const shots = await adapter.parseShots(content);
      const created = await prisma.shot.createMany({ data: shots, skipDuplicates: true });
      result = { count: created.count, type: "shots" };
    } else {
      return reply.status(400).send({
        error: true,
        message: "Filename must contain 'game', 'play', or 'shot' to identify data type",
        statusCode: 400,
      });
    }

    return { success: true, ingested: result };
  });

  // POST /api/ingest/cleanup-non-nba — wipe every Team that didn't come from
  // the NBA schedule ingest (i.e. externalId not prefixed "nba_"). Also drops
  // all dependent games, shots, plays, lineups, ELO rows, form/matchup rows,
  // players, and injury reports for those teams.
  app.post("/cleanup-non-nba", async (_request, _reply) => {
    const validExternalIds = Array.from(NBA_TEAM_IDS).map((id) => `nba_${id}`);
    const stale = await prisma.team.findMany({
      where: { externalId: { notIn: validExternalIds } },
      select: { id: true, name: true, abbreviation: true, externalId: true },
    });
    if (stale.length === 0) {
      return { success: true, removedTeams: [], gamesDeleted: 0, playersDeleted: 0 };
    }
    const teamIds = stale.map((t) => t.id);

    const games = await prisma.game.findMany({
      where: {
        OR: [{ homeTeamId: { in: teamIds } }, { awayTeamId: { in: teamIds } }],
      },
      select: { id: true },
    });
    const gameIds = games.map((g) => g.id);

    // Fix (May 2026 review): wrap the cascading-delete sequence in a
    // single transaction. The prior implementation issued five
    // independent `deleteMany` queries — if any one failed mid-sequence
    // (transient connection loss, FK violation surfacing late) the DB
    // would be left with orphan rows or partial cleanup state.
    // `$transaction` makes all five atomic: either every category is
    // deleted or nothing is.
    const [, , gamesDeleted, playersDeleted, teamsDeleted] = await prisma.$transaction([
      // Explicit shot/play cleanup for rows tagged with a stale team
      // but no stale game (shouldn't happen with real data, but keeps
      // FK integrity).
      prisma.shot.deleteMany({ where: { teamId: { in: teamIds } } }),
      prisma.play.deleteMany({ where: { teamId: { in: teamIds } } }),
      // Delete games — cascades remove shots, plays, lineups, ELO history, matchups.
      prisma.game.deleteMany({ where: { id: { in: gameIds } } }),
      // Delete players belonging to stale teams — cascades remove injury reports.
      prisma.player.deleteMany({ where: { teamId: { in: teamIds } } }),
      // Finally the teams — cascades remove ELO ratings, form summaries.
      prisma.team.deleteMany({ where: { id: { in: teamIds } } }),
    ]);

    return {
      success: true,
      removedTeams: stale,
      teamsDeleted: teamsDeleted.count,
      gamesDeleted: gamesDeleted.count,
      playersDeleted: playersDeleted.count,
    };
  });

  // POST /api/ingest/nba-rosters — pull current active rosters for all 30
  // teams from stats.nba.com and upsert players. Accepts { season, prune }.
  // With prune=true (default), also removes every player not on a current
  // roster (retired, waived, mock seed data) so the matchup picker only
  // shows active NBA players.
  app.post("/nba-rosters", async (request, reply) => {
    const { season, prune } = (request.body ?? {}) as { season?: string; prune?: boolean };
    try {
      const roster = await ingestNbaRosters({ season });
      let cleanup = { deleted: 0, preservedActive: roster.activePlayerIds.length };
      if (prune !== false) {
        cleanup = await deleteNonRosterPlayers(roster.activePlayerIds);
      }
      return {
        success: true,
        data: {
          season: roster.season,
          teamsProcessed: roster.teamsProcessed,
          teamsFailed: roster.teamsFailed,
          playersUpserted: roster.playersUpserted,
          retiredPlayersRemoved: cleanup.deleted,
        },
      };
    } catch (err) {
      // Server-side log keeps the raw error (ENOTFOUND, 502 from
      // stats.nba.com, Prisma constraint violations). Client response
      // stays generic — admin endpoints get hit by curl and we don't
      // want stack traces in third-party logs.
      request.log.error({ err }, "NBA roster ingest failed");
      return reply.status(502).send({
        error: true,
        message: "NBA roster ingest failed. Check server logs for details.",
        statusCode: 502,
      });
    }
  });

  // POST /api/ingest/nba-schedule — pull current NBA season from cdn.nba.com
  // and upsert teams + completed games. No auth: this fetches public data and
  // is idempotent. Optional JSON body: { since, until, includeUpcoming }.
  app.post("/nba-schedule", async (request, reply) => {
    const parsed = NbaScheduleBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: true,
        message: parsed.error.message,
        statusCode: 400,
      });
    }
    const { since, until, includeUpcoming } = parsed.data;
    try {
      const result = await ingestNbaSchedule({
        since: since ? new Date(since) : undefined,
        until: until ? new Date(until) : undefined,
        includeUpcoming,
      });
      return { success: true, data: result };
    } catch (err) {
      request.log.error({ err }, "NBA schedule ingest failed");
      return reply.status(502).send({
        error: true,
        message: "NBA schedule ingest failed. Check server logs for details.",
        statusCode: 502,
      });
    }
  });

  // POST /api/ingest/nba-injuries — pull current NBA injury report from ESPN
  // and write InjuryReport rows. Run before POST /api/elo/backfill for the
  // lineup-adjusted ELO to pick up today's availability.
  app.post("/nba-injuries", async (request, reply) => {
    try {
      const result = await ingestNbaInjuries();
      return { success: true, data: result };
    } catch (err) {
      request.log.error({ err }, "NBA injury ingest failed");
      return reply.status(502).send({
        error: true,
        message: "NBA injury ingest failed. Check server logs for details.",
        statusCode: 502,
      });
    }
  });

  // GET /api/ingest/injury-diagnostic?gameId=<id>
  //
  // One-shot diagnostic: fresh-ingests injuries from ESPN, then for the given
  // Game reports every injured player across both teams' rosters, flagging
  // which are in our DB vs unmatched on the ESPN side. Saves a round-trip of
  // manually checking three separate endpoints and eyeballing JSON.
  app.get("/injury-diagnostic", async (request, reply) => {
    const { gameId } = (request.query ?? {}) as { gameId?: string };
    if (!gameId) {
      return reply.status(400).send({ error: true, message: "gameId query param required", statusCode: 400 });
    }
    const game = await prisma.game.findUnique({
      where: { id: gameId },
      include: {
        homeTeam: { select: { id: true, name: true, abbreviation: true } },
        awayTeam: { select: { id: true, name: true, abbreviation: true } },
      },
    });
    if (!game) {
      return reply.status(404).send({ error: true, message: "game not found", statusCode: 404 });
    }

    // Freshly ingest so the diagnostic reflects right-now state.
    const ingest = await ingestNbaInjuries();

    // Latest report per player for each team.
    const since = new Date(game.date);
    since.setDate(since.getDate() - 45);
    const rows = await prisma.injuryReport.findMany({
      where: {
        reportedAt: { gte: since, lte: game.date },
        player: { teamId: { in: [game.homeTeamId, game.awayTeamId] } },
        status: { in: ["out", "doubtful", "questionable", "day_to_day"] },
      },
      orderBy: { reportedAt: "desc" },
      include: { player: { select: { id: true, firstName: true, lastName: true, teamId: true } } },
    });
    const latestPerPlayer = new Map<string, (typeof rows)[number]>();
    for (const r of rows) if (!latestPerPlayer.has(r.player.id)) latestPerPlayer.set(r.player.id, r);
    const summarize = (teamId: string) =>
      Array.from(latestPerPlayer.values())
        .filter((r) => r.player.teamId === teamId)
        .map((r) => ({
          name: `${r.player.firstName} ${r.player.lastName}`,
          status: r.status,
          reportedAt: r.reportedAt,
          note: r.note,
        }));

    // Any unmatched names belonging to either team's abbreviation? ESPN
    // groups unmatched by team, but the ingest result only gives us names —
    // we re-check which of those are likely on one of the two rosters by
    // probing the Player table without team filter.
    const allPlayerNames = await prisma.player.findMany({
      select: { firstName: true, lastName: true, teamId: true },
    });
    const nameToTeam = new Map<string, string | null>();
    for (const p of allPlayerNames) {
      nameToTeam.set(`${p.firstName} ${p.lastName}`.toLowerCase(), p.teamId);
    }
    const suspiciousUnmatched = ingest.unmatchedNames.filter((n) => !nameToTeam.has(n.toLowerCase()));

    return {
      success: true,
      game: {
        id: game.id,
        home: game.homeTeam,
        away: game.awayTeam,
      },
      ingest: {
        injuriesFetched: ingest.injuriesFetched,
        injuriesWritten: ingest.injuriesWritten,
        injuriesTouched: ingest.injuriesTouched,
        playersMatched: ingest.playersMatched,
        totalUnmatched: ingest.unmatchedNames.length,
      },
      unmatched: {
        notInOurDb: suspiciousUnmatched, // these need a roster refresh
        sampleAll: ingest.unmatchedNames.slice(0, 40),
      },
      rosters: {
        [game.homeTeam.abbreviation]: summarize(game.homeTeamId),
        [game.awayTeam.abbreviation]: summarize(game.awayTeamId),
      },
      hint:
        suspiciousUnmatched.length > 0
          ? "Some players aren't in the Player table — run POST /api/ingest/nba-rosters to refresh rosters, then retry this diagnostic."
          : "Every ESPN-reported injury is either matched or belongs to a team other than this game's two. If expected players still don't show up, they may be on a team other than what the roster endpoint reports (recent trade).",
    };
  });

  // POST /api/ingest/nba-pbp — pull play-by-play shot data for completed games
  // from cdn.nba.com and write Shot rows. Query params:
  //   since=YYYY-MM-DD  (default: no lower bound)
  //   maxGames=N        (default: 200)
  //   gameId=<internal> (ingest a single game; overrides the batch backfill)
  app.post("/nba-pbp", async (request, reply) => {
    const q = (request.query ?? {}) as { since?: string; maxGames?: string; gameId?: string };
    try {
      if (q.gameId) {
        const result = await ingestGamePlayByPlay(q.gameId);
        return { success: true, data: result };
      }
      const result = await backfillMissingPlayByPlay(prisma, {
        since: q.since ? new Date(q.since) : undefined,
        maxGames: q.maxGames ? parseInt(q.maxGames, 10) || 200 : 200,
        logger: request.log,
      });
      return { success: true, data: result };
    } catch (err) {
      request.log.error({ err }, "NBA play-by-play ingest failed");
      return reply.status(502).send({
        error: true,
        message: "NBA play-by-play ingest failed. Check server logs for details.",
        statusCode: 502,
      });
    }
  });

  // POST /api/ingest/player-impact — seed Player.impactValue from the curated
  // STAR_IMPACT list. Idempotent; safe to re-run after roster changes.
  app.post("/player-impact", async (request, reply) => {
    try {
      const result = await seedPlayerImpact(prisma);
      return { success: true, data: result };
    } catch (err) {
      request.log.error({ err }, "Player impact seed failed");
      return reply.status(500).send({
        error: true,
        message: "Player impact seed failed. Check server logs for details.",
        statusCode: 500,
      });
    }
  });
}
