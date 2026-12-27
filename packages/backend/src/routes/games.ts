import { forecastPublication } from "../services/analytics/publishForecast";
import { forecastMatchesTip } from "../services/analytics/marketPair";
import type { AccuracyLedger } from "../services/analytics/accuracy";
import { hasDecidedScore } from "../services/analytics/scoreEligibility";
import { FastifyInstance } from "fastify";
import { analysisFields } from "../services/scheduledMatchups";
import prisma, { withRetry } from "../db";
import { analyzeMatchup, PLAYER_PROJECTION_VERSION } from "../services/analytics/matchupAnalyzer";
import { getLinesForGame } from "../services/lines/sportsbookLines";
import { getCalibrationSummary } from "../services/analytics/calibration";
import { getSourceAccuracy } from "../services/consensus/expertSourceAccuracy";
import { currentBoard, getOrComputeSnapshot, slateDateCT } from "../services/bestBets/bestBetsSnapshot";
import {
  filterClosedPlayoffSeries as filterClosedPlayoffSeriesShared,
  computeSeriesContexts,
} from "../services/playoffSeries";

// Provider modules enforce their own request budgets. This response
// cache is specific to one game and must never cross tip or a new report.
const linesCache = new Map<string, { expiresAt: number; data: unknown }>();
const LINES_TTL_MS = 5 * 60_000;

// Share a slate and individual public predictions across visitors. Scheduled
// writes evict these immediately. Keep a time bound when the scheduler is off.
const upcomingCache = new Map<string, { expiresAt: number; payload: unknown }>();
const pendingSlates = new Map<string, Promise<unknown>>();
const matchupCache = new Map<string, { expiresAt: number; payload: unknown }>();
let bestBoard: { day: string; expiresAt: number; payload: Awaited<ReturnType<typeof getOrComputeSnapshot>>["result"] & { _cached: boolean } } | undefined;
let generation = 0;
export function clearGameCaches() {
  generation++;
  upcomingCache.clear();
  pendingSlates.clear();
  matchupCache.clear();
  bestBoard = undefined;
  linesCache.clear();
}

// A live game now also has null scores. Check the clock in both the
// request and worker paths so no one regenerates a forecast after tip.
type GameClock = { date: Date; homeScore: number | null; awayScore: number | null };

function hasTipped(game: GameClock): boolean {
  return game.homeScore != null || game.awayScore != null || game.date.getTime() <= Date.now();
}

const noForecast = "No pregame projection was recorded for this matchup.";

