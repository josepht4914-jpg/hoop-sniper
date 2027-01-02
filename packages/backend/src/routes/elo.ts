import { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import prisma, { withRetry } from "../db";
import { eloRevision, runEloBackfill } from "../services/analytics/eloEngine";
import { expectedScore, homeCourtFor } from "../services/analytics/elo";
import { espnScoreboardUrl, resolveEspnGameIds } from "../services/ingest/espnScoreboard";
import { ingestNbaSchedule } from "../services/ingest/nbaStats";
import { ingestNbaAdvancedStats } from "../services/ingest/nbaAdvancedStats";
import { requireAdminToken } from "../services/auth/adminToken";

// In-memory cache for /api/elo/:teamId/history responses.
//
// Keep the DB-backed response cache. Exact ESPN page lookup happens on
// click, so even a cold history view has no external network dependency.
//
// Invalidation: ELO history only changes when a new game finalizes,
// which happens at most a few times an hour. A 5-min TTL is safe —
// users won't see a meaningful staleness window.
//
// Map keys include the season + limit query params so different
// requests don't collide. Sized small (~30 teams × handful of variants);
// cap the cache even if callers vary query parameters.
type EloHistoryCacheEntry = {
  expiresAt: number;
  revision: number;
  payload: unknown;
};
const eloHistoryCache = new Map<string, EloHistoryCacheEntry>();
const ELO_HISTORY_TTL_MS = 5 * 60_000;

export async function eloRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/elo — all teams with current rating + trend (delta over last 5 EloHistory rows)
  //
  // May 2026 audit: prisma calls wrapped in withRetry. /api/elo is a
  // single-fetch destination users land on cold (no other parallel
  // requests to warm the backend), so it disproportionately ate
  // P1001/P1008/P2024 transient errors during cold-start windows.
  // Other heavy routes (games/upcoming, matchup) already use this
  // pattern — bringing /elo into line eliminates the recurring
  // "signal timed out" symptom on the ELO tab.
  app.get("/", async (_req, reply) => {
    const ratings = await withRetry(() =>
      prisma.eloRating.findMany({
        select: { teamId: true, rating: true, gamesPlayed: true, lastGameDate: true,
          team: { select: { name: true, abbreviation: true } } },
        orderBy: { rating: "desc" },
      }),
    );
    // Perf fix (July 2026): the previous query had no row bound — it
    // pulled EVERY elo_history row for all 30 teams (the whole table,
    // thousands of rows) on each request and kept only 5 per team in
    // memory. That full-table read was the dominant cost of the ELO
    // page. Replace with a windowed query that lets Postgres do the
    // top-5-per-team using the existing [teamId, gameDate] index.
    const teamIds = ratings.map((r) => r.teamId);
    const recentRows = teamIds.length
      ? await withRetry(() =>
          prisma.$queryRaw<Array<{ team_id: string; delta: number }>>`
            SELECT team_id, delta FROM (
              SELECT team_id, delta,
                     ROW_NUMBER() OVER (PARTITION BY team_id ORDER BY game_date DESC, game_id DESC) AS rn
              FROM elo_history
              WHERE team_id IN (${Prisma.join(teamIds)})
            ) t WHERE rn <= 5`,
        )
      : [];
    const trendByTeam = new Map<string, number>();
    for (const h of recentRows) {
      trendByTeam.set(h.team_id, (trendByTeam.get(h.team_id) ?? 0) + h.delta);
    }
    const trends = ratings.map((r) => {
      const trend = trendByTeam.get(r.teamId) ?? 0;
      return {
        teamId: r.teamId,
        teamName: r.team.name,
        abbreviation: r.team.abbreviation,
        rating: r.rating,
        gamesPlayed: r.gamesPlayed,
        lastGameDate: r.lastGameDate,
        trend5: trend,
        trendDirection: trend > 1 ? "up" : trend < -1 ? "down" : "flat",
      };
    });
    reply.header("Cache-Control", "public, max-age=30");
    return { data: trends };
  });

  // Resolve only the game the visitor opens. Previously the history page
  // waited on up to five ESPN scoreboards per row, even for unclicked rows.
  app.get("/espn/:gameId", async (req, reply) => {
    const { gameId } = req.params as { gameId: string };
    const game = await prisma.game.findUnique({
      where: { id: gameId },
      select: {
        date: true,
        homeTeam: { select: { abbreviation: true } },
        awayTeam: { select: { abbreviation: true } },
      },
    });
    if (!game) return reply.code(404).send({ error: "Game not found" });
    const homeAbbrev = game.homeTeam.abbreviation;
    const awayAbbrev = game.awayTeam.abbreviation;
    const matches = await resolveEspnGameIds([{ date: game.date, homeAbbrev, awayAbbrev }]);
    const eventId = matches.get(`${game.date.toISOString()}|${homeAbbrev}|${awayAbbrev}`);
    const url = eventId && /^\d+$/.test(eventId)
      ? `https://www.espn.com/nba/game/_/gameId/${eventId}`
      : espnScoreboardUrl(game.date);
    if (eventId) reply.header("Cache-Control", "public, max-age=86400");
    return reply.redirect(url);
  });

  // GET /api/elo/:teamId/history — per-team rating progression with opponent
  // names, scores, and a plain-English reason string for each delta.
  app.get("/:teamId/history", async (req, reply) => {
    const { teamId } = req.params as { teamId: string };
    const { season, limit } = (req.query ?? {}) as { season?: string; limit?: string };

    // In-memory cache check — 5-min TTL. If the same team's history was
    // computed recently, return it instantly (~5ms vs 15-25s cold).
    // Browser-level Cache-Control header below adds an additional layer
    // so the request never even reaches the server on the warm path.
    // A negative Prisma take reverses the query and can bypass Math.min.
    if (limit !== undefined && (typeof limit !== "string" || !/^[1-9]\d*$/.test(limit))) {
      return reply.code(400).send({ error: true, message: "Limit must be a positive integer." });
    }
    if (season !== undefined && typeof season !== "string") {
      return reply.code(400).send({ error: true, message: "Provide one season." });
    }
    const take = Math.min(Number(limit ?? 500), 2000);
    const revision = eloRevision();
    const cacheKey = JSON.stringify([teamId, season ?? "", take]);
    const cached = eloHistoryCache.get(cacheKey);
    if (cached && cached.revision === revision && cached.expiresAt > Date.now()) {
      const remaining = Math.max(0, Math.floor((cached.expiresAt - Date.now()) / 1000));
      reply.header("Cache-Control", `public, max-age=${remaining}`);
      reply.header("X-Cache", "HIT");
      return cached.payload;
    }

    // May 2026 audit: parallelize the team + rating lookups (independent
    // queries) and wrap each in withRetry. Team is small + cached; rating
    // is a single PK lookup; running them in parallel saves one round
    // trip on a cold connection vs the prior serial pattern.
    const [team, rating, rows] = await Promise.all([
      withRetry(() => prisma.team.findUnique({ where: { id: teamId }, select: { id: true, abbreviation: true, name: true } })),
      withRetry(() => prisma.eloRating.findUnique({ where: { teamId }, select: { rating: true, gamesPlayed: true } })),
      withRetry(() => prisma.eloHistory.findMany({
        where: { teamId, ...(season ? { game: { season } } : {}) },
        orderBy: [{ gameDate: "desc" }, { gameId: "desc" }],
        take,
        select: {
          gameId: true,
          gameDate: true,
          preRating: true,
          postRating: true,
          delta: true,
          won: true,
          opponentRating: true,
          marginOfVictory: true,
          isHome: true,
        },
      })),
    ]);
    if (!team) {
      return reply.status(404).send({ error: true, message: "Team not found", statusCode: 404 });
    }

    // Fetch the games (for season filter + opponent info + scores).
    const gameIds = rows.map((r) => r.gameId);
    const games = await withRetry(() =>
      prisma.game.findMany({
        where: { id: { in: gameIds } },
        select: {
          id: true,
          season: true,
          homeScore: true,
          awayScore: true,
          homeTeam: { select: { id: true, abbreviation: true, name: true } },
          awayTeam: { select: { id: true, abbreviation: true, name: true } },
        },
      }),
    );
    const gameById = new Map(games.map((g) => [g.id, g]));

    // Limit the most recent games in SQL, then present them oldest-first.
    const decorated = rows.slice().reverse()
      .map((r) => {
        const g = gameById.get(r.gameId);
        if (!g) return null;
        if (season && g.season !== season) return null;
        const opp = r.isHome ? g.awayTeam : g.homeTeam;
        const selfScore = r.isHome ? g.homeScore : g.awayScore;
        const oppScore = r.isHome ? g.awayScore : g.homeScore;
        const mov = r.marginOfVictory; // signed from this team's perspective
        // A correction can reach the scoreboard before the Elo rebuild.
        if (selfScore == null || oppScore == null || selfScore - oppScore !== mov ||
            r.won !== (mov > 0) || mov === 0 ||
            (r.isHome ? g.homeTeam.id : g.awayTeam.id) !== teamId) return null;
        const absMov = Math.abs(mov);
        // The persisted Elo history retains pregame ratings, but not the
        // lineup/rest adjustments. Label this as a venue-only estimate.
        const hca = homeCourtFor(g.homeTeam.abbreviation);
        const expectedForSelf = expectedScore(r.preRating, r.opponentRating, r.isHome ? hca : -hca);
        const favored = expectedForSelf >= 0.5;
        const outcomeNoun = r.won ? "W" : "L";
        const upset = r.won !== favored;
        const deltaStr = (r.delta > 0 ? "+" : "") + r.delta.toFixed(1);
        const reason =
          `${outcomeNoun} ${absMov > 0 ? `by ${absMov}` : ""} vs ${opp.abbreviation} (ELO ${Math.round(r.opponentRating)}` +
          `${r.isHome ? ", home" : ", away"}). ` +
          `${upset ? "Upset — " : ""}venue-adjusted Elo estimate ${Math.round(expectedForSelf * 100)}% win. ` +
          `MoV-weighted delta: ${deltaStr}.`;
        return {
          gameId: r.gameId,
          gameDate: r.gameDate,
          season: g.season,
          isHome: r.isHome,
          opponent: { id: opp.id, abbreviation: opp.abbreviation, name: opp.name },
          selfScore,
          oppScore,
          won: r.won,
          marginOfVictory: mov,
          preRating: r.preRating,
          postRating: r.postRating,
          delta: r.delta,
          opponentRating: r.opponentRating,
          expectedWinProb: expectedForSelf,
          reason,
          // Older clients still open a valid scoreboard if they do not
          // support the on-demand game lookup yet.
          espnGameId: null,
          espnUrl: espnScoreboardUrl(r.gameDate),
          espnLookup: `/elo/espn/${encodeURIComponent(r.gameId)}`,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const payload = {
      data: {
        team: { id: team.id, name: team.name, abbreviation: team.abbreviation },
        currentRating: rating?.rating ?? null,
        gamesPlayed: rating?.gamesPlayed ?? 0,
        history: decorated,
      },
    };
    // Stash in in-memory cache (5-min TTL) and tell the browser to
    // also cache for 5 min via Cache-Control. So the second click on
    // the same team in a session = instant from browser cache; even
    // a hard-refresh hits the in-memory hot path on the server.
    if (revision === eloRevision() && decorated.length === rows.length) {
      if (eloHistoryCache.size >= 256) {
        const oldest = eloHistoryCache.keys().next().value;
        if (oldest !== undefined) eloHistoryCache.delete(oldest);
      }
      eloHistoryCache.set(cacheKey, { revision, expiresAt: Date.now() + ELO_HISTORY_TTL_MS, payload });
      reply.header("Cache-Control", "public, max-age=300");
    } else {
      // A completed rebuild can race the separate history and game reads.
      // Don't preserve that mixed snapshot in a browser or shared cache.
      reply.header("Cache-Control", "no-store");
    }
    reply.header("X-Cache", "MISS");
    return payload;
  });

  // Admin gate for the mutation routes below. Audit (May 2026) found
  // these were exposed to any paid subscriber, who could DoS the
  // ingest pipeline (re-runs the entire NBA schedule fetch + ELO
  // backfill + Advanced Stats ingest — minutes of compute, multiple
  // upstream API hits). They stay operator-only on the free site via
  // the shared ADMIN_TOKEN header check.
  const requireAdmin = requireAdminToken;

  // POST /api/elo/backfill — recompute ELO from scratch across all finished games
  app.post("/backfill", async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { sinceDate } = (req.body ?? {}) as { sinceDate?: string };
    const result = await runEloBackfill(prisma, {
      sinceDate: sinceDate ? new Date(sinceDate) : undefined,
    });
    return { data: result };
  });

  // POST /api/elo/refresh — one-shot "give me the latest NOW": re-ingests the
  // NBA schedule (picks up any games that just finalized) and recomputes ELO.
  // This is the same work the hourly scheduler does, exposed for manual kicks
  // when a game just wrapped and you don't want to wait for the next tick.
  app.post("/refresh", async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const ingest = await ingestNbaSchedule();
    const elo = await runEloBackfill(prisma);
    return { data: { ingest, elo } };
  });

  // POST /api/elo/advanced — kick off NBA.com advanced-stats ingest
  // (offensive rating, defensive rating, pace, eFG%, TS% per team for
  // season + last 15 + last 5). Same work the hourly scheduler does;
  // exposed for manual kicks.
  app.post("/advanced", async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const result = await ingestNbaAdvancedStats();
    return { data: result };
  });
}
