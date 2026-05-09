// ELO engine — orchestrates ELO updates against the Prisma database.
// Reads finished games, applies updateGame in chronological order, writes EloRating + EloHistory.
// Idempotent: uses unique (teamId, gameId) on EloHistory so re-runs skip already-processed games.

import { PrismaClient } from "@prisma/client";
import {
  DEFAULT_ELO_CONFIG,
  EloConfig,
  GameResult,
  homeCourtFor,
  impliedWinProb,
  regressToMean,
  restDaysAdjustment,
  updateGame,
} from "./elo";

const REPORT_WINDOW_MS = 36 * 60 * 60 * 1000;

// Weights for how much of a player's impactValue counts as "missing" based
// on their injury status. Stars listed Questionable often play — giving
// Q-status full weight over-punishes the team. Probable gets a tiny nod
// because some coaches list every minor tweak as "Probable".
const STATUS_IMPACT_WEIGHT: Record<string, number> = {
  out: 1.0,
  doubtful: 0.75,
  questionable: 0.35,
  day_to_day: 0.2,
  probable: 0.05,
};

// Cap per-game rating movement. With K=20 and typical MoV multipliers, a
// sane NBA game moves ELO by ~20-30 points max; anything >50 indicates
// pathological data (e.g. NBA feed reports a forfeit as 100-0).
const MAX_SINGLE_GAME_DELTA = 50;

// Lowest real NBA final score in the modern era is ~70-ish (1955 Fort Wayne
// 19-18 is pre-shot-clock). Anything below this is garbage data — usually
// a scheduled game marked "final" with zero scores.
const MIN_REASONABLE_SCORE = 50;

// NBA game IDs encode season phase in the first 3 digits:
//   001 = preseason (exhibition — shouldn't move ELO)
//   002 = regular season
//   003 = all-star (filtered already via NBA_TEAM_IDS)
//   004 = playoffs
//   005 = play-in tournament
// We include 002/004/005 but skip 001.
function isEloEligibleGame(externalId: string | null | undefined): boolean {
  if (!externalId) return true; // non-NBA source — trust the ingest
  const match = externalId.match(/^nbagame_(\d{3})/);
  if (!match) return true;
  const phase = match[1];
  return phase !== "001" && phase !== "003";
}

export interface RunEloOptions {
  config?: EloConfig;
  sinceDate?: Date; // process only games on/after this date (default: all)
  regressBetweenSeasons?: boolean; // default true
  reset?: boolean; // wipe existing EloRating + EloHistory first (default true)
}

export interface RunEloResult {
  gamesProcessed: number;
  gamesSkipped: number;
  teamsUpdated: number;
}