export async function gamesRoutes(
  app: FastifyInstance, { accuracy, reviews }: {
    accuracy?: Pick<AccuracyLedger, "recordSpreads">;
    reviews?: Pick<import("../services/analytics/modelReview").ModelReview, "matchup" | "best">;
  } = {},
): Promise<void> {
  // GET /api/games/upcoming — today's slate: every game on the current US
  // Central calendar date, whether already played, live, or upcoming. Shows
  // the score when finished so users can glance at the day's results +
  // tonight's remaining tipoffs in one list. At CT midnight the window rolls
  // over to the next day. If today's slate is empty (off-days, all-star break),
  // falls back to the next day that has games scheduled.
  app.get("/upcoming", async (req, reply) => {
    const { limit } = req.query as { limit?: string };
    const take = Math.max(1, Math.min(parseInt(limit ?? "30", 10) || 30, 100));

    // The site displays tip times in Central time.
    const { dayStart, dayEnd } = easternDayWindow(new Date());

    const cacheKey = `${dayStart.toISOString()}::${take}`;
    const cached = upcomingCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      reply.header("Cache-Control", "public, max-age=30");
      return cached.payload;
    }

    // A burst on a cold dashboard should wait on one DB query chain.
    // Never cache a failure, and permit an immediate retry on recovery.
    let pending = pendingSlates.get(cacheKey);
    if (!pending) {
      const version = generation;
      pending = loadSlate(dayStart, dayEnd, take).then((payload) => {
        const now = Date.now();
        for (const [key, value] of upcomingCache) {
          if (now >= value.expiresAt) upcomingCache.delete(key);
        }
        const nextTip = Math.min(...payload.data.map(g => +g.date).filter(t => t > now));
        const expiresAt = Math.min(nextTip, now + 30 * 60_000);
        if (version === generation) upcomingCache.set(cacheKey, { expiresAt, payload });
        return payload;
      }).finally(() => { if (pendingSlates.get(cacheKey) === pending) pendingSlates.delete(cacheKey); });
      pendingSlates.set(cacheKey, pending);
    }
    const payload = await pending;
    reply.header("Cache-Control", "public, max-age=30");
    return payload;
  });

  async function loadSlate(dayStart: Date, dayEnd: Date, take: number) {
    // Wrap the slate fetches in withRetry to handle Neon serverless
    // cold-start P1001 errors. The first request after a 5-min idle
    // hits a suspended compute; without retry, the user gets a 500.
    let rows = await withRetry(() => fetchSlate(dayStart, dayEnd, take));
    let windowStart = dayStart;
    let windowEnd = dayEnd;

    // Locate the next occupied day via the indexed tip timestamp rather
    // than issuing up to seven sequential queries for empty slates.
    if (!rows.length) {
      const next = await withRetry(() => prisma.game.findFirst({
        where: { date: { gte: dayEnd, lt: new Date(+dayEnd + 7 * 86_400_000) } },
        orderBy: { date: "asc" },
        select: { date: true },
      }));
      if (next) {
        const window = easternDayWindow(next.date);
        windowStart = window.dayStart;
        windowEnd = window.dayEnd;
        rows = await withRetry(() => fetchSlate(windowStart, windowEnd, take));
      }
    }

    // Drop "if necessary" playoff games whose series has already ended.
    // NBA's schedule keeps Game 5/6/7 placeholders on the books until
    // each series concludes; once one team hits 4 wins, those rows still
    // show up in the upcoming list with no score and never will. We
    // detect a closed series by counting head-to-head wins between the
    // two teams over the last 30 days — if either side already has 4+
    // wins, future games are vestigial and we skip them.
    rows = await filterClosedPlayoffSeries(rows);

    // Older builds could create a forecast after the game started.
    // Do not surface those summaries as if they were pregame records.
    for (const game of rows) {
      // Keep this compact query free of model JSON. Conservatively suppress
      // a pregame preview if the game changed after the report was issued.
      game.matchupAnalyses = game.matchupAnalyses.filter((a) =>
        a.generatedAt < game.date && forecastMatchesTip(a, game));
    }

    // A public schedule read must never fan out into a full-slate analysis,
    // book refresh or AI generation. The scheduler owns those jobs.
    // Series-context labels for playoff games on the slate. Each tile
    // gets "GAME 6 · CLE LEADS 3-2"-style context so users can tell
    // consecutive games of the same series apart at a glance. Pure
    // function of recent H2H state; cheap (one indexed query for the
    // playoff teams' last 30 days).
    const seriesContexts = await computeSeriesContexts(prisma, rows).catch(
      () => new Map(),
    );

    const payload = {
      data: rows.map((g) => ({
        id: g.id,
        date: g.date,
        homeTeam: g.homeTeam,
        awayTeam: g.awayTeam,
        homeScore: g.homeScore,
        awayScore: g.awayScore,
        isFinal: hasDecidedScore(g) && g.date.getTime() < Date.now(),
        hasAnalysis: g.matchupAnalyses.length > 0,
        mismatchScoreHome: g.matchupAnalyses[0]?.homeMismatchScore ?? null,
        mismatchScoreAway: g.matchupAnalyses[0]?.awayMismatchScore ?? null,
        summaryPreview: previewFromSummary(g.matchupAnalyses[0]?.summary),
        series: seriesContexts.get(g.id) ?? null,
      })),
      meta: {
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
      },
    };
    return payload;
  }

  // Single-flight protection (May 2026): when multiple users hit the
  // same `/:id/matchup` URL on a cold cache, all of them used to
  // independently call `analyzeMatchup` (which fans out to Gemini /
  // Claude generation + sportsbook scrapers). Each redundant call
  // burned API quota AND hit upstream rate limits. Now: keep an
  // in-memory map of in-flight regen promises keyed by gameId. Second
  // request on the same gameId during a regen awaits the same promise
  // — one analysis runs, all waiters get the result. Map entry is
  // deleted in the .finally() so subsequent regens (after cache
  // invalidation) can re-trigger.
  //
  // Watchdog timeout (review fix): if `analyzeMatchup` hangs (upstream
  // API stall, prisma deadlock), the in-flight slot would otherwise
  // never clear and ALL subsequent requests for that gameId would
  // hang forever. Race the regen against a 120s timeout — if it
  // wins, we reject the in-flight promise and clear the slot, so
  // subsequent requests get a fresh attempt instead of inheriting
  // the dead one.
  const matchupRegenInFlight = new Map<string, Promise<unknown>>();
  const MATCHUP_REGEN_TIMEOUT_MS = 120_000;

  // GET /api/games/:id/matchup — full matchup analysis (refresh=1 to regenerate)
  // Response includes game metadata (teams, date, scores) so the frontend
  // can build a proper header without a separate round-trip.
  app.get("/:id/matchup", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { refresh } = req.query as { refresh?: string };

    const forced = refresh === "1" || refresh === "true";
    const hit = matchupCache.get(id);
    if (!forced && hit && hit.expiresAt > Date.now()) return hit.payload;
    let version = generation;
    const remember = <T>(payload: T, tip: number) => {
      if (generation === version && tip > Date.now()) {
        if (matchupCache.size >= 48) matchupCache.delete(matchupCache.keys().next().value!);
        matchupCache.set(id, { expiresAt: Math.min(tip, Date.now() + 10 * 60_000), payload });
      }
      return payload;
    };
    const game = await withRetry(() =>
      prisma.game.findUnique({
        where: { id },
        include: {
          homeTeam: { select: { id: true, name: true, abbreviation: true } },
          awayTeam: { select: { id: true, name: true, abbreviation: true } },
        },
      }),
    );

    const gameMeta = game
      ? {
          id: game.id,
          date: game.date,
          homeTeam: game.homeTeam,
          awayTeam: game.awayTeam,
          homeScore: game.homeScore,
          awayScore: game.awayScore,
          isFinal: hasDecidedScore(game) && game.date.getTime() < Date.now(),
        }
      : null;

    // POST-TIPOFF FREEZE (May 2026 audit fix v2, hardened July 2026):
    // the tipped check is hoisted ABOVE the version-mismatch detector
    // so a version bump cannot retroactively regenerate predictions
    // for in-progress or finished games. The original v1 fix only
    // blocked source-data invalidation, not version-bump invalidation
    // — every projection-version bump (6 of them, v25→v31) was
    // silently rewriting cached predictions for tipped games on next
    // read. The bettor's pregame snapshot must stay frozen regardless
    // of what new data lands or what code we ship later. `?refresh=1`
    // used to bypass the freeze entirely; now that the site is public
    // and account-less, any anonymous caller could use it to rewrite
    // frozen predictions — so refresh is a no-op once the game has
    // tipped (the cached path below serves the frozen analysis) and
    // only forces a regen for un-tipped games.
    if (!game) return reply.code(404).send({ error: true, message: "Game not found.", statusCode: 404 });
    const tipped = hasTipped(game);

    // A forced refresh still needs the revision it is replacing.
    const cached = await prisma.matchupAnalysis.findUnique({ where: { gameId: id } });
    if (!forced || tipped) {
      if (tipped) {
        // Never rebuild a missed forecast from an in-progress or final
        // box score. Nor should a cached read mutate its pregame lines.
        if (!cached || cached.generatedAt >= game.date || !forecastMatchesTip(cached, game)) {
          return reply.code(404).send({ error: true, message: noForecast, statusCode: 404 });
        }
        return { data: { ...cached, game: gameMeta }, cached: true };
      }
      const cachedProjectionList = Array.isArray(cached?.playerProjections)
        ? (cached?.playerProjections as Array<Record<string, unknown>>)
        : [];
      // Bump the version constant in matchupAnalyzer.ts when prose/prompt/
      // template wording changes. Any cached row whose projectionVersion
      // doesn't match the current one auto-refreshes on next view —
      // EXCEPT when the game has tipped (frozen by the guard above).
      let needsRefresh =
        !cached || !cached.modelProjection || !forecastMatchesTip(cached, game) || cachedProjectionList.length === 0 ||
          cachedProjectionList.some(
            (entry) =>
              entry.projectionVersion !== PLAYER_PROJECTION_VERSION ||
              typeof entry.baselinePpg !== "number" ||
              typeof entry.ppgLast10 !== "number",
          );
      // Cache invalidation by source-data freshness. The most common
      // "why is the page showing stale numbers after I re-ingested" scenario
      // is: player game logs / season stats / ELO / injury reports got new
      // rows after the cached analysis was generated, and the cache happily
      // keeps serving the old numbers because nothing told it to refresh.
      // Each check is one indexed lookup — if ANY of the four source tables
      // has a row with a newer timestamp than the cached analysis, we
      // regenerate. Time-based TTL alone wouldn't catch this fast enough.
      // (Endemic before the freeze fix: 33 finished games in the last 14
      // days had MatchupAnalysis.generatedAt > game.date.) The matching
      // guard already exists in sportsbookLines.ts:1408 for line-locking;
      // just never propagated to the matchup-analysis path.
      if (cached && !needsRefresh) {
        const cutoff = cached.generatedAt;
        const teamIds = [game.homeTeam.id, game.awayTeam.id];
        const [newerLog, newerStats, newerElo, newerInjury] = await Promise.all([
          prisma.playerGameLog.findFirst({
            where: { player: { teamId: { in: teamIds } }, fetchedAt: { gt: cutoff } },
            select: { id: true },
          }),
          prisma.playerStats.findFirst({
            where: { player: { teamId: { in: teamIds } }, fetchedAt: { gt: cutoff } },
            select: { id: true },
          }),
          prisma.eloRating.findFirst({
            where: { teamId: { in: teamIds }, updatedAt: { gt: cutoff } },
            select: { id: true },
          }),
          prisma.injuryReport.findFirst({
            where: { player: { teamId: { in: teamIds } }, reportedAt: { gt: cutoff } },
            select: { id: true },
          }),
        ]);
        if (newerLog || newerStats || newerElo || newerInjury) needsRefresh = true;
      }
      if (cached && !needsRefresh) {
        const cachedModelProjection = cached.modelProjection ?? null;
        reviews?.matchup(game.homeTeam.abbreviation, game.awayTeam.abbreviation, game.date.toISOString(),
          cachedModelProjection, cached.playerProjections, cached.generatedAt.toISOString());
        const data = {
          ...cached,
          modelProjection: cachedModelProjection,
          game: gameMeta,
        };
        return remember({ data, cached: true }, +game.date);
      }
    }

    // Single-flight: dedupe concurrent regens for the same gameId.
    // If another request kicked off a regen for this gameId already,
    // we await the same promise instead of starting our own.
    let inFlight = matchupRegenInFlight.get(id) as
      | Promise<{
          data: Record<string, unknown>;
          cached: boolean;
        }>
      | undefined;
    if (!inFlight) {
      // Watchdog timer racing the regen body. Resolves to a rejection
      // after MATCHUP_REGEN_TIMEOUT_MS so a hung upstream call can't
      // permanently lock the in-flight slot.
      const controller = new AbortController();
      let timeoutHandle: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          // Promise.race alone leaves the abandoned worker running. Prevent
          // it from saving old projections after a retry has already won.
          const error = Object.assign(new Error("Matchup refresh timed out. Please try again."), { statusCode: 503 });
          controller.abort(error);
          reject(error);
        }, MATCHUP_REGEN_TIMEOUT_MS);
      });
      const work = (async () => {
        if (hasTipped(game)) throw Object.assign(new Error(noForecast), { statusCode: 404 });
        const publication = forecastPublication(prisma, id, +game.date, controller.signal);
        const report = await analyzeMatchup(prisma, id, { signal: controller.signal, stage: publication.stage });
        controller.signal.throwIfAborted();
        if (hasTipped(game)) throw Object.assign(new Error(noForecast), { statusCode: 404 });
        const fields = analysisFields(report);
        const saved = await publication.save(async tx => {
          try {
            return cached
              ? await tx.matchupAnalysis.update({
                  where: { gameId: id, generatedAt: cached.generatedAt },
                  data: { generatedAt: new Date(), ...fields },
                })
              : await tx.matchupAnalysis.create({ data: { gameId: id, ...fields } });
          } catch (error) {
            // The worker can publish a newer analysis while this request
            // computes. A losing request must not write any training data.
            if (["P2002", "P2025"].includes((error as { code?: string }).code ?? "")) {
              throw Object.assign(new Error("Forecast updated during refresh. Please retry."), { statusCode: 409 });
            }
            throw error;
          }
        });
        if (!saved) throw Object.assign(new Error(noForecast), { statusCode: 404 });
        clearGameCaches();
        controller.signal.throwIfAborted();
        reviews?.matchup(game.homeTeam.abbreviation, game.awayTeam.abbreviation, game.date.toISOString(),
          report.modelProjection, report.playerProjections, saved.generatedAt.toISOString());
        version = generation;
        remember({ data: { ...saved, modelProjection: report.modelProjection, game: gameMeta }, cached: true }, +game.date);
        return {
          data: { ...saved, report, modelProjection: report.modelProjection, game: gameMeta },
          cached: false,
        };
      })();
      inFlight = Promise.race([work, timeoutPromise]).finally(() => {
        // Clear watchdog and the in-flight slot whether the regen
        // resolved, rejected, OR timed out — so the next request
        // creates a fresh promise instead of inheriting a dead one.
        if (timeoutHandle) clearTimeout(timeoutHandle);
        matchupRegenInFlight.delete(id);
      });
      matchupRegenInFlight.set(id, inFlight);
    }
    return inFlight;
  });

  // GET /api/games/calibration — model accuracy stats over recent reconciled
  // games. Used by the frontend "Model Accuracy" panel to show how the
  // predictions are calibrating themselves. Note: this MUST be registered
  // before /:id/* routes or Fastify will treat "calibration" as an :id.
  app.get("/calibration", async () => {
    const summary = await getCalibrationSummary(prisma);
    return { data: summary };
  });

  // GET /api/games/source-accuracy — per-source hit rate leaderboard.
  // Walks every reconciled expert pick, groups by source, and returns
  // raw + Bayesian-shrunk hit rates plus the multiplier each source
  // currently contributes to Best Bets scoring. Cold-start sources
  // (no graded picks yet) sit at neutral weight 1.0; sources with a
  // demonstrated track record float toward [0.5, 1.5]. Public route —
  // useful as a transparency view of which experts the system is
  // currently trusting.
  app.get("/source-accuracy", async () => {
    const data = await getSourceAccuracy(prisma);
    return { data };
  });

  // GET /api/games/best-bets/diag — debug view showing every strong-edge
  // pick across the slate and why each was/wasn't included. Helpful when
  // the curated list is empty and you want to see what's getting filtered.
  app.get("/best-bets/diag", async () => {
    const STRONG_EDGE: Record<string, number> = {
      points: 4,
      rebounds: 1.6,
      assists: 1.6,
      threes: 0.9,
      pra: 4.5,
    };
    const upcoming = await prisma.game.findMany({
      where: {
        date: {
          gte: new Date(Date.now() - 6 * 3600 * 1000),
          lt: new Date(Date.now() + 30 * 3600 * 1000),
        },
        homeScore: null,
      },
      include: {
        homeTeam: true,
        awayTeam: true,
        matchupAnalyses: { take: 1 },
      },
    });
    const diag: Array<Record<string, unknown>> = [];
    for (const game of upcoming) {
      const a = game.matchupAnalyses[0];
      if (!a || !forecastMatchesTip(a, game)) continue;
      const players = (a.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
      for (const p of players) {
        const stats = Array.isArray(p.projections)
          ? (p.projections as Array<Record<string, unknown>>)
          : [];
        for (const sp of stats) {
          const stat = typeof sp.stat === "string" ? sp.stat : null;
          if (!stat || !STRONG_EDGE[stat]) continue;
          const mid = typeof sp.mid === "number" ? sp.mid : null;
          const bl = sp.bookLine as { value?: unknown } | null;
          if (!bl || typeof bl.value !== "number" || mid == null) continue;
          const edge = mid - bl.value;
          if (Math.abs(edge) < STRONG_EDGE[stat]) continue;
          diag.push({
            game: `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`,
            player: p.name,
            stat,
            mid,
            line: bl.value,
            edge,
            marketSignal: sp.marketSignal,
          });
        }
      }
    }
    return { data: diag };
  });

  // Read the current CT slate. Provisional boards are refreshed by
  // the snapshot service, while already-started picks stay frozen.
  app.get("/best-bets", async (_req, reply) => {
    const day = slateDateCT();
    if (bestBoard?.day === day && bestBoard.expiresAt > Date.now()) {
      reply.header("Cache-Control", "public, max-age=30");
      reviews?.best(bestBoard.payload);
      void accuracy?.recordSpreads(bestBoard.payload.gameBets);
      return bestBoard.payload;
    }
    const version = generation;
    const snap = await withRetry(() =>
      getOrComputeSnapshot(prisma, { logger: app.log }),
    );
    if (snap.cached) {
      reply.header("Cache-Control", "public, max-age=60");
    } else {
      reply.header("Cache-Control", "no-store");
    }
    const board = await currentBoard(prisma, snap);
    if (version !== generation || snap.slateDate !== slateDateCT() || (snap.expiresAt ?? Infinity) <= Date.now()) {
      return reply.code(503).header("Cache-Control", "no-store").send({ message: "The board is refreshing. Try again shortly." });
    }
    const payload = {
      ...board,
      _source: snap.source,
      _cached: snap.cached,
      _slateDate: snap.slateDate,
      _schemaMissing: snap.schemaMissing,
    };
    if (version === generation && !snap.schemaMissing && snap.slateDate === day) {
      // Never mask expiry of the underlying provisional snapshot.
      const now = Date.now();
      const tips = [...board.data, ...board.gameBets].map(b => Date.parse(b.gameDate)).filter(t => t > now);
      const expiresAt = Math.min(snap.expiresAt ?? Infinity, now + 2 * 60_000, ...tips);
      bestBoard = { day, expiresAt, payload: { ...payload, _cached: true } };
    }
    reviews?.best(payload);
    void accuracy?.recordSpreads(payload.gameBets);
    return payload;
  });

  // GET /api/games/:id/lines — fetch live sportsbook lines (PrizePicks for
  // player props, OddsAPI for spread/total/h2h if ODDS_API_KEY is set).
  // Provider rate limits are enforced below the response cache.
  app.get("/:id/lines", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { refresh } = req.query as { refresh?: string };
    const cached = linesCache.get(id);
    if (!refresh && cached && Date.now() < cached.expiresAt) {
      return { data: cached.data, cached: true };
    }
    const version = generation;
    const data = await getLinesForGame(id);
    const hasMarket = data && (data.spread.length || data.h2h.length || data.total.length ||
      Object.values(data.playerProps).some(lines => lines.length));
    if (hasMarket) {
      const now = Date.now();
      const tip = data.tip ? Date.parse(data.tip) : NaN;
      if (version === generation && tip > now) {
        linesCache.set(id, { expiresAt: Math.min(tip, now + LINES_TTL_MS), data });
      }
      return { data, cached: false };
    }
    // Empty results must not mask provider recovery.
    reply.header("Cache-Control", "no-store");
    if (data?.errors.length) {
      if (cached && Date.now() < cached.expiresAt) return { data: cached.data, cached: true, stale: true };
      return reply.code(503).send({ error: "Current lines unavailable." });
    }
    return { data, cached: false };
  });

  async function fetchSlate(start: Date, end: Date, take: number) {
    return prisma.game.findMany({
      where: { date: { gte: start, lt: end } },
      orderBy: { date: "asc" },
      take,
      include: {
        homeTeam: { select: { id: true, name: true, abbreviation: true } },
        awayTeam: { select: { id: true, name: true, abbreviation: true } },
        // Leave the large per-player and model JSON for the detail page.
        matchupAnalyses: {
          orderBy: { generatedAt: "desc" },
          take: 1,
          select: {
            generatedAt: true,
            homeMismatchScore: true,
            awayMismatchScore: true,
            summary: true,
          },
        },
      },
    });
  }
}

