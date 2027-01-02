import type { PrismaClient } from "@prisma/client";
import { isDatabaseUnreachable } from "../db";
import { DatabaseAvailability, isDatabaseQuotaError } from "./observability/databaseAvailability";
import { ingestNbaSchedule } from "./ingest/nbaStats";
import { backfillMissingPlayByPlay } from "./ingest/nbaPlayByPlay";
import { PLAYER_PROJECTION_VERSION } from "./analytics/projectionVersion";
import { createScheduledEloReplay } from "./analytics/scheduledElo";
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
import { rosterSnapshot } from "./ingest/activeRoster";
import { runRefreshTick } from "./consensus/expertConsensusScheduler";
import { ingestStatsProjections } from "./ingest/statsProjections";

import { mkdir, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  changedLines, pregamePass, readSlate, refreshInjuries, refreshMatchup,
  scheduledGame, type ScheduledGame,
} from "./scheduledMatchups";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const chicago = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

// Use wall-clock slots, never a timer relative to startup. The overnight
// batch follows west coast finals and the 4h grading embargo. At 03:15
// the slot exists exactly once even when daylight saving time changes.
export function batchSlot(now: number): string {
  const parts = Object.fromEntries(chicago.formatToParts(now).map(p => [p.type, Number(p.value)]));
  const mins = parts.hour * 60 + parts.minute;
  const day = Date.UTC(parts.year, parts.month - 1, parts.day - (mins < 195 ? 1 : 0));
  const afternoon = mins < 195 || mins >= 14 * 60 + 15;
  return new Date(day).toISOString().slice(0, 10) + (afternoon ? "/pm" : "/am");
}

// At most two narrow, finals-only checks per tip group. Live box scores
// come from the public feed. Never run season-wide ELO between batches.
function scorePass(g: ScheduledGame, now: number) {
  const age = now - g.tip;
  if (age < 150 * MINUTE || age >= 4 * HOUR) return 0;
  return age < 210 * MINUTE ? 1 : 2;
}

const checkpoint = z.object({
  // The first checkpoint format carried no model version. Keep those
  // checkpoints readable so deployments retain history and grading slots.
  projectionVersion: z.string().optional(),
  lastBatch: z.number().finite(),
  lastImpact: z.number().finite(),
  games: z.array(scheduledGame).max(45),
});
type Checkpoint = z.infer<typeof checkpoint>;

// App Service may recycle the worker repeatedly in the same slot. Persist
// the little schedule and stage markers outside the read-only deploy zip.
// No credentials, player records or forecast payloads are stored here.
function loadCheckpoint(file?: string): Checkpoint {
  if (file) {
    try {
      const saved = checkpoint.parse(JSON.parse(readFileSync(file, "utf8")));
      if (saved.lastBatch <= Date.now()) return saved;
    } catch { /* Missing or invalid state is a normal cold start. */ }
  }
  return { lastBatch: 0, lastImpact: 0, games: [] };
}

async function saveCheckpoint(file: string, data: Checkpoint) {
  await mkdir(dirname(file), { recursive: true });
  const temp = file + "." + process.pid + ".tmp";
  await writeFile(temp, JSON.stringify(data));
  await rename(temp, file);
}

export interface SchedulerState {
  cancel: () => void;
  flags: {
    injuryInFlight: boolean;
    eloInFlight: boolean;
    scoreFastInFlight: boolean;
  };
}

type Hooks = {
  dataDir?: string;
  rosterFile?: string;
  review?: import("./analytics/modelReview").ModelReview["matchup"];
  afterRefresh?: () => Promise<void>;
  clearGameCaches?: () => void;
};