export async function runEloBackfill(
  prisma: PrismaClient,
  opts: RunEloOptions = {},
): Promise<RunEloResult> {
  const config = opts.config ?? DEFAULT_ELO_CONFIG;
  const regressSeasons = opts.regressBetweenSeasons ?? true;
  const reset = opts.reset ?? true;

  // Full recompute by default — avoids accumulation bugs from re-running on
  // the same data. Scope to sinceDate if provided.
  if (reset) {
    const whereClause = opts.sinceDate ? { gameDate: { gte: opts.sinceDate } } : {};
    await prisma.eloHistory.deleteMany({ where: whereClause });
    await prisma.eloRating.deleteMany({});
  }

  const games = await prisma.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      ...(opts.sinceDate ? { date: { gte: opts.sinceDate } } : {}),
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: {
      id: true,
      externalId: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
      season: true,
    },
  });

  if (games.length === 0) {
    return { gamesProcessed: 0, gamesSkipped: 0, teamsUpdated: 0 };
  }

  // seed in-memory ratings from existing EloRating rows (so partial runs compose)
  const existing = await prisma.eloRating.findMany();
  const ratings = new Map<string, number>();
  for (const r of existing) ratings.set(r.teamId, r.rating);

  // Preload injury reports so we can apply lineup adjustments per game
  // without hitting the DB in the inner loop. Games with no recent reports
  // get adjustment = 0, i.e. unchanged behavior.
  const impactPlayers = await prisma.player.findMany({
    where: { impactValue: { gt: 0 }, teamId: { not: null } },
    select: { id: true, teamId: true, impactValue: true },
  });
  const playersByTeam = new Map<string, Array<{ id: string; impact: number }>>();
  for (const p of impactPlayers) {
    if (!p.teamId) continue;
    const list = playersByTeam.get(p.teamId) ?? [];
    list.push({ id: p.id, impact: p.impactValue });
    playersByTeam.set(p.teamId, list);
  }
  const reports = await prisma.injuryReport.findMany({
    where: { playerId: { in: impactPlayers.map((p) => p.id) } },
    orderBy: { reportedAt: "asc" },
    select: { playerId: true, status: true, reportedAt: true },
  });
  const reportsByPlayer = new Map<string, Array<{ status: string; ts: number }>>();
  for (const r of reports) {
    const list = reportsByPlayer.get(r.playerId) ?? [];
    list.push({ status: r.status, ts: r.reportedAt.getTime() });
    reportsByPlayer.set(r.playerId, list);
  }

  function teamMissingAt(teamId: string, gameDate: Date): number {
    const roster = playersByTeam.get(teamId);
    if (!roster) return 0;
    const gameMs = gameDate.getTime();
    const windowStart = gameMs - REPORT_WINDOW_MS;
    let total = 0;
    for (const p of roster) {
      const rs = reportsByPlayer.get(p.id);
      if (!rs) continue;
      let latest: { status: string; ts: number } | undefined;
      for (let i = rs.length - 1; i >= 0; i--) {
        if (rs[i].ts <= gameMs) {
          latest = rs[i];
          break;
        }
      }
      if (!latest) continue;
      if (latest.ts < windowStart) continue;
      const weight = STATUS_IMPACT_WEIGHT[latest.status] ?? 0;
      if (weight === 0) continue;
      total += p.impact * weight;
    }
    return total;
  }

  // Preload team abbreviations for HCA override lookup and track each team's
  // previous game date so we can compute rest days.
  const teamRows = await prisma.team.findMany({ select: { id: true, abbreviation: true } });
  const teamAbbrev = new Map(teamRows.map((t) => [t.id, t.abbreviation]));
  const lastGameDate = new Map<string, Date>();

  function restDaysFor(teamId: string, currentGameDate: Date): number | null {
    const prev = lastGameDate.get(teamId);
    if (!prev) return null;
    // Calendar-day diff in US/Eastern (the canonical NBA scheduling
    // timezone). DST-safe: the prior `Math.floor(ms/86_400_000) - 1`
    // returned wrong values across DST transitions because the actual
    // calendar gap is 23h or 25h on those days. Mirrors the pattern in
    // matchupAnalyzer.calendarDaysDiffET.
    return calendarDaysDiffET(prev, currentGameDate) - 1;
  }

  // history lookup — skip games already processed
  const processedPairs = await prisma.eloHistory.findMany({
    where: { gameId: { in: games.map((g) => g.id) } },
    select: { teamId: true, gameId: true },
  });
  const processed = new Set(processedPairs.map((p) => `${p.teamId}:${p.gameId}`));

  type HistoryRow = NonNullable<Parameters<typeof prisma.eloHistory.createMany>[0]>["data"];
  const historyWrites: Extract<HistoryRow, unknown[]> = [];
  const touchedTeams = new Map<string, { rating: number; gameId: string; date: Date; games: number }>();
  let processedCount = 0;
  let skipped = 0;
  let lastSeason: string | null | undefined = null;

  for (const g of games) {
    if (g.homeScore === null || g.awayScore === null) continue;
    if (g.homeScore === g.awayScore) {
      skipped++;
      continue;
    }
    // Phase filter: skip preseason / all-star games.
    if (!isEloEligibleGame(g.externalId)) {
      skipped++;
      continue;
    }
    // Data sanity: NBA games don't end with one team scoring under ~50.
    // A "100-0" scoreline almost always indicates a forfeit or bad feed row;
    // processing it injects huge spurious MoV-weighted deltas.
    if (g.homeScore < MIN_REASONABLE_SCORE || g.awayScore < MIN_REASONABLE_SCORE) {
      skipped++;
      continue;
    }

    // between-season regression
    if (regressSeasons && lastSeason !== null && g.season && g.season !== lastSeason) {
      for (const [teamId, rating] of ratings) {
        ratings.set(teamId, regressToMean(rating, config));
      }
    }
    if (g.season !== undefined) lastSeason = g.season ?? lastSeason;

    const alreadyHome = processed.has(`${g.homeTeamId}:${g.id}`);
    const alreadyAway = processed.has(`${g.awayTeamId}:${g.id}`);
    if (alreadyHome && alreadyAway) {
      // Already recorded in a prior non-reset run — trust the stored ratings
      // (EloRating reflects the post-game state) and skip without re-applying.
      skipped++;
      continue;
    }

    const homePre = ratings.get(g.homeTeamId) ?? config.meanRating;
    const awayPre = ratings.get(g.awayTeamId) ?? config.meanRating;

    const result: GameResult = {
      gameId: g.id,
      date: g.date,
      homeTeamId: g.homeTeamId,
      awayTeamId: g.awayTeamId,
      homeScore: g.homeScore,
      awayScore: g.awayScore,
    };
    const homeMissing = teamMissingAt(g.homeTeamId, g.date);
    const awayMissing = teamMissingAt(g.awayTeamId, g.date);
    const homeRestDelta = restDaysAdjustment(restDaysFor(g.homeTeamId, g.date));
    const awayRestDelta = restDaysAdjustment(restDaysFor(g.awayTeamId, g.date));
    const homeCourtOverride = homeCourtFor(teamAbbrev.get(g.homeTeamId), config);
    const update = updateGame(result, homePre, awayPre, config, {
      homeMissing,
      awayMissing,
      homeRestDelta,
      awayRestDelta,
      homeCourtOverride,
    });

    lastGameDate.set(g.homeTeamId, g.date);
    lastGameDate.set(g.awayTeamId, g.date);

    // Clamp per-team delta to a reasonable band. Keeps pathological data
    // from causing 100+ point swings while preserving sign + direction.
    const clampDelta = (delta: number): number =>
      Math.max(-MAX_SINGLE_GAME_DELTA, Math.min(MAX_SINGLE_GAME_DELTA, delta));
    update.home.delta = clampDelta(update.home.delta);
    update.away.delta = clampDelta(update.away.delta);
    update.home.postRating = update.home.preRating + update.home.delta;
    update.away.postRating = update.away.preRating + update.away.delta;

    ratings.set(g.homeTeamId, update.home.postRating);
    ratings.set(g.awayTeamId, update.away.postRating);

    for (const t of [update.home, update.away]) {
      if (processed.has(`${t.teamId}:${g.id}`)) continue;
      historyWrites.push({
        teamId: t.teamId,
        gameId: g.id,
        preRating: t.preRating,
        postRating: t.postRating,
        delta: t.delta,
        opponentRating: t.opponentRating,
        marginOfVictory: t.marginOfVictory,
        won: t.won,
        isHome: t.isHome,
        gameDate: g.date,
      });
      const cur = touchedTeams.get(t.teamId);
      const games = (cur?.games ?? 0) + 1;
      touchedTeams.set(t.teamId, { rating: t.postRating, gameId: g.id, date: g.date, games });
    }

    processedCount++;
  }

  if (historyWrites.length > 0) {
    await prisma.eloHistory.createMany({ data: historyWrites, skipDuplicates: true });
  }

  // upsert EloRating rows
  for (const [teamId, info] of touchedTeams) {
    await prisma.eloRating.upsert({
      where: { teamId },
      create: {
        teamId,
        rating: info.rating,
        gamesPlayed: info.games,
        lastGameId: info.gameId,
        lastGameDate: info.date,
      },
      update: {
        rating: info.rating,
        gamesPlayed: { increment: info.games },
        lastGameId: info.gameId,
        lastGameDate: info.date,
      },
    });
  }

  return {
    gamesProcessed: processedCount,
    gamesSkipped: skipped,
    teamsUpdated: touchedTeams.size,
  };
}