// Drop playoff "if necessary" games whose series has already ended. We
// look at the last 30 days of completed PLAYOFF games between each
// unplayed matchup's two teams — if either team already has 4 wins, the
// series is over and the schedule entry won't be played. Returns the
// filtered list in the original order; played games (with scores) always
// pass through untouched so the day's recap doesn't lose anything.
//
// CRITICAL: only count games whose externalId marks them as playoffs
// (NBA's internal `00X` codes the game type — `004` = playoffs, `002` =
// regular season). Without this filter, a regular-season head-to-head
// from earlier in the same calendar window gets counted as a series win
// and prematurely closes a live playoff series — that bug was masking
// the actual ORL @ DET Game 5 from the upcoming list when the regular-
// season meeting added a phantom "4th win" for the leading side.
// Wrapper that supplies the prisma client so existing callers in this
// file don't need to thread it through. The actual logic lives in
// `services/playoffSeries.ts` so best-bets / matchup / etc. can share.
async function filterClosedPlayoffSeries<
  T extends {
    id: string;
    homeScore: number | null;
    awayScore: number | null;
    homeTeamId: string;
    awayTeamId: string;
    externalId: string;
  },
>(rows: T[]): Promise<T[]> {
  return filterClosedPlayoffSeriesShared(prisma, rows);
}

