import { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import prisma, { withRetry } from "../db";
import { analyzeMatchup, refreshSavedBookLines } from "../services/analytics/matchupAnalyzer";
import { fetchUnderdogNba, getLinesForGame } from "../services/lines/sportsbookLines";
import { getCalibrationSummary } from "../services/analytics/calibration";
import { getSourceAccuracy } from "../services/consensus/expertSourceAccuracy";
import { getOrComputeSnapshot } from "../services/bestBets/bestBetsSnapshot";
import {
  filterClosedPlayoffSeries as filterClosedPlayoffSeriesShared,
  computeSeriesContexts,
} from "../services/playoffSeries";
import { prewarmGameAnalysisCache } from "./picks";

// In-memory cache for sportsbook lines. OddsAPI's free tier is 500
// credits/month and EACH call costs 3 credits (markets × regions),
// so a 90s TTL would burn through the budget in 12 hours. 6h TTL
// keeps us at ~120 credits/month — well under quota — and game-level
// spread/total values rarely move enough intra-day to matter for
// projection use. The matchup endpoint also exposes a `?refresh=1`
// param if you specifically need a fresh pull.
const linesCache = new Map<string, { fetchedAt: number; data: unknown }>();
const LINES_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// /upcoming response cache (May 2026 perf audit). The slate +
// matchupAnalyses join is stable for ~30s — game-state, scores, and
// mismatch flags don't change second-to-second. Caching collapses
// warm /upcoming from ~1.1s to ~50ms on repeat hits.
// Keyed by `${dayStart.toISOString()}::${take}` so different windows
// don't collide. Cleared by a 30s TTL plus an explicit-bust hook
// callable from elsewhere if scores ingest mid-window.
const upcomingCache = new Map<string, { fetchedAt: number; payload: unknown }>();
const UPCOMING_CACHE_TTL_MS = 30_000;

// Prewarm guard: don't redundantly analyze the same game multiple times
// in the same minute. analyzeMatchup is heavy (multiple Prisma queries
// + compute), so even fire-and-forget calls add load if the upcoming
// endpoint gets hit repeatedly. Track per-gameId last-prewarm timestamp.
const prewarmInFlight = new Map<string, number>();
const PREWARM_DEDUPE_MS = 60_000;
// Global guardrail: avoid overlapping full-slate prewarm sweeps.
// Repeated /upcoming hits can otherwise stack multiple worker pools and
// create DB/CPU contention that hurts interactive matchup requests.
const PREWARM_SWEEP_COOLDOWN_MS = 120_000;
let prewarmSweepLastStartedAt = 0;
let prewarmSweepWorkersActive = 0;
// Concurrency cap for fan-out — analyzing 12 games in parallel would
// CPU-spike. 2 at a time keeps the pipeline responsive while finishing
// a typical 6-game slate in ~30s.
const PREWARM_CONCURRENCY = 2;
// Same projectionVersion check the cached-read path uses. When the
// version constant bumps in matchupAnalyzer.ts, all cached rows
// auto-prewarm to the new version on next slate load.
const CURRENT_PROJECTION_VERSION = "v31";

// Fire-and-forget prewarm: for each upcoming game without a fresh
// cached analysis, run analyzeMatchup in the background so when the
// user clicks the card, the modelProjection + player picks are
// already in the DB. Returns immediately; analyses complete on a
// worker pool with cap PREWARM_CONCURRENCY.
async function prewarmMatchupAnalyses(
  rows: Array<{
    id: string;
    homeScore: number | null;
    awayScore: number | null;
    matchupAnalyses: Array<{
      generatedAt: Date;
      playerProjections: unknown;
      modelProjection: unknown;
    }>;
  }>,
): Promise<void> {
  // Filter to games that need analysis: unfinished AND (no analysis
  // OR cached row is missing modelProjection OR projection version
  // is stale).
  const candidates: string[] = [];
  const now = Date.now();
  for (const g of rows) {
    if (g.homeScore !== null && g.awayScore !== null) continue; // already played
    const cached = g.matchupAnalyses[0];
    let needsAnalyze = false;
    if (!cached) {
      needsAnalyze = true;
    } else if (!cached.modelProjection) {
      // The new modelProjection column we just added — old rows have
      // null here and need to regenerate.
      needsAnalyze = true;
    } else {
      const projList = Array.isArray(cached.playerProjections)
        ? (cached.playerProjections as Array<Record<string, unknown>>)
        : [];
      if (
        projList.length === 0 ||
        projList.some((p) => p.projectionVersion !== CURRENT_PROJECTION_VERSION)
      ) {
        needsAnalyze = true;
      }
    }
    if (!needsAnalyze) continue;
    // Dedupe: don't re-trigger if we already prewarmed this gameId
    // in the last 60s.
    const lastWarm = prewarmInFlight.get(g.id);
    if (lastWarm && now - lastWarm < PREWARM_DEDUPE_MS) continue;
    candidates.push(g.id);
    prewarmInFlight.set(g.id, now);
  }
  if (candidates.length === 0) return;
  const nowMs = Date.now();
  if (prewarmSweepWorkersActive > 0) return;
  if (nowMs - prewarmSweepLastStartedAt < PREWARM_SWEEP_COOLDOWN_MS) return;
  prewarmSweepLastStartedAt = nowMs;
  // Worker pool: pull from candidates with cap PREWARM_CONCURRENCY.
  const queue = [...candidates];
  const runOne = async (): Promise<void> => {
    prewarmSweepWorkersActive++;
    try {
      while (queue.length > 0) {
        const gameId = queue.shift();
        if (!gameId) return;
        try {
          const report = await analyzeMatchup(prisma, gameId);
          const toJson = (v: unknown): Prisma.InputJsonValue =>
            v as unknown as Prisma.InputJsonValue;
          await prisma.matchupAnalysis.upsert({
            where: { gameId },
            create: {
              gameId,
              homeMismatchScore: report.homeMismatchScore,
              awayMismatchScore: report.awayMismatchScore,
              homeOffenseTendencies: toJson(report.homeTendencies.offense),
              awayOffenseTendencies: toJson(report.awayTendencies.offense),
              homeDefenseTendencies: toJson(report.homeTendencies.defense),
              awayDefenseTendencies: toJson(report.awayTendencies.defense),
              injuryAdjustedNotes: report.injuryAdjustedNotes,
              summary: report.summary,
              playerProjections: toJson(report.playerProjections),
              modelProjection: toJson(report.modelProjection),
            },
            update: {
              homeMismatchScore: report.homeMismatchScore,
              awayMismatchScore: report.awayMismatchScore,
              homeOffenseTendencies: toJson(report.homeTendencies.offense),
              awayOffenseTendencies: toJson(report.awayTendencies.offense),
              homeDefenseTendencies: toJson(report.homeTendencies.defense),
              awayDefenseTendencies: toJson(report.awayTendencies.defense),
              injuryAdjustedNotes: report.injuryAdjustedNotes,
              summary: report.summary,
              playerProjections: toJson(report.playerProjections),
              modelProjection: toJson(report.modelProjection),
            },
          });
          // eslint-disable-next-line no-console
          console.log(`[prewarm] analyzed ${gameId} in background`);
          // Cascade: now that the matchupAnalysis row is upserted with
          // fresh playerProjections, pre-build the long-form analysis
          // text for each top-edge pick so the dropdown loads instantly
          // when the user clicks it. Force=true so we regenerate
          // against the new projection numbers rather than serving any
          // stale cached prose. Fire-and-forget; failures are logged.
          void prewarmGameAnalysisCache(gameId, { force: true })
            .then((r) =>
              // eslint-disable-next-line no-console
              console.log(
                `[prewarm-analysis] ${gameId}: warmed ${r.warmed}/${r.scanned} (skipped ${r.skipped})`,
              ),
            )
            .catch((e) => {
              // eslint-disable-next-line no-console
              console.warn(
                `[prewarm-analysis] ${gameId} failed:`,
                (e as Error).message,
              );
            });
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn(`[prewarm] ${gameId} failed:`, (e as Error).message);
        }
      }
    } finally {
      prewarmSweepWorkersActive = Math.max(0, prewarmSweepWorkersActive - 1);
    }
  };
  // Spawn N workers but DON'T await — fire-and-forget for the caller.
  for (let i = 0; i < PREWARM_CONCURRENCY; i++) {
    void runOne();
  }
}

export async function gamesRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/games/upcoming — today's slate: every game on the current US
  // Eastern calendar date, whether already played, live, or upcoming. Shows
  // the score when finished so users can glance at the day's results +
  // tonight's remaining tipoffs in one list. At ET midnight the window rolls
  // over to the next day. If today's slate is empty (off-days, all-star break),
  // falls back to the next day that has games scheduled.
  app.get("/upcoming", async (req, reply) => {
    const { limit } = req.query as { limit?: string };
    const take = Math.min(parseInt(limit ?? "30", 10), 100);

    // NBA schedule stores gameDateEst at midnight UTC of the game's US
    // calendar date. Compute "today in US/Eastern" as a UTC midnight stamp
    // so we can compare directly with stored game dates.
    const { dayStart, dayEnd } = easternDayWindow(new Date());

    // 30s response cache (May 2026 perf audit). Slate + matchupAnalyses
    // join is stable on this timescale — scores/mismatch flags don't
    // change second-to-second. First hit pays the ~1.1s query cost,
    // subsequent hits within 30s return in ~5ms. Also sets the
    // Cache-Control header so any reverse proxy / CDN can also cache.
    const cacheKey = `${dayStart.toISOString()}::${take}`;
    const cached = upcomingCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < UPCOMING_CACHE_TTL_MS) {
      reply.header("Cache-Control", "public, max-age=30");
      return cached.payload;
    }

    // Wrap the slate fetches in withRetry to handle Neon serverless
    // cold-start P1001 errors. The first request after a 5-min idle
    // hits a suspended compute; without retry, the user gets a 500.
    let rows = await withRetry(() => fetchSlate(dayStart, dayEnd, take));
    let windowStart = dayStart;
    let windowEnd = dayEnd;

    // Fallback: nothing scheduled today → walk forward up to 7 days looking
    // for the next non-empty slate.
    if (rows.length === 0) {
      for (let i = 1; i <= 7; i++) {
        const nextStart = new Date(dayStart.getTime() + i * 86400000);
        const nextEnd = new Date(nextStart.getTime() + 86400000);
        rows = await withRetry(() => fetchSlate(nextStart, nextEnd, take));
        if (rows.length > 0) {
          windowStart = nextStart;
          windowEnd = nextEnd;
          break;
        }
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

    // Pre-warm the Underdog slate cache. May 2026 perf audit dropped
    // `forceRefresh: true` — the 60s positive cache is plenty fresh
    // for prewarm seeding, and force-refresh caused a 5-users-in-30s
    // refresh storm to fire 5 sequential 8-second Underdog roundtrips
    // (the in-flight coalescer only catches simultaneous calls).
    void fetchUnderdogNba().catch(() => {
      // Pre-warm is best-effort — analyze still falls back to
      // previously-saved bookLines if Underdog is down.
    });

    // Pre-warm full matchup analyses for every unfinished game on
    // tonight's slate. Without this, the user has to click into each
    // game card and wait ~5-10s for analyzeMatchup to run before they
    // see the predicted score / player picks. Now they get warmed in
    // the background as soon as the upcoming page loads — by the time
    // the user clicks a card, the cache is already populated.
    void prewarmMatchupAnalyses(rows).catch(() => {
      // Best-effort — a failure to pre-warm doesn't sink the upcoming
      // response.
    });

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
        isFinal: g.homeScore !== null && g.awayScore !== null,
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
    upcomingCache.set(cacheKey, { fetchedAt: Date.now(), payload });
    reply.header("Cache-Control", "public, max-age=30");
    return payload;
  });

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
  app.get("/:id/matchup", async (req) => {
    const { id } = req.params as { id: string };
    const { refresh } = req.query as { refresh?: string };

    // Always load game metadata — cheap, and the frontend needs it for the
    // header even when the cached analysis is returned. Wrapped in
    // withRetry to absorb Neon cold-start P1001s.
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
          isFinal: game.homeScore !== null && game.awayScore !== null,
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
    const tipped =
      game != null &&
      (game.homeScore != null ||
        game.awayScore != null ||
        game.date.getTime() <= Date.now());

    if (!refresh || tipped) {
      const cached = await prisma.matchupAnalysis.findUnique({ where: { gameId: id } });
      const cachedProjectionList = Array.isArray(cached?.playerProjections)
        ? (cached?.playerProjections as Array<Record<string, unknown>>)
        : [];
      // Bump the version constant in matchupAnalyzer.ts when prose/prompt/
      // template wording changes. Any cached row whose projectionVersion
      // doesn't match the current one auto-refreshes on next view —
      // EXCEPT when the game has tipped (frozen by the guard above).
      const CURRENT_PROJECTION_VERSION = "v31";
      let needsRefresh =
        !tipped &&
        (!cached ||
          cachedProjectionList.some(
            (entry) =>
              entry.projectionVersion !== CURRENT_PROJECTION_VERSION ||
              typeof entry.baselinePpg !== "number" ||
              typeof entry.ppgLast10 !== "number",
          ));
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
      if (cached && !needsRefresh && game && !tipped) {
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
        // PERFORMANCE FIX (May 2026): refreshSavedBookLines used to be
        // awaited inline here. It calls Underdog's API on every cached
        // read, which can take 2-8s during rate-limit windows and was
        // the dominant factor in matchup-tab "10+ second loads, often
        // timing out". The book-line refresh is best-effort book
        // freshness — it improves the NEXT load, not this one. Fire
        // and forget so the user gets the cached payload back in
        // <100ms. Same pattern the prewarm hook uses below.
        //
        // Trade-off: the user sees the previously-saved bookLines on
        // this read instead of the fresh ones. Acceptable because
        // (a) the saved lines are at most ~60s stale (refreshSaved
        // runs on every cached read AND on a server-side scheduler
        // tick), (b) for post-tip games the lines are intentionally
        // frozen at the pregame snapshot anyway, and (c) the just-
        // shipped Underdog stale-while-error cache means even a
        // failed refresh keeps the saved values intact.
        void refreshSavedBookLines(prisma, id).catch(() => {
          /* best-effort; failure here just leaves saved lines alone */
        });
        // Hoist the cached modelProjection (JSON) up to a top-level
        // field on the response so the frontend can render the
        // predicted score/spread/win-prob from cached reads — fresh
        // generations were already including this, but cached reads
        // weren't, which is why "today's TOR@CLE" showed no score.
        const cachedModelProjection = cached.modelProjection ?? null;
        const data = {
          ...cached,
          modelProjection: cachedModelProjection,
          game: gameMeta,
        };
        // Soft prewarm on cached reads. The helper's per-pick
        // readFreshCache short-circuits any already-warmed pick, so
        // when most of the slate is already warm this fans out to
        // ~zero Gemini calls. The first time a user opens this
        // game's matchup page after server restart it'll seed the
        // analysis cache for the visible top edges.
        void prewarmGameAnalysisCache(id, { force: false })
          .then((r) => {
            if (r.warmed > 0) {
              // eslint-disable-next-line no-console
              console.log(
                `[prewarm-analysis] ${id} (cached read): warmed ${r.warmed}/${r.scanned} (skipped ${r.skipped})`,
              );
            }
          })
          .catch(() => {
            /* best-effort */
          });
        return { data, cached: true };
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
      let timeoutHandle: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () =>
            reject(
              new Error(
                `matchup regen for ${id} exceeded ${MATCHUP_REGEN_TIMEOUT_MS}ms — aborting in-flight slot`,
              ),
            ),
          MATCHUP_REGEN_TIMEOUT_MS,
        );
      });
      const work = (async () => {
        const report = await analyzeMatchup(prisma, id);
        const toJson = (v: unknown): Prisma.InputJsonValue =>
          v as unknown as Prisma.InputJsonValue;
        const saved = await prisma.matchupAnalysis.upsert({
          where: { gameId: id },
          create: {
            gameId: id,
            homeMismatchScore: report.homeMismatchScore,
            awayMismatchScore: report.awayMismatchScore,
            homeOffenseTendencies: toJson(report.homeTendencies.offense),
            awayOffenseTendencies: toJson(report.awayTendencies.offense),
            homeDefenseTendencies: toJson(report.homeTendencies.defense),
            awayDefenseTendencies: toJson(report.awayTendencies.defense),
            injuryAdjustedNotes: report.injuryAdjustedNotes,
            summary: report.summary,
            playerProjections: toJson(report.playerProjections),
            modelProjection: toJson(report.modelProjection),
          },
          update: {
            homeMismatchScore: report.homeMismatchScore,
            awayMismatchScore: report.awayMismatchScore,
            homeOffenseTendencies: toJson(report.homeTendencies.offense),
            awayOffenseTendencies: toJson(report.awayTendencies.offense),
            homeDefenseTendencies: toJson(report.homeTendencies.defense),
            awayDefenseTendencies: toJson(report.awayTendencies.defense),
            injuryAdjustedNotes: report.injuryAdjustedNotes,
            summary: report.summary,
            playerProjections: toJson(report.playerProjections),
            modelProjection: toJson(report.modelProjection),
          },
        });

        // Same cascade as the background prewarm path — kick off long-
        // form analysis pre-generation for the top edges in this game so
        // when the user opens any pick's dropdown, the prose is already
        // in cache. Fire-and-forget so the matchup endpoint still
        // returns immediately.
        void prewarmGameAnalysisCache(id, { force: true })
          .then((r) =>
            // eslint-disable-next-line no-console
            console.log(
              `[prewarm-analysis] ${id}: warmed ${r.warmed}/${r.scanned} (skipped ${r.skipped})`,
            ),
          )
          .catch((e) => {
            // eslint-disable-next-line no-console
            console.warn(
              `[prewarm-analysis] ${id} failed:`,
              (e as Error).message,
            );
          });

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
      if (!a) continue;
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

  // GET /api/games/best-bets — curated top picks across tonight's slate.
  // Reads from daily_best_bet_snapshots so repeated requests within the
  // same Central-time calendar day return the SAME picks (was a real
  // user-reported bug — picks shifted between page reloads because
  // computeBestBets ran on each request against shifting upstream
  // inputs). The 2pm CT email scheduler is the authoritative writer;
  // a missing snapshot triggers a route-side live compute + write.
  // See bestBetsSnapshot.ts for the full read/write contract.
  app.get("/best-bets", async (_req, reply) => {
    const snap = await withRetry(() =>
      getOrComputeSnapshot(prisma, { logger: app.log }),
    );
    // 5-minute browser cache when we served from the snapshot table —
    // the row won't change again today unless the scheduler or admin
    // overwrites it. No-store when we fell back to live compute so the
    // next request hits the route, sees the freshly-written row, and
    // upgrades to the cached path.
    if (snap.cached) {
      reply.header("Cache-Control", "public, max-age=300");
    } else {
      reply.header("Cache-Control", "no-store");
    }
    return {
      ...snap.result,
      _source: snap.source,
      _cached: snap.cached,
      _slateDate: snap.slateDate,
      _schemaMissing: snap.schemaMissing,
    };
  });

  // GET /api/games/:id/lines — fetch live sportsbook lines (PrizePicks for
  // player props, OddsAPI for spread/total/h2h if ODDS_API_KEY is set).
  // Cached for 6 hours to keep us under upstream rate limits and to
  // survive Underdog/PrizePicks outages (see stale-while-error path).
  app.get("/:id/lines", async (req) => {
    const { id } = req.params as { id: string };
    const { refresh } = req.query as { refresh?: string };
    const cached = linesCache.get(id);
    if (!refresh && cached && Date.now() - cached.fetchedAt < LINES_TTL_MS) {
      return { data: cached.data, cached: true };
    }
    const data = await getLinesForGame(id);
    // Stale-while-error: when the fresh fetch returns nothing useful
    // (Underdog rate-limited / down, all sources failed → empty
    // playerProps), prefer the last-good cached entry over caching
    // the empty result. Without this, an outage would flip every
    // game's cache to {} and the matchup page would show no player
    // props for hours even after upstream recovered.
    const hasPlayerProps =
      data &&
      typeof data === "object" &&
      "playerProps" in data &&
      Object.keys((data as { playerProps?: Record<string, unknown> }).playerProps ?? {}).length > 0;
    if (hasPlayerProps) {
      linesCache.set(id, { fetchedAt: Date.now(), data });
      return { data, cached: false };
    }
    if (cached) {
      return { data: cached.data, cached: true, stale: true };
    }
    // No prior cache to fall back on — return whatever the fresh fetch
    // produced (may have spread/total even with empty playerProps).
    if (data) linesCache.set(id, { fetchedAt: Date.now(), data });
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
        // Only the analysis fields the slate actually consumes: the
        // payload mapper reads the mismatch scores + summary, and
        // prewarmMatchupAnalyses reads generatedAt + playerProjections
        // + modelProjection for its staleness checks. The four
        // tendencies JSON blobs + injury notes are matchup-page
        // payload — pulling them here quadrupled the /upcoming row
        // size for data nothing on this route ever touched.
        matchupAnalyses: {
          orderBy: { generatedAt: "desc" },
          take: 1,
          select: {
            generatedAt: true,
            homeMismatchScore: true,
            awayMismatchScore: true,
            summary: true,
            playerProjections: true,
            modelProjection: true,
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
  const offsetMinutes = etOffsetMinutes(now);
  // CT midnight of `parts` as a UTC instant:
  //   if CT = UTC-5, local midnight = UTC 05:00 on the same date
  const dayStart = new Date(`${parts}T00:00:00Z`).getTime() - offsetMinutes * 60_000;
  const dayEnd = dayStart + 86_400_000;
  return { dayStart: new Date(dayStart), dayEnd: new Date(dayEnd) };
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