// Helper — ELO-implied fair yes-price (0..1) for "team X wins" contract.
// Applies live lineup adjustments from the latest injury reports so in-the-
// moment predictions reflect who's actually playing tonight.
export async function eloFairProbability(
  prisma: PrismaClient,
  teamId: string,
  opponentTeamId: string,
  homeTeamId: string,
  config: EloConfig = DEFAULT_ELO_CONFIG,
  asOfDate: Date = new Date(),
): Promise<number | null> {
  const [self, opp] = await Promise.all([
    prisma.eloRating.findUnique({ where: { teamId } }),
    prisma.eloRating.findUnique({ where: { teamId: opponentTeamId } }),
  ]);
  if (!self || !opp) return null;
  const [selfMissing, oppMissing, selfTeam, oppTeam] = await Promise.all([
    liveTeamMissing(prisma, teamId, asOfDate),
    liveTeamMissing(prisma, opponentTeamId, asOfDate),
    prisma.team.findUnique({ where: { id: teamId }, select: { abbreviation: true } }),
    prisma.team.findUnique({ where: { id: opponentTeamId }, select: { abbreviation: true } }),
  ]);
  const homeAbbrev =
    homeTeamId === teamId ? selfTeam?.abbreviation : oppTeam?.abbreviation;
  const hca = homeCourtFor(homeAbbrev, config);
  const homeAdj = homeTeamId === teamId ? hca : -hca;
  const selfRest = restDaysAdjustment(daysFromLast(self.lastGameDate, asOfDate));
  const oppRest = restDaysAdjustment(daysFromLast(opp.lastGameDate, asOfDate));
  return impliedWinProb(
    self.rating - selfMissing.total + selfRest,
    opp.rating - oppMissing.total + oppRest,
    homeAdj,
  );
}