// Build a clean ~200-char preview from the cached markdown summary. The
// raw text starts with `## Game Script` (or whichever section is first
// after the Bottom-Line filter), so naively slicing leaves the literal
// `## ` heading visible on the dashboard cards. We strip ATX headings and
// the markdown bold/italic markers, collapse whitespace, then take the
// first paragraph or so.
function previewFromSummary(summary: string | null | undefined): string | undefined {
  if (!summary) return undefined;
  const cleaned = summary
    .replace(/^#{1,6}\s+[^\n]*\n?/gm, "") // strip whole-line ATX headings
    .replace(/\*\*([^*\n]+)\*\*/g, "$1") // unwrap **bold**
    .replace(/\*([^*\n]+)\*/g, "$1") // unwrap *italic*
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

// Compute [start, end) of "today in US/Central" as UTC Date objects.
// CT is UTC-5 (CST) or UTC-6 (CDT) — derive the offset from Intl so
// DST transitions are handled correctly. Games store actual tip
// timestamps, so the window must reflect true CT midnight boundaries.
// Function name kept as `easternDayWindow` for backwards compatibility
// with existing call sites; the underlying timezone is now Central.
function easternDayWindow(now: Date): { dayStart: Date; dayEnd: Date } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now); // e.g. "2026-04-19"
  // Look up each midnight independently. UTC midnight precedes the
  // Central DST transition, even when today's tip is after it.
  const midnight = new Date(`${parts}T00:00:00Z`).getTime();
  const centralMidnight = (utc: number) => new Date(utc - etOffsetMinutes(new Date(utc)) * 60_000);
  return { dayStart: centralMidnight(midnight), dayEnd: centralMidnight(midnight + 86_400_000) };
}

// Returns CT's offset from UTC in minutes, signed (negative). -300 in
// CDT, -360 in CST. Uses `timeZoneName: "shortOffset"` which renders
// e.g. "GMT-5" for CT-current-date. Name kept for back-compat.
function etOffsetMinutes(at: Date): number {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    timeZoneName: "shortOffset",
  }).format(at);
  const m = s.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return -300; // fallback: CDT
  const sign = m[1] === "+" ? 1 : -1;
  const hours = parseInt(m[2], 10);
  const mins = m[3] ? parseInt(m[3], 10) : 0;
  return sign * (hours * 60 + mins);
}