export function startScheduler(
  prisma: PrismaClient,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
  database = new DatabaseAvailability(prisma),
  hooks: Hooks = {},
): SchedulerState {
  const flags = { injuryInFlight: false, eloInFlight: false, scoreFastInFlight: false };
  const dataDir = hooks.dataDir || process.env.SLATE_DATA_DIR ||
    (process.env.WEBSITE_SITE_NAME ? "/home/data/hoop-sniper" : undefined);
  const checkpointFile = dataDir ? join(dataDir, "scheduler-v1.json") : undefined;
  const state = loadCheckpoint(checkpointFile);
  const replayElo = createScheduledEloReplay(prisma);
  const enabled = (v?: string) => v === undefined || Number(v) > 0;
  const analytics = enabled(process.env.ELO_REFRESH_INTERVAL_MS);
  const injuries = enabled(process.env.INJURY_POLL_INTERVAL_MS);
  const scores = enabled(process.env.SCORE_FAST_POLL_INTERVAL_MS);
  const experts = process.env.EXPERT_CONSENSUS_ENABLED !== "false";
  const stats = process.env.STATS_PROJECTIONS_ENABLED !== "false";
  const active = analytics || injuries || scores || experts || stats;
  let stopped = false;
  let running = false;
  let retryAt = 0;
  let failures = 0;

  // An external feed error should not block independent inputs. A lost
  // database connection should stop the whole pipeline, not multiply it.
  async function attempt<T>(phase: string, fn: () => Promise<T>): Promise<T | undefined> {
    if (stopped) return;
    try {
      return await fn();
    } catch (err) {
      if (isDatabaseUnreachable(err) || isDatabaseQuotaError(err)) throw err;
      logger?.error({ scheduler: phase, err: (err as Error).message });
    }
  }

  // Keep one slow external provider from stalling the whole batch. A
  // roster pass alone can issue 30 requests. Each feed has an independent
  // transport-error budget, reset on success and on the next scheduled pass.
  function boundedFeed(): typeof fetch {
    let errors = 0;
    return async (url, init) => {
      if (stopped || errors >= 3) throw new Error("Feed paused for this batch");
      try {
        const signal = AbortSignal.timeout(12_000);
        const response = await fetch(url, {
          ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        });
        errors = response.status === 429 || response.status === 403 || response.status >= 500 ? errors + 1 : 0;
        return response;
      } catch (error) {
        errors++;
        throw error;
      }
    };
  }

  async function updateHistory(now: number, wide: boolean) {
    const since = (days: number) => new Date(now - days * DAY);
    await attempt("playByPlay", () => backfillMissingPlayByPlay(prisma, {
      since: since(wide ? 14 : 7), maxGames: 20, fetchImpl: boundedFeed(),
    }));
    await attempt("elo", replayElo);
    await attempt("finalScores", () => reconcilePredictions(prisma));
    await attempt("advancedStats", () => ingestNbaAdvancedStats());
    await attempt("playerStats", () => ingestNbaPlayerStats());
    // A single wider pass after downtime replaces the concurrent startup
    // recovery sweep. Always fetch logs BEFORE grading, in the same batch.
    await attempt("gameLogs", () => ingestPlayerGameLogs({ dateFrom: since(wide ? 14 : 7) }));
    await attempt("playerGrades", () => reconcilePlayerPropPredictions(prisma));
    await attempt("defenders", () => ingestPlayerDefenderMatchups({
      dateFrom: since(wide ? 14 : 3), maxGames: 20, fetchImpl: boundedFeed(),
    }));
    await attempt("officials", () => ingestNbaGameOfficials({
      dateFrom: since(3), bailOnConsecutiveFailures: 3, fetchImpl: boundedFeed(),
    }));
    await attempt("scheduleContext", () => recomputeTeamScheduleContext(prisma, { sinceDate: since(30), through: new Date(now + 14 * DAY) }));
    if (now - state.lastImpact >= 7 * DAY) {
      await attempt("impact", async () => {
        await refreshImpactValuesFromBpm({ fetchImpl: boundedFeed() });
        state.lastImpact = now;
      });
    }
  }

  // A provider error gets two narrow retries, five and ten minutes
  // apart. A new phase has its own budget. Never replay a full batch.
  const retries = new Map<string, { pass: number; attempts: number; after: number }>();
  function dueFor(g: ScheduledGame, phase: "pregame" | "final", now: number) {
    const pass = phase === "pregame" ? pregamePass(g, now) : scorePass(g, now);
    const completed = phase === "pregame" ? g.pregamePass : g.scorePass;
    const retry = retries.get(phase + g.id);
    const staleForecast = analytics && phase === "pregame" && g.outdated && g.tip > now;
    return (pass > completed || staleForecast) && (!retry || retry.pass !== pass || now >= retry.after);
  }
  function checkpointPass(g: ScheduledGame, phase: "pregame" | "final", pass: number, success: boolean) {
    // A stale preview outside the three-hour window uses pass zero and
    // the same retry budget. The next actual pass starts a new budget.
    if (!pass && !g.outdated) return;
    const key = phase + g.id;
    const prior = retries.get(key);
    if (!success) {
      const attempts = (prior?.pass === pass ? prior.attempts : 0) + 1;
      retries.set(key, { pass, attempts, after: attempts > 2 ? Infinity : Date.now() + attempts * 5 * MINUTE });
      return;
    }
    retries.delete(key);
    if (phase === "pregame") g.pregamePass = Math.max(g.pregamePass, pass);
    else g.scorePass = Math.max(g.scorePass, pass);
  }

  async function refreshGames(games: ScheduledGame[], fullBatch: boolean) {
    const future = games.filter(g => g.tip > Date.now());
    if (!future.length) return 0;
    flags.injuryInFlight = injuries;
    const injuryKeys = injuries
      ? await attempt("injuries", () => refreshInjuries(future, fullBatch))
      : undefined;
    flags.injuryInFlight = false;
    const due = future.filter(g => pregamePass(g, Date.now()) > g.pregamePass);
    const lineKeys = analytics && due.length
      ? await attempt("lines", () => changedLines(due)) : undefined;
    let updated = 0;
    let publish = fullBatch;
    // Sequential processing bounds connection pressure and shares the
    // analyzer's calibration and sportsbook caches across the whole group.
    for (const g of future) {
      if (stopped) break;
      const pass = pregamePass(g, Date.now());
      const previous = g.generatedAt;
      let priceOnly = false;
      // The compact public slate contains projections, never prices. A
      // repricing can discover a newer on-demand model: compare its actual
      // source timestamp before skipping the 48-hour database read.
      const review: NonNullable<Hooks["review"]> = (...args) => {
        const [, , , model, , issued] = args;
        priceOnly = model === undefined && Date.parse(issued) === previous;
        hooks.review?.(...args);
      };
      const refreshed = analytics ? await attempt("matchup", () =>
        refreshMatchup(prisma, g, fullBatch, injuryKeys?.get(g.id), lineKeys?.get(g.id), review)) : false;
      if (refreshed) {
        updated++;
        if (!priceOnly || g.generatedAt !== previous) publish = true;
      }
      const inputsReady = (!injuries || injuryKeys != null) && (!analytics || !pass || lineKeys != null);
      // false is a completed no-op. An empty forecast or a failed attempt
      // returns undefined and stays eligible for the bounded pass retries.
      checkpointPass(g, "pregame", pass, refreshed !== undefined && inputsReady && (!analytics || !g.outdated));
    }
    if (updated && !stopped) hooks.clearGameCaches?.();
    // Republish existing rows on full passes too: the previous worker
    // may have finished writing but exited before its snapshot was saved.
    if (!stopped && analytics && hooks.afterRefresh && publish) {
      try { await hooks.afterRefresh(); }
      catch (err) {
        // Retain the previous public snapshot. A failed publication must
        // never trigger a second full history ingest for the same slot.
        if (isDatabaseUnreachable(err) || isDatabaseQuotaError(err)) database.unavailable(err);
        logger?.error({ scheduler: "publish", err: (err as Error).message });
      }
    }
    return updated;
  }

  async function refreshSlate(now: number) {
    // Check actual stored forecast versions before invalidating any passes.
    // Another worker may already have published the new generation.
    state.games = await readSlate(prisma, state.games, now);
    if (analytics && state.projectionVersion !== PLAYER_PROJECTION_VERSION) {
      if (state.lastBatch) {
        for (const game of state.games) {
          if (game.tip > now && (game.outdated || game.generatedAt == null)) {
            game.outdated = true;
            game.pregamePass = 0;
          }
        }
      }
      state.projectionVersion = PLAYER_PROJECTION_VERSION;
    }
  }

  // A first deployment may inherit a valid batch checkpoint without
  // a roster. Warm only this feed. A restart with a good file costs no
  // DB reads and normal updates stay inside the two Chicago batch slots.
  let bootstrap = !!hooks.rosterFile && rosterSnapshot()?.exclusions === undefined;
  let nextBootstrap = 0;
  let bootAttempts = 0;
  async function refreshRoster() {
    const first = !rosterSnapshot();
    const result = await attempt("rosters", () => ingestNbaRosters({
      fetchImpl: boundedFeed(), espnFetch: boundedFeed(), pageFetch: boundedFeed(), file: hooks.rosterFile,
    }));
    if (!result) {
      if (bootstrap) {
        nextBootstrap = Date.now() + 2 * MINUTE;
        if (++bootAttempts >= 3) bootstrap = false;
      }
      return;
    }
    bootstrap = false;
    const now = Date.now();
    const roster = rosterSnapshot();
    const codes = new Set(result.changedCodes);
    const affected = new Set<string>();
    // On the first sync there is no old membership to compare. Check
    // only saved, upcoming reports, returning IDs rather than entire JSON.
    if (first && roster && state.games.some(g => g.tip > now && g.generatedAt != null)) {
      const members = Object.fromEntries(roster.players.map(p => [p.id, p.teamId]));
      const mismatches = await prisma.$queryRaw<{ id: string }[]>`
        SELECT g.id FROM games g JOIN matchup_analyses a ON a.game_id = g.id
        WHERE g.date > ${new Date(now).toISOString()}::timestamp
          AND g.date <= ${new Date(now + 36 * HOUR).toISOString()}::timestamp
          AND g.home_score IS NULL AND g.away_score IS NULL
          AND EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.player_projections) = 'array'
              THEN a.player_projections ELSE '[]'::jsonb END) p
            WHERE p->>'team' IN ('home','away') AND p->>'playerId' IS NOT NULL
              AND (${JSON.stringify(members)}::jsonb ->> (p->>'playerId')) IS DISTINCT FROM
                (CASE p->>'team' WHEN 'home' THEN g.home_team_id ELSE g.away_team_id END))`;
      for (const row of mismatches) affected.add(row.id);
    }
    for (const g of state.games) {
      if (g.tip <= now || !(affected.has(g.id) || g.codes.some(code => codes.has(code)))) continue;
      g.outdated = true;
      g.pregamePass = 0;
      retries.delete("pregame" + g.id);
    }
    logger?.info({ scheduler: "rosters", changes: result.playersUpserted, changedTeams: codes.size,
      unmatched: result.unmatchedByTeam, initialMismatches: affected.size });
  }

  async function batch(now: number) {
    flags.eloInFlight = true;
    // Bound the wait for the shared probe so a stalled driver cannot hold
    // the scheduler lock forever. The usual backoff controls the next try.
    if (!await database.healthy()) throw new Error("Database unavailable");
    if (stopped) return;
    const wide = !state.lastBatch || now - state.lastBatch > DAY;
    // Cold recovery hydrates the whole season. Steady state only compares
    // recent finals and the next few days, including rescheduled games.
    if (analytics || scores) {
      const schedule = await attempt("schedule", () => ingestNbaSchedule(wide ? {} : {
        since: new Date(now - 14 * DAY), until: new Date(now + 4 * DAY),
      }));
      if (schedule?.gamesUpserted) hooks.clearGameCaches?.();
    }
    if (analytics) await updateHistory(now, wide);
    if (stopped) return;
    await refreshSlate(Date.now());
    if (analytics) await refreshRoster();
    retries.clear();
    if (stats && state.games.some(g => g.tip > Date.now()))
      await attempt("statsProjections", () => ingestStatsProjections(prisma));
    if (experts) await attempt("consensus", () => runRefreshTick(prisma));
    const updated = await refreshGames(state.games, true);
    state.lastBatch = now;
    logger?.info({ scheduler: "batch", slot: batchSlot(now), games: state.games.length,
      updated, durationMs: Date.now() - now });
  }

  async function finals(games: ScheduledGame[], now: number) {
    flags.scoreFastInFlight = true;
    const tips = games.map(g => g.tip);
    const schedule = await attempt("scores", () => ingestNbaSchedule({
      since: new Date(Math.min(...tips)), until: new Date(Math.max(...tips)),
      includeUpcoming: false,
    }));
    for (const g of games) checkpointPass(g, "final", scorePass(g, now), schedule != null);
    if (schedule?.gamesUpserted) hooks.clearGameCaches?.();
  }

  async function tick() {
    const now = Date.now();
    if (stopped || !active || running || now < retryAt) return;
    const needsBatch = !state.lastBatch ||
      (batchSlot(now) !== batchSlot(state.lastBatch) && now - state.lastBatch >= 3 * HOUR);
    const upgrade = analytics && state.projectionVersion !== PLAYER_PROJECTION_VERSION &&
      state.games.some(g => g.tip > now);
    const pregameDue = (g: ScheduledGame) => (analytics || injuries) && dueFor(g, "pregame", now);
    const finalDue = (g: ScheduledGame) => scores && dueFor(g, "final", now);
    // Critical for Neon auto-suspend: no SQL, readiness probe or network
    // call before this guard, even on an otherwise busy match day.
    const needsRoster = analytics && bootstrap && now >= nextBootstrap;
    if (!needsBatch && !upgrade && !needsRoster && !state.games.some(pregameDue) && !state.games.some(finalDue)) return;
    running = true;
    try {
      if (needsBatch) await batch(now);
      else {
        if (!await database.allowRead()) throw new Error("Database unavailable");
        // A same-slot upgrade reads only active games, never season history.
        if (upgrade) await refreshSlate(Date.now());
        if (needsRoster) await refreshRoster();
        const pregame = state.games.filter(pregameDue);
        const final = state.games.filter(finalDue);
        if (pregame.length) await refreshGames(pregame, false);
        // Publication can open a cooldown without throwing. Keep the
        // completed pregame pass and defer any simultaneous final checks.
        if (final.length && !stopped && !database.retryAfterMs) await finals(final, now);
      }
      failures = retryAt = 0;
      if (checkpointFile && !stopped) {
        await saveCheckpoint(checkpointFile, state).catch(err =>
          logger?.error({ scheduler: "checkpoint", err: (err as Error).message }));
      }
    } catch (err) {
      // Fast recovery from a transient cold start. Sustained outages fall
      // back to one attempt per hour instead of every few minutes forever.
      if (isDatabaseUnreachable(err) || isDatabaseQuotaError(err)) database.unavailable(err);
      const backoff = Math.min(60, 5 * 2 ** Math.max(0, failures++ - 1));
      const minutes = Math.max(backoff, Math.ceil((database.retryAfterMs ?? 0) / MINUTE));
      retryAt = Date.now() + minutes * MINUTE;
      logger?.error({ scheduler: "retry", minutes, err: (err as Error).message });
    } finally {
      flags.eloInFlight = flags.scoreFastInFlight = flags.injuryInFlight = false;
      running = false;
    }
  }

  void tick();
  const timer = setInterval(tick, MINUTE);
  return { flags, cancel: () => { stopped = true; clearInterval(timer); } };
}
