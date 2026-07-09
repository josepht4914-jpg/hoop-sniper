// Background scheduler — keeps NBA data fresh on a few cadences. Gated by env:
//   INJURY_POLL_INTERVAL_MS (default 180_000 when any game is within 3hrs of tip,
//                            otherwise 1_800_000; 0 disables)
//   ELO_REFRESH_INTERVAL_MS (default 3_600_000 = 1h; 0 disables). Also runs
//                            once on startup so fresh restarts don't wait.
// Overlapping runs are skipped via in-flight flags.

import { PrismaClient } from "@prisma/client";
import { withRetry } from "../db";
import { ingestNbaInjuries } from "./ingest/nbaInjuries";
import { ingestNbaSchedule } from "./ingest/nbaStats";
import { backfillMissingPlayByPlay } from "./ingest/nbaPlayByPlay";
import { runEloBackfill } from "./analytics/eloEngine";
import { reconcilePredictions } from "./analytics/calibration";
import { reconcilePlayerPropPredictions } from "./analytics/playerPropCalibration";
import { ingestNbaAdvancedStats } from "./ingest/nbaAdvancedStats";
import { ingestNbaPlayerStats } from "./ingest/nbaPlayerStats";
import { ingestPlayerGameLogs } from "./ingest/nbaPlayerGameLogs";
import { ingestPlayerDefenderMatchups } from "./ingest/nbaPlayerMatchups";
import { ingestNbaGameOfficials } from "./ingest/nbaGameOfficials";
import { recomputeTeamScheduleContext } from "./analytics/scheduleContext";
import { refreshImpactValuesFromBpm } from "./ingest/nbaAdvancedPlayerStats";
import { ingestNbaRosters } from "./ingest/nbaRosters";
import { startExpertConsensusScheduler } from "./consensus/expertConsensusScheduler";
import { ingestStatsProjections } from "./ingest/statsProjections";

type Cancel = () => void;

// Roster refresh cadence — 12h. Module-scope so the timestamp persists
// across cron ticks for the lifetime of the process.
const ROSTER_REFRESH_MS = 12 * 60 * 60 * 1000;
let lastRosterSync = 0;

// BPM-driven impactValue refresh cadence — once per week. BPM is a
// season-aggregate stat that doesn't move much within 7 days; weekly
// is plenty fresh for late-season role tightening / playoff rotation
// changes. Runs separately from the hourly elo tick so a transient
// BBR scrape failure doesn't delay any other scheduler work.
const IMPACT_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
let lastImpactSync = 0;

export interface SchedulerState {
  cancel: () => void;
  flags: {
    injuryInFlight: boolean;
    eloInFlight: boolean;
    eloInFlightSince: number;
    // Generation token (M4 audit fix): incremented every time a NEW
    // refreshElo run takes the lock. The owning run captures its
    // generation at entry and only clears `eloInFlight=false` in its
    // finally block if the generation still matches. This prevents
    // the failure mode where:
    //   1. Run A wedges (eloInFlight=true, gen=1)
    //   2. Watchdog trips, run B starts (gen=2)
    //   3. A finally-eventually runs and CLEARS the flag while B is alive
    //   4. Run C sees flag=false, proceeds → 3 concurrent refreshElos
    eloInFlightGen: number;
    // H1 audit fix: scoreFastPoll has its own re-entrancy guard. The
    // post-final ELO catch-up sweep inside scoreFastPoll can take 30-90s
    // (runEloBackfill on a backlog), and the 5-min interval ticks would
    // collide while the first was still inside the sweep — concurrent
    // `prisma.matchupAnalysis.deleteMany` invalidating MA rows the user
    // had just regenerated. Match the same generation-token pattern
    // as eloInFlight.
    scoreFastInFlight: boolean;
    scoreFastInFlightSince: number;
    scoreFastInFlightGen: number;
  };
}

