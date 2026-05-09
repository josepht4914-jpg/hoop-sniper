import { FastifyInstance } from "fastify";
import prisma, { withRetry } from "../db";
import { runEloBackfill } from "../services/analytics/eloEngine";
import { espnScoreboardUrl, resolveEspnGameIds } from "../services/ingest/espnScoreboard";
import { ingestNbaSchedule } from "../services/ingest/nbaStats";
import { ingestNbaAdvancedStats } from "../services/ingest/nbaAdvancedStats";
import { isAdminEmail } from "../services/auth/admin";

// In-memory cache for /api/elo/:teamId/history responses.
//
// History route is the slowest in the ELO surface: 2-4 prisma queries
// + an ESPN scoreboard scrape per unique date. On cold Azure App Service
// + Neon, the first hit can push 15-25s. Subsequent hits in the same
// 5-min window can be served from this map in <5ms.
//
// Invalidation: ELO history only changes when a new game finalizes,
// which happens at most a few times an hour. A 5-min TTL is safe —
// users won't see a meaningful staleness window.
//
// Map keys include the season + limit query params so different
// requests don't collide. Sized small (~30 teams × handful of variants);
// no manual eviction needed beyond TTL expiry.
type EloHistoryCacheEntry = {
  expiresAt: number;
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
        include: { team: true },
        orderBy: { rating: "desc" },
      }),
    );
    // Fix (May 2026 review): the prior implementation issued one
    // `eloHistory.findMany` per team (30 round-trips on a 30-team
    // payload). Replace with a single bounded query that fetches the
    // most-recent ~150 history rows (enough to cover 5 per team) and
    // group in memory. Limit-then-group rather than DISTINCT-on-team
    // because the latter requires a Postgres-specific extension.
    const teamIds = ratings.map((r) => r.teamId);
    const allRecent = teamIds.length
      ? await withRetry(() =>
          prisma.eloHistory.findMany({
            where: { teamId: { in: teamIds } },
            orderBy: [{ teamId: "asc" }, { gameDate: "desc" }],
            select: { teamId: true, delta: true, postRating: true, gameDate: true },
          }),
        )
      : [];
    const recentByTeam = new Map<string, Array<{ delta: number; postRating: number; gameDate: Date }>>();
    for (const h of allRecent) {
      let bucket = recentByTeam.get(h.teamId);
      if (!bucket) {
        bucket = [];
        recentByTeam.set(h.teamId, bucket);
      }
      if (bucket.length < 5) bucket.push(h);
    }
    const trends = ratings.map((r) => {
      const recent = recentByTeam.get(r.teamId) ?? [];
      const trend = recent.reduce((s, h) => s + h.delta, 0);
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

  // GET /api/elo/:teamId/history — per-team rating progression with opponent
  // names, scores, and a plain-English reason string for each delta.
  app.get("/:teamId/history", async (req, reply) => {
    const { teamId } = req.params as { teamId: string };
    const { season, limit } = (req.query ?? {}) as { season?: string; limit?: string };

    // In-memory cache check — 5-min TTL. If the same team's history was
    // computed recently, return it instantly (~5ms vs 15-25s cold).
    // Browser-level Cache-Control header below adds an additional layer
    // so the request never even reaches the server on the warm path.
    const cacheKey = `${teamId}|s=${season ?? ""}|l=${limit ?? ""}`;
    const cached = eloHistoryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      reply.header("Cache-Control", "public, max-age=300");
      reply.header("X-Cache", "HIT");
      return cached.payload;
    }

    // May 2026 audit: parallelize the team + rating lookups (independent
    // queries) and wrap each in withRetry. Team is small + cached; rating
    // is a single PK lookup; running them in parallel saves one round
    // trip on a cold connection vs the prior serial pattern.
    const [team, rating] = await Promise.all([
      withRetry(() => prisma.team.findUnique({ where: { id: teamId } })),
      withRetry(() => prisma.eloRating.findUnique({ where: { teamId } })),
    ]);
    if (!team) {
      return reply.status(404).send({ error: true, message: "Team not found", statusCode: 404 });
    }

    const rows = await withRetry(() =>
      prisma.eloHistory.findMany({
        where: { teamId },
        orderBy: { gameDate: "asc" },
        take: limit ? Math.min(parseInt(limit, 10) || 500, 2000) : 500,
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
      }),
    );

    // Fetch the games (for season filter + opponent info + scores).
    const gameIds = rows.map((r) => r.gameId);
    const games = await withRetry(() =>
      prisma.game.findMany({
        where: { id: { in: gameIds } },
        select: {
          id: true,
          externalId: true,
          season: true,
          homeTeamId: true,
          awayTeamId: true,
          homeScore: true,
          awayScore: true,
          homeTeam: { select: { id: true, abbreviation: true, name: true } },
          awayTeam: { select: { id: true, abbreviation: true, name: true } },
        },
      }),
    );
    const gameById = new Map(games.map((g) => [g.id, g]));

    // Batch-resolve ESPN gameIds (one HTTP call per unique date, cached).
    const espnInputs = rows
      .map((r) => {
        const g = gameById.get(r.gameId);
        if (!g) return null;
        return {
          date: r.gameDate,
          homeAbbrev: g.homeTeam.abbreviation,
          awayAbbrev: g.awayTeam.abbreviation,
          gameId: g.id,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    let espnIds = new Map<string, string>();
    if (espnInputs.length > 0) {
      try {
        espnIds = await resolveEspnGameIds(espnInputs);
      } catch (err) {
        req.log.warn({ err }, "ESPN resolution failed; falling back to date links");
      }
    }
    const espnByGameId = new Map<string, string | null>();
    for (const i of espnInputs) {
      const key = `${i.date.toISOString()}|${i.homeAbbrev}|${i.awayAbbrev}`;
      espnByGameId.set(i.gameId, espnIds.get(key) ?? null);
    }

    const decorated = rows
      .map((r) => {
        const g = gameById.get(r.gameId);
        if (!g) return null;
        if (season && g.season !== season) return null;
        const opp = r.isHome ? g.awayTeam : g.homeTeam;
        const selfScore = r.isHome ? g.homeScore : g.awayScore;
        const oppScore = r.isHome ? g.awayScore : g.homeScore;
        const mov = r.marginOfVictory; // signed from this team's perspective
        const absMov = Math.abs(mov);
        const expectedForSelf =
          1 / (1 + Math.pow(10, (r.opponentRating - r.preRating - (r.isHome ? 100 : -100)) / 400));
        const favored = expectedForSelf >= 0.5;
        const outcomeNoun = r.won ? "W" : "L";
        const upset = r.won !== favored;
        const deltaStr = (r.delta > 0 ? "+" : "") + r.delta.toFixed(1);
        const reason =
          `${outcomeNoun} ${absMov > 0 ? `by ${absMov}` : ""} vs ${opp.abbreviation} (ELO ${Math.round(r.opponentRating)}` +
          `${r.isHome ? ", home" : ", away"}). ` +
          `${upset ? "Upset — " : ""}expected ${Math.round(expectedForSelf * 100)}% win. ` +
          `MoV-weighted delta: ${deltaStr}.`;
        const espnId = espnByGameId.get(r.gameId) ?? null;
        // Always stay on ESPN. If we resolved the exact ESPN gameId, link to
        // the game's boxscore page; otherwise fall back to ESPN's scoreboard
        // for that date (user picks the exact game from a short list of 1-8).
        const espnUrl = espnId
          ? `https://www.espn.com/nba/game/_/gameId/${espnId}`
          : espnScoreboardUrl(r.gameDate);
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
          espnGameId: espnId,
          espnUrl,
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
    eloHistoryCache.set(cacheKey, {
      expiresAt: Date.now() + ELO_HISTORY_TTL_MS,
      payload,
    });
    reply.header("Cache-Control", "public, max-age=300");
    reply.header("X-Cache", "MISS");
    return payload;
  });

  // Admin gate for the mutation routes below. Audit (May 2026) found
  // these were exposed to any paid subscriber, who could DoS the
  // ingest pipeline (re-runs the entire NBA schedule fetch + ELO
  // backfill + Advanced Stats ingest — minutes of compute, multiple
  // upstream API hits). They should require admin email since they
  // duplicate the hourly scheduler's work and aren't user-facing.
  const requireAdmin = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply): Promise<boolean> => {
    let user;
    try {
      user = await req.requireAuth();
    } catch (err) {
      reply.code(401).send({ error: `auth: ${(err as Error).message}` });
      return false;
    }
    if (!isAdminEmail(user.email)) {
      reply.code(403).send({ error: "admin only" });
      return false;
    }
    return true;
  };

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