function daysFromLast(last: Date | null | undefined, now: Date): number | null {
  if (!last) return null;
  // DST-safe calendar-day diff in US/Eastern. See restDaysFor() above.
  return calendarDaysDiffET(last, now) - 1;
}

// Calendar-day difference between two timestamps, evaluated in
// US/Eastern (the canonical NBA scheduling timezone). DST-safe: a Mon
// 8pm → Wed 6pm sequence returns 2 (normal rest) on every week of the
// year, including the spring-forward / fall-back transitions where a
// raw ms-floor would return 1 or 3.
function calendarDaysDiffET(start: Date, end: Date): number {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const startKey = fmt.format(start); // YYYY-MM-DD
  const endKey = fmt.format(end);
  const startMs = new Date(`${startKey}T12:00:00Z`).getTime();
  const endMs = new Date(`${endKey}T12:00:00Z`).getTime();
  return Math.round((endMs - startMs) / 86_400_000);
}

export async function liveTeamMissing(
  prisma: PrismaClient,
  teamId: string,
  asOfDate: Date = new Date(),
): Promise<{ total: number; breakdown: Array<{ name: string; status: string; impact: number }> }> {
  const windowStart = new Date(asOfDate.getTime() - REPORT_WINDOW_MS);
  const players = await prisma.player.findMany({
    where: { teamId, impactValue: { gt: 0 } },
    select: {
      firstName: true,
      lastName: true,
      impactValue: true,
      injuryReports: {
        where: { reportedAt: { gte: windowStart, lte: asOfDate } },
        orderBy: { reportedAt: "desc" },
        take: 1,
        select: { status: true },
      },
    },
  });
  let total = 0;
  const breakdown: Array<{ name: string; status: string; impact: number }> = [];
  for (const p of players) {
    const latest = p.injuryReports[0];
    if (!latest) continue;
    const weight = STATUS_IMPACT_WEIGHT[latest.status] ?? 0;
    if (weight === 0) continue;
    const impact = p.impactValue * weight;
    total += impact;
    breakdown.push({
      name: `${p.firstName} ${p.lastName}`.trim(),
      status: latest.status,
      impact,
    });
  }
  return { total, breakdown };
}