// Watchdog: how long can the heavy `refreshElo` run before we treat
// `flags.eloInFlight` as wedged? `refreshElo` chains ~14 sequential
// awaits across NBA CDN + BBR scrapes + Prisma writes. A healthy run
// lands in 30–90s. If it goes past EH_WATCHDOG_MS, either an endpoint
// is hanging (NBA-side) or something deadlocked. Either way we can't
// let `scoreFastPoll` short-circuit indefinitely on a stuck flag —
// that's exactly how 5/6 SAS-MIN slipped through with homeScore=null.
const ELO_WATCHDOG_MS = 10 * 60_000;
// Watchdog for scoreFastPoll. The post-final catch-up sweep is bounded
// by runEloBackfill (~30-90s) + a few hundred ms of MA invalidation.
// 4 minutes is generous — anything past that is wedged.
const SCORE_FAST_WATCHDOG_MS = 4 * 60_000;
function eloLockHeld(flags: { eloInFlight: boolean; eloInFlightSince: number }): boolean {
  if (!flags.eloInFlight) return false;
  if (Date.now() - flags.eloInFlightSince > ELO_WATCHDOG_MS) return false;
  return true;
}
function scoreFastLockHeld(flags: {
  scoreFastInFlight: boolean;
  scoreFastInFlightSince: number;
}): boolean {
  if (!flags.scoreFastInFlight) return false;
  if (Date.now() - flags.scoreFastInFlightSince > SCORE_FAST_WATCHDOG_MS) return false;
  return true;
}

export function startScheduler(
  prisma: PrismaClient,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): SchedulerState {
  const flags = {
    injuryInFlight: false,
    eloInFlight: false,
    eloInFlightSince: 0,
    eloInFlightGen: 0,
    scoreFastInFlight: false,
    scoreFastInFlightSince: 0,
    scoreFastInFlightGen: 0,
  };
  const cancels: Cancel[] = [];

  const injuryMs = num(process.env.INJURY_POLL_INTERVAL_MS, 180_000);
  // Default: hourly. Each run is one JSON fetch from NBA CDN + one O(games)
  // ELO pass, so the load is trivial and 1h means new finals appear within
  // ~60 min of the final horn at worst.
  const eloMs = num(process.env.ELO_REFRESH_INTERVAL_MS, 3_600_000);

  if (injuryMs > 0) {
    // Frequency adapts: when any game is within 3hrs of tip, poll at the
    // configured interval (default 3min) so we catch inactive-list drops at
    // T-30. Otherwise poll once every 30 minutes to keep the feed fresh
    // without hammering ESPN.
    let idleCounter = 0;
    const IDLE_SKIP = Math.max(1, Math.floor(1_800_000 / injuryMs));
    const h = setInterval(async () => {
      if (flags.injuryInFlight) return;
      // This await sits OUTSIDE the try below — a persistent DB error
      // here would surface as an unhandled rejection from the interval
      // callback and can take the whole process down. Fail closed to
      // the idle cadence instead: the ingest still runs every
      // IDLE_SKIP ticks and its own errors are caught below.
      const gameSoon = await anyGameWithinHours(prisma, 3).catch(() => false);
      if (!gameSoon) {
        idleCounter++;
        if (idleCounter < IDLE_SKIP) return;
      }
      idleCounter = 0;
      flags.injuryInFlight = true;
      try {
        const r = await ingestNbaInjuries();
        logger?.info({ scheduler: "injuries", ...r });
      } catch (err) {
        logger?.error({ scheduler: "injuries", err: (err as Error).message });
      } finally {
        flags.injuryInFlight = false;
      }
    }, injuryMs);
    cancels.push(() => clearInterval(h));
  }

  // STARTUP RECOVERY SWEEP (May 2026 audit) — addresses the symptom
  // where games finalizing during a worker-hibernation window never
  // got ingested, because all in-process timers freeze when Azure App
  // Service hibernates a worker and only resume after the next request
  // wakes the worker.
  //
  // On every worker boot, we run a wider-window catch-up with a 14-day
  // data window for player game logs and defender matchups. Idempotent
  // — only writes rows that don't exist. Cheap on the warm path
  // (~5-10s when there's no backlog).
  //
  // Schedule + ELO are deliberately NOT duplicated here (July 2026
  // audit): refreshElo's own startup run and scoreFastPoll's first
  // tick already cover both, under the eloInFlight/scoreFastInFlight
  // locks. This sweep used to fire an extra runEloBackfill with no
  // lock at all, racing those writers' delete+rewrite window — two
  // concurrent full-ELO rebuilds interleaving deleteMany with the
  // other's createMany. What survives is the one thing the hourly
  // cron's short window can't self-heal: the wide 14-day game-log +
  // matchup backfill.
  //
  // This runs ONCE per worker lifetime, on top of (not replacing) the
  // hourly cron. Belt + suspenders.
  void (async () => {
    try {
      logger?.info?.({ scheduler: "startupRecovery", action: "begin" });
      const t0 = Date.now();
      const since = new Date(Date.now() - 14 * 86_400_000);
      const logs = await ingestPlayerGameLogs({ dateFrom: since }).catch((err) => ({
        error: (err as Error).message,
      }));
      const matchups = await ingestPlayerDefenderMatchups({ dateFrom: since }).catch((err) => ({
        error: (err as Error).message,
      }));
      logger?.info?.({
        scheduler: "startupRecovery",
        action: "done",
        durationMs: Date.now() - t0,
        gameLogs: logs,
        matchups,
      });
    } catch (err) {
      logger?.error?.({ scheduler: "startupRecovery", err: (err as Error).message });
    }
  })();

  if (eloMs > 0) {
    // Re-ingest NBA schedule (picks up new finals), refresh play-by-play,
    // recompute ELO, reconcile predictions, and pull NBA.com advanced +
    // player stats. Runs once on startup so a fresh restart doesn't sit
    // on stale data until the first interval fires.
    const refreshElo = async () => {
      if (eloLockHeld(flags)) return;
      // Mutual exclusion must hold in BOTH directions (July 2026
      // audit): scoreFastPoll already defers to the elo lock, but its
      // post-final catch-up sweep also runs runEloBackfill — starting
      // a full reset rebuild here mid-sweep would race that writer.
      // A healthy scoreFastPoll finishes in seconds, so a skipped
      // hourly tick just waits for the next interval; the watchdog
      // inside scoreFastLockHeld keeps a wedged fast poll from muting
      // this cron forever.
      if (scoreFastLockHeld(flags)) return;
      if (flags.eloInFlight) {
        // Watchdog tripped — prior run hasn't released the flag for
        // >ELO_WATCHDOG_MS. Most likely an upstream NBA/BBR endpoint
        // is hanging mid-await. Force-take the lock and bump the
        // generation so when the wedged run's finally eventually
        // fires it will see a stale generation and NOT clear our
        // flag (M4 audit fix).
        const heldFor = Date.now() - flags.eloInFlightSince;
        logger?.error?.({
          scheduler: "elo",
          watchdog: "tripped",
          heldForMs: heldFor,
          msg: "taking lock with new generation; wedged run will be ignored on its eventual return",
        });
      }
      flags.eloInFlight = true;
      flags.eloInFlightSince = Date.now();
      flags.eloInFlightGen++;
      const myGen = flags.eloInFlightGen;
      try {
        // May 2026 audit: each phase now has its own try/catch so a
        // single transient failure (NBA CDN blip, DB cold-start, BBR
        // scrape error) doesn't cascade into skipping every later
        // phase for an entire hour. Each error is logged and the
        // pipeline continues with the next step.
        const ingest = await withRetry(() => ingestNbaSchedule()).catch((err) => ({
          error: (err as Error).message,
        }));
        // After schedule update, fetch play-by-play for any newly-completed
        // games that don't have shots yet. Caps at 25 per tick so a cold DB
        // catches up over the next few hourly runs instead of one long blast.
        const pbp = await backfillMissingPlayByPlay(prisma, {
          maxGames: 25,
          logger: logger as { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void } | undefined,
        }).catch((err) => ({ error: (err as Error).message }));
        const elo = await runEloBackfill(prisma).catch((err) => ({
          error: (err as Error).message,
        }));
        // Reconcile predictions: any games that finished since the last
        // tick get their actuals recorded so the next analyzer run picks
        // up the new calibration sample.
        const calibrated = await reconcilePredictions(prisma).catch((err) => ({
          error: (err as Error).message,
        }));
        // Reconcile per-player prop predictions too — same idea but at
        // the (player, stat) granularity. Reads PlayerGameLog for any
        // unreconciled snapshot whose game has finished, stamps the
        // actual outcome, and feeds the data flywheel that powers the
        // admin "model accuracy" page.
        const propsReconciled = await reconcilePlayerPropPredictions(prisma).catch((err) => ({
          reconciled: 0,
          pending: 0,
          skipped: 0,
          error: (err as Error).message,
        }));
        // Pull NBA.com advanced stats (offensive/defensive rating, pace,
        // eFG%, TS%, etc) for season + last-15 + last-5 scopes. Used by
        // the matchup projection for accurate per-100-possession math.
        const advanced = await ingestNbaAdvancedStats().catch((err) => ({
          results: [{ scope: "error", teamsUpdated: 0, errors: [(err as Error).message] }],
        }));
        // Real per-player NBA.com PPG/RPG/APG so prop projections aren't
        // miscalibrated by sparse PBP coverage or missing free-throw points.
        const playerStats = await ingestNbaPlayerStats().catch((err) => ({
          results: [{ scope: "error", playersUpdated: 0, errors: [(err as Error).message] }],
        }));
        // Per-game player stats from the last 7 days, used by the admin
        // "Recent Picks" page to grade prop projections vs actual scoring.
        // 7 days (not 3) so a game whose initial ingest failed — NBA.com
        // 5xx streak, worker restart mid-run — self-heals on a later
        // hourly tick instead of waiting for the next worker boot's
        // 14-day startup sweep. Warm runs are cheap: unchanged rows are
        // diffed and skipped inside the ingest.
        const gameLogs = await ingestPlayerGameLogs({
          dateFrom: new Date(Date.now() - 7 * 86_400_000),
        }).catch((err) => ({
          rowsFetched: 0,
          rowsWritten: 0,
          unmatchedPlayers: [],
          unmatchedGames: 0,
          errors: [(err as Error).message],
          dateFrom: "",
          dateTo: "",
        }));
        // Per-pair (defender, shooter) matchup ingest from NBA's
        // boxscorematchupsv3 endpoint. Looks back ~3 days so tonight's
        // just-finished games get picked up. Each call is ~250ms
        // sleep + 1 fetch — bounded since already-ingested games are
        // skipped by the unique-row check inside the ingest. The
        // recompute of defender_shooter_effects fires automatically
        // from inside the ingest when new rows land.
        const matchups = await ingestPlayerDefenderMatchups({
          dateFrom: new Date(Date.now() - 3 * 86_400_000),
        }).catch((err) => ({
          gamesProcessed: 0,
          gamesSkipped: 0,
          rowsWritten: 0,
          errors: [(err as Error).message],
        }));
        // Officials ingest from boxscoresummaryv2 — runs against the
        // last 3 days of finished games. Each call is one HTTP fetch
        // + 250ms throttle, bounded by the per-game uniqueness check
        // (already-tagged games are skipped). The recompute of
        // referee_foul_stats fires automatically when new rows land.
        const officials = await ingestNbaGameOfficials({
          dateFrom: new Date(Date.now() - 3 * 86_400_000),
        }).catch((err) => ({
          gamesProcessed: 0,
          gamesSkipped: 0,
          rowsWritten: 0,
          errors: [(err as Error).message],
        }));
        // Schedule context (travel/rest/altitude/day-game flags) —
        // refreshed for the last 30 days so any newly-added game gets
        // its row. Pure analysis, no NBA ingest. Idempotent upsert.
        const scheduleCtx = await recomputeTeamScheduleContext(prisma, {
          sinceDate: new Date(Date.now() - 30 * 86_400_000),
        }).catch((err) => ({
          teamsProcessed: 0,
          rowsWritten: 0,
          error: (err as Error).message,
        }));
        // Roster refresh — every 12h. NBA rosters change a few times a
        // week (trades, two-way conversions, G-league call-ups), and
        // any player who shows up in our ingest pipeline (game logs,
        // injuries, play-by-play) without first being seen via roster
        // ingest will land in the players table with no position or
        // jersey. Running this on a slow cadence keeps those fields
        // fresh without spamming NBA's roster endpoint. We DO NOT
        // call deleteNonRosterPlayers here — a single failed team
        // fetch would otherwise cascade into deleted players. Manual
        // cleanup stays on the /api/ingest/nba-rosters route.
        let rosterResult: unknown = "skipped";
        if (Date.now() - lastRosterSync >= ROSTER_REFRESH_MS) {
          rosterResult = await ingestNbaRosters().catch((err) => ({
            error: (err as Error).message,
          }));
          lastRosterSync = Date.now();
        }
        // BPM-driven impactValue refresh — once per week. Pulls
        // Basketball Reference's advanced-stats table and rewrites
        // Player.impactValue based on Box Plus/Minus, properly
        // weighting defensive specialists who don't show up in raw
        // box-score formulas. Best-effort: a BBR scrape failure
        // leaves the existing impactValues in place.
        let impactResult: unknown = "skipped";
        if (Date.now() - lastImpactSync >= IMPACT_REFRESH_MS) {
          impactResult = await refreshImpactValuesFromBpm().catch((err) => ({
            error: (err as Error).message,
          }));
          lastImpactSync = Date.now();
        }
        logger?.info({
          scheduler: "elo",
          ingest,
          pbp,
          elo,
          calibrated,
          propsReconciled,
          advanced,
          playerStats,
          gameLogs,
          matchups,
          officials,
          scheduleCtx,
          rosters: rosterResult,
          impactValues: impactResult,
        });
      } catch (err) {
        logger?.error({ scheduler: "elo", err: (err as Error).message });
      } finally {
        // Only clear if we're still the current owner. If the watchdog
        // tripped and a newer run took the lock, our generation no longer
        // matches and we MUST NOT clear — otherwise the third caller
        // sees flag=false and runs concurrently with the live run.
        if (flags.eloInFlightGen === myGen) {
          flags.eloInFlight = false;
        }
      }
    };
    // Kick off once at startup (non-blocking).
    void refreshElo();
    const h = setInterval(refreshElo, eloMs);
    cancels.push(() => clearInterval(h));
  }

  // FAST score-only poll. The eloMs cron above bundles schedule
  // ingestion with heavy work (ELO recompute, reconciliation,
  // advanced-stats fetch, player-stats fetch, PBP backfill) and runs
  // every 60 min. That's fine for the heavy stuff but means a game
  // that ended at 9 PM may not show its FINAL score on the upcoming
  // tab / admin / best-bets list until the next 10 PM tick. Users see
  // the site as "broken" — the score is just stuck.
  //
  // This dedicated poll runs `ingestNbaSchedule` (cheap: one CDN
  // fetch + Prisma upserts, ~3-5s) AND a post-final catch-up sweep
  // that triggers `runEloBackfill` + invalidates stale upcoming-game
  // MatchupAnalysis when it detects an ELO backlog. The sweep is
  // idempotent — only fires when there are finished games not yet
  // in EloHistory, so steady-state polls are no-ops.
  //
  // Adaptive cadence: every 5 min when any game is within 4 hours of
  // tip OR within the last 4 hours (covers active games + games that
  // just ended), every 30 min otherwise to keep the slate hydrated
  // without hammering NBA CDN. Disable with SCORE_FAST_POLL_INTERVAL_MS=0.
  //
  // Fix (May 2026 audit): the post-final catch-up was added because
  // multiple deploys today reset the heavy 60-min ELO cron mid-cycle,
  // leaving a 72-game ELO backlog and stale tonight-projections for
  // 5+ active series. Folding ELO catch-up into scoreFastPoll
  // collapses the catch-up window from 60 min → 5 min and survives
  // redeploys cleanly because the gap is detected by DB state, not
  // an in-memory schedule.
  const scorePollMs = num(process.env.SCORE_FAST_POLL_INTERVAL_MS, 5 * 60_000);
  if (scorePollMs > 0) {
    let scoreIdleCounter = 0;
    const SCORE_IDLE_SKIP = Math.max(1, Math.floor(30 * 60_000 / scorePollMs));
    const scoreFastPoll = async (): Promise<void> => {
      // Don't compete with the heavy cron — but only if it's actually
      // alive. If `eloInFlight` has been set for >ELO_WATCHDOG_MS,
      // treat the lock as stale and proceed. Without this, any hung
      // upstream call inside refreshElo would silently mute the fast
      // poll for the rest of the process's lifetime, which is exactly
      // how 5/6 SAS-MIN ended up with homeScore=null on the team page.
      if (eloLockHeld(flags)) return;
      if (flags.eloInFlight) {
        logger?.error?.({
          scheduler: "scoreFastPoll",
          watchdog: "bypassed-stale-elo-lock",
          heldForMs: Date.now() - flags.eloInFlightSince,
        });
      }
      // H1 audit fix: own re-entrancy guard. The post-final ELO
      // catch-up sweep below can take 30-90s on a backlog and the
      // 5-min interval ticks would otherwise stack, running the
      // `prisma.matchupAnalysis.deleteMany` block concurrently and
      // wiping AI prose the user just regenerated. Match the elo
      // generation-token pattern (M4).
      if (scoreFastLockHeld(flags)) return;
      if (flags.scoreFastInFlight) {
        logger?.error?.({
          scheduler: "scoreFastPoll",
          watchdog: "tripped",
          heldForMs: Date.now() - flags.scoreFastInFlightSince,
          msg: "taking lock with new generation; wedged scoreFastPoll will be ignored on its eventual return",
        });
      }
      flags.scoreFastInFlight = true;
      flags.scoreFastInFlightSince = Date.now();
      flags.scoreFastInFlightGen++;
      const myScoreGen = flags.scoreFastInFlightGen;
      // Adaptive: are we in "game hours" (any unfinished game within
      // ±4h of now — covers upcoming, in-progress, and just-ended)?
      //
      // Fail-OPEN (May 2026 audit): the prior `.catch(() => false)`
      // defaulted to "no game window" on any DB error, which silently
      // skipped ingestion — exactly the case we need to ingest IN.
      // Now: on persistent error, default to TRUE so we still attempt
      // the schedule fetch (NBA CDN call doesn't depend on our DB).
      // Worst case: a few extra idle-period CDN calls, no user impact.
      const inGameWindow = await withRetry(() => anyGameAroundNow(prisma, 4)).catch(() => true);
      if (!inGameWindow) {
        scoreIdleCounter++;
        if (scoreIdleCounter < SCORE_IDLE_SKIP) {
          if (flags.scoreFastInFlightGen === myScoreGen) {
            flags.scoreFastInFlight = false;
          }
          return;
        }
      }
      scoreIdleCounter = 0;
      try {
        // ingestNbaSchedule does an NBA CDN fetch then prisma upserts.
        // Wrap so a single transient connection blip doesn't kill the
        // whole tick. Windowed (July 2026 audit): this poll only needs
        // finals that just landed plus the near-term slate — writing
        // the full ~1,300-game season row-by-row every 5 minutes was
        // pure DB churn. The full-season pass stays on the hourly
        // refreshElo cron, which also hydrates games 3+ days out.
        const r = await withRetry(() =>
          ingestNbaSchedule({
            since: new Date(Date.now() - 3 * 86_400_000),
            until: new Date(Date.now() + 2 * 86_400_000),
          }),
        );
        logger?.info?.({ scheduler: "scoreFastPoll", ...r });
        // Post-final catch-up sweep (May 2026): when scoreFastPoll
        // ingests a final score for a game that just ended, the
        // downstream analytics — ELO + upcoming-game MatchupAnalysis
        // — are still stale. The heavy `refreshElo` cron only fires
        // every 60 min, and a backend that redeploys mid-cycle (which
        // happened 5x today) keeps resetting that schedule. Net
        // effect: tonight's projection of NYK @ PHI was generated
        // BEFORE game 2 played and never refreshed, even though
        // game 2's score was in the DB and box-score was ingested.
        //
        // Fix: detect ELO backlog inline (count of finished games
        // with no EloHistory rows). If any > 0, run runEloBackfill
        // (fast and idempotent — only writes new games), then
        // invalidate MatchupAnalysis for upcoming games whose teams
        // played any of the freshly-ELO'd recent games. Lazy regen
        // happens on next user request OR via the prewarm sweeper.
        // Sweep runs at most once per scoreFastPoll tick (~5 min).
        const eloBacklog = await withRetry(() =>
          prisma.game.count({
            where: {
              homeScore: { not: null },
              awayScore: { not: null },
              eloHistory: { none: {} },
            },
          }),
        );
        if (eloBacklog > 0) {
          logger?.info?.({ scheduler: "scoreFastPoll", eloBacklog, action: "running incremental ELO catch-up" });
          // Truly incremental (July 2026 audit): reset:false seeds from
          // the stored EloRating rows and skips games already present
          // in EloHistory, so this sweep only applies the backlog
          // instead of wiping + recomputing the whole season on every
          // 5-min tick. sinceDate bounds the scan to the oldest
          // unprocessed final (falling back to a 7-day window if that
          // lookup blips — never unbounded, since a reset:false pass
          // over multiple seasons would re-apply between-season
          // regression to already-regressed ratings). The hourly
          // refreshElo cron still does the authoritative full rebuild,
          // which corrects any drift this fast path accrues.
          const oldestBacklog = await withRetry(() =>
            prisma.game.findFirst({
              where: {
                homeScore: { not: null },
                awayScore: { not: null },
                eloHistory: { none: {} },
              },
              orderBy: { date: "asc" },
              select: { date: true },
            }),
          ).catch(() => null);
          const eloResult = await runEloBackfill(prisma, {
            reset: false,
            sinceDate: oldestBacklog?.date ?? new Date(Date.now() - 7 * 86_400_000),
          }).catch((err) => ({
            error: (err as Error).message,
          }));
          // Find recent finished games (last 7 days) and the teams
          // they involve. Any upcoming game featuring those teams
          // whose MA was generated BEFORE the most recent relevant
          // finished game is stale. Delete its MA so the next
          // /api/games/<id>/matchup request regenerates it with
          // fresh ELO + game-state data.
          const recentFinished = await prisma.game.findMany({
            where: {
              homeScore: { not: null },
              awayScore: { not: null },
              date: { gte: new Date(Date.now() - 7 * 86_400_000) },
            },
            select: { date: true, homeTeamId: true, awayTeamId: true },
          });
          const mostRecentByTeam = new Map<string, Date>();
          for (const g of recentFinished) {
            for (const tid of [g.homeTeamId, g.awayTeamId]) {
              const cur = mostRecentByTeam.get(tid);
              if (!cur || g.date > cur) mostRecentByTeam.set(tid, g.date);
            }
          }
          const teamIds = [...mostRecentByTeam.keys()];
          let invalidated = 0;
          if (teamIds.length > 0) {
            const upcoming = await prisma.game.findMany({
              where: {
                homeScore: null,
                date: {
                  gt: new Date(),
                  lt: new Date(Date.now() + 7 * 86_400_000),
                },
                OR: [
                  { homeTeamId: { in: teamIds } },
                  { awayTeamId: { in: teamIds } },
                ],
              },
              select: { id: true, homeTeamId: true, awayTeamId: true },
            });
            for (const ug of upcoming) {
              const homeRecent = mostRecentByTeam.get(ug.homeTeamId);
              const awayRecent = mostRecentByTeam.get(ug.awayTeamId);
              const mostRecentRelevant =
                homeRecent && awayRecent
                  ? new Date(Math.max(homeRecent.getTime(), awayRecent.getTime()))
                  : homeRecent ?? awayRecent ?? null;
              if (!mostRecentRelevant) continue;
              const ma = await prisma.matchupAnalysis.findFirst({
                where: { gameId: ug.id },
                select: { generatedAt: true },
              });
              if (ma && ma.generatedAt < mostRecentRelevant) {
                await prisma.matchupAnalysis.deleteMany({ where: { gameId: ug.id } });
                invalidated++;
              }
            }
          }
          logger?.info?.({
            scheduler: "scoreFastPoll",
            eloBacklogResult: eloResult,
            staleMaInvalidated: invalidated,
          });
        }
      } catch (err) {
        // Logger interface only exposes info/error; route warn-style
        // events to error so a transient NBA CDN blip is at least
        // logged rather than swallowed.
        logger?.error?.({
          scheduler: "scoreFastPoll",
          err: (err as Error).message,
        });
      } finally {
        // H1+M4: only release the lock if we're still the current
        // owner (a watchdog-triggered new run will have bumped the
        // generation; we must not stomp on its lock).
        if (flags.scoreFastInFlightGen === myScoreGen) {
          flags.scoreFastInFlight = false;
        }
      }
    };
    // Fire once at startup so a fresh restart catches up immediately.
    void scoreFastPoll();
    const fastH = setInterval(scoreFastPoll, scorePollMs);
    cancels.push(() => clearInterval(fastH));
  }

  // Expert-pick consensus auto-refresh — scrapes Reddit / Covers /
  // SportsGambler / FantasyPros / ActionNetwork on a periodic tick,
  // feeds qualifying comments through Claude (CLI or API path), and
  // persists structured picks to expert_picks. Each upcoming game is
  // refreshed if its last refresh > 75 min ago, so new games entering
  // the slate get covered automatically without manual intervention.
  // Disable with EXPERT_CONSENSUS_ENABLED=false.
  if (process.env.EXPERT_CONSENSUS_ENABLED !== "false") {
    cancels.push(startExpertConsensusScheduler(prisma));
  }

  // Stats-projection ingest. Pulls FantasyPros' daily projections
  // table (full slate, every player) into stats_projections. Runs
  // every 30 min — fast (~3-5s per fetch), and projections update
  // throughout the day as injury news rolls in. Disable with
  // STATS_PROJECTIONS_ENABLED=false.
  if (process.env.STATS_PROJECTIONS_ENABLED !== "false") {
    const STATS_PROJ_INTERVAL_MS = 30 * 60 * 1000;
    const STATS_PROJ_STARTUP_DELAY_MS = 30 * 1000;
    const runStatsProj = async (): Promise<void> => {
      try {
        const r = await ingestStatsProjections(prisma);
        // eslint-disable-next-line no-console
        console.log(
          `[statsProjections] parsed ${r.rowsParsed} rows · resolved ${r.rowsResolvedPlayer}p ${r.rowsResolvedGame}g · wrote ${r.projectionsWritten} projections${r.errors.length > 0 ? ` · ${r.errors.length} errors` : ""}`,
        );
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn("[statsProjections] tick failed:", (e as Error).message);
      }
    };
    const initial = setTimeout(() => {
      void runStatsProj();
      const timer = setInterval(runStatsProj, STATS_PROJ_INTERVAL_MS);
      cancels.push(() => clearInterval(timer));
    }, STATS_PROJ_STARTUP_DELAY_MS);
    cancels.push(() => clearTimeout(initial));
  }

  return {
    cancel: () => cancels.forEach((c) => c()),
    flags,
  };
}

async function anyGameWithinHours(prisma: PrismaClient, hours: number): Promise<boolean> {
  const now = new Date();
  const horizon = new Date(now.getTime() + hours * 3600 * 1000);
  const g = await withRetry(() =>
    prisma.game.findFirst({
      where: {
        date: { gte: now, lte: horizon },
        homeScore: null,
      },
      select: { id: true },
    }),
  );
  return g !== null;
}

// Symmetric variant: any unfinished game tipping within ±hours of now.
// Used by the score-fast-poll so we keep pinging the NBA CDN for ~4h
// AFTER tip-off too — that's when finals roll in. Without this
// check the cron only stays hot while games are upcoming, then
// goes idle right when the final scores actually land.
async function anyGameAroundNow(prisma: PrismaClient, hours: number): Promise<boolean> {
  const now = new Date();
  const earliest = new Date(now.getTime() - hours * 3600 * 1000);
  const horizon = new Date(now.getTime() + hours * 3600 * 1000);
  const g = await withRetry(() =>
    prisma.game.findFirst({
      where: {
        date: { gte: earliest, lte: horizon },
        homeScore: null,
      },
      select: { id: true },
    }),
  );
  return g !== null;
}

function num(v: string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}
