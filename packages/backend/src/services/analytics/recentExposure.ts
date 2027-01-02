import { priorFinals } from "./scoreEligibility";
// Tracks how much of a shooter's recent baseline window was already
// exposed to a given condition, so projection-time factors can avoid
// double-counting whatever's already baked into the recent average.
//
// The motivating bug: the projection's `mid` is the shooter's last-7
// PPG (or similar). If we then layer "Tough defender: Gobert -7.9" on
// top, but Jokić has played Minnesota (with Gobert) 5 of his last 7
// games, that −7.9 was ALREADY priced into the −7 baseline. Adding it
// again undershoots tonight's projection by ~5 pts.
//
// General rule per factor: scale the per-game delta by
//   delta_residual = delta × (1 − exposure)
// where `exposure` ∈ [0,1] is the fraction of the baseline window that
// already encoded the condition. Examples:
//   - exposureToDefender(Gobert): 5/7 = 0.71 → apply 29% of −7.9
//   - exposureToTeammateOut(Watson): 7/7 = 1.0 → apply 0%
//   - exposureToOpponent(MIN): 5/7 = 0.71 → apply 29% of opp-defense factor
//
// The expensive part is loading the context (3 small Prisma queries);
// once loaded, all `exposureXxx()` calls are pure in-memory work, so
// callers compute exposure for many factors against one shared context.

import type { PrismaClient } from "@prisma/client";

// Default baseline window. Mirrors the last-7 window the rest of the
// projection treats as the primary recency baseline.
const DEFAULT_WINDOW = 7;

// Defender exposure threshold — only count a game toward exposure if
// the defender accumulated at least this many partial possessions on
// the shooter. Below ~3p the defender barely guarded them.
const DEFENDER_MIN_POSSESSIONS = 3;

export interface RecentBaselineGame {
  gameId: string;
  date: Date;
  isHome: boolean;
  opponentTeamId: string;
  shooterTeamId: string | null;
  // Optional schedule-context flags. Populated when
  // TeamScheduleContext rows exist for the player's team. Null when
  // the schedule-context row is missing — exposure helpers treat
  // missing data as "condition not present" (conservative, no false
  // exposure inflation).
  altitudeFlag?: boolean | null;
  isDayGame?: boolean | null;
  roadTripLeg?: number | null;
  daysOfRest?: number | null;
}

export interface RecentBaselineContext {
  playerId: string;
  // Most-recent finished games first.
  games: RecentBaselineGame[];
  // gameId → set of teammate playerIds who played in that game (had
  // a PlayerGameLog row). Used to detect "this teammate was OUT" by
  // negation.
  teammatePresence: Map<string, Set<string>>;
  // gameId → set of OPPONENT playerIds who played in that game with
  // ≥15 minutes. Used by exposureToOpponentPlayer for the double-dip
  // gate on OpponentPresenceEffect.
  opponentPresence: Map<string, Set<string>>;
  // gameId → set of defenderIds who guarded this shooter in that game
  // with ≥ DEFENDER_MIN_POSSESSIONS partial possessions. Sourced from
  // player_defender_matchups.
  defenderPresence: Map<string, Set<string>>;
}

const EMPTY_CONTEXT: RecentBaselineContext = {
  playerId: "",
  games: [],
  teammatePresence: new Map(),
  opponentPresence: new Map(),
  defenderPresence: new Map(),
};

async function recentGames(
  prisma: PrismaClient, playerId: string, windowSize: number, asOf: Date,
): Promise<RecentBaselineGame[]> {
  const logs = await prisma.playerGameLog.findMany({
    where: {
      playerId,
      minutes: { gt: 0 },
      game: priorFinals(new Date(Math.min(+asOf, Date.now()))),
    },
    select: {
      gameId: true,
      game: {
        select: {
          id: true,
          date: true,
          homeTeamId: true,
          awayTeamId: true,
        },
      },
    },
    orderBy: { game: { date: "desc" } },
    take: windowSize,
  });
  if (logs.length === 0) return [];

  const player = await prisma.player.findUnique({
    where: { id: playerId },
    select: { teamId: true },
  });
  const shooterTeamId = player?.teamId ?? null;

  // Without player-at-game roster history, omit unmatched games from
  // contextual adjustments. Never assume a traded player was on the road.
  return logs.filter(l => shooterTeamId && (
    shooterTeamId === l.game.homeTeamId || shooterTeamId === l.game.awayTeamId
  )).map((l) => {
    const isHome = shooterTeamId === l.game.homeTeamId;
    return {
      gameId: l.gameId,
      date: l.game.date,
      isHome,
      opponentTeamId: isHome ? l.game.awayTeamId : l.game.homeTeamId,
      shooterTeamId,
    };
  });
}

export async function loadRecentBaselineContext(
  prisma: PrismaClient,
  playerId: string,
  windowSize = DEFAULT_WINDOW,
  // Upper bound — only games BEFORE this date are considered. Same
  // back-test leakage concern as scenarioBaseline: without an explicit
  // upper bound, a future-game projection in a replay path could
  // include the predicted game's own data. In live production this is
  // just `new Date()` (now), so prod is unchanged. Caller passes the
  // game.date when projecting a specific game.
  asOf: Date = new Date(),
  selected?: readonly RecentBaselineGame[],
): Promise<RecentBaselineContext> {
  const cutoff = new Date(Math.min(+asOf, Date.now()));
  // Reuse the exact seven appearances whose minutes passed the baseline
  // filter. This also saves the log and roster lookups for every shooter.
  const games = selected
    ? selected.slice(0, windowSize).filter(g => g.date < cutoff && g.shooterTeamId).map(g => ({ ...g }))
    : await recentGames(prisma, playerId, windowSize, cutoff);
  const shooterTeamId = games[0]?.shooterTeamId;
  if (!games.length) return { ...EMPTY_CONTEXT, playerId };
  const gameIds = games.map((g) => g.gameId);
  const opponentByGame = new Map(games.map(g => [g.gameId, g.opponentTeamId]));

  // Pull every PlayerGameLog row for these games — we'll filter to the
  // shooter's team to identify teammates who played.
  const teammateLogs = await prisma.playerGameLog.findMany({
    where: { gameId: { in: gameIds }, minutes: { gt: 0 } },
    select: { playerId: true, gameId: true, minutes: true, player: { select: { teamId: true } } },
  });
  const teammatePresence = new Map<string, Set<string>>();
  const opponentPresence = new Map<string, Set<string>>();
  for (const g of games) {
    teammatePresence.set(g.gameId, new Set());
    opponentPresence.set(g.gameId, new Set());
  }
  // Same query result populates both maps. Same-team players →
  // teammatePresence; other-team players → opponentPresence (used for
  // the OpponentPresenceEffect double-dip gate).
  for (const log of teammateLogs) {
    if (!(log.minutes > 0)) continue;
    if (log.player.teamId === shooterTeamId) {
      teammatePresence.get(log.gameId)?.add(log.playerId);
    } else if (log.minutes >= 15 && log.player.teamId === opponentByGame.get(log.gameId)) {
      opponentPresence.get(log.gameId)?.add(log.playerId);
    }
  }

  // Defender matchups for these games where this shooter was the
  // offensive player. Skips dust matchups (< DEFENDER_MIN_POSSESSIONS)
  // — a defender who guarded for 1 partial possession isn't materially
  // baked into the baseline.
  const matchups = await prisma.playerDefenderMatchup.findMany({
    where: {
      gameId: { in: gameIds },
      shooterId: playerId,
      partialPossessions: { gte: DEFENDER_MIN_POSSESSIONS },
    },
    select: { gameId: true, defenderId: true },
  });
  const defenderPresence = new Map<string, Set<string>>();
  for (const g of games) defenderPresence.set(g.gameId, new Set());
  for (const m of matchups) {
    defenderPresence.get(m.gameId)?.add(m.defenderId);
  }

  // Schedule context per (game, shooter's team) — drives the
  // altitude / road-trip / day-game exposure helpers. Missing rows
  // are tolerated; the helpers treat missing data as "condition not
  // present" so exposure stays at 0 (no false dampening).
  if (shooterTeamId) {
    const scheduleRows = await prisma.teamScheduleContext.findMany({
      where: { gameId: { in: gameIds }, teamId: shooterTeamId },
      select: {
        gameId: true,
        altitudeFlag: true,
        isDayGame: true,
        roadTripLeg: true,
        daysOfRest: true,
      },
    });
    const schedByGame = new Map<string, (typeof scheduleRows)[number]>();
    for (const s of scheduleRows) schedByGame.set(s.gameId, s);
    for (const g of games) {
      const s = schedByGame.get(g.gameId);
      if (!s) continue;
      g.altitudeFlag = s.altitudeFlag;
      g.isDayGame = s.isDayGame;
      g.roadTripLeg = s.roadTripLeg;
      g.daysOfRest = s.daysOfRest;
    }
  }

  return { playerId, games, teammatePresence, opponentPresence, defenderPresence };
}

// Fraction of the recent baseline window where this defender already
// guarded the shooter (≥3 partial possessions). 1.0 means the defender
// has been in every recent game; 0 means never.
export function exposureToDefender(
  ctx: RecentBaselineContext,
  defenderId: string,
): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (ctx.defenderPresence.get(g.gameId)?.has(defenderId)) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent baseline window where this teammate was already
// OUT (no PlayerGameLog row for them on the shooter's team). 1.0 means
// they've been out for the entire window; 0 means they played every
// recent game.
export function exposureToTeammateOut(
  ctx: RecentBaselineContext,
  teammateId: string,
): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (!ctx.teammatePresence.get(g.gameId)?.has(teammateId)) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent baseline games where this OPPOSING player was
// on the floor (had a PlayerGameLog row in the same game). Used to
// scale-down the OpponentPresenceEffect factor: if the beneficiary
// has played this opp 3 of last 7 games (e.g., they're in a playoff
// series), those games' suppressed/boosted output is ALREADY in the
// recent baseline median. Applying the pair-effect at full magnitude
// would double-count the matchup's influence. Standard residual
// formula: applied_delta = pair_delta × (1 - exposure).
//
// `oppPlayerIdsByGame` is built at the same time as teammatePresence
// — for each recent game, the set of OPPOSING-team playerIds who
// had a PlayerGameLog row (i.e., played meaningful minutes).
export function exposureToOpponentPlayer(
  ctx: RecentBaselineContext,
  opponentPlayerId: string,
): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (ctx.opponentPresence.get(g.gameId)?.has(opponentPlayerId)) n++;
  }
  return n / ctx.games.length;
}

// Was this teammate IN for the most-recent N games? Used as a recency
// gate on the "Teammate returns" factor: if the player has been back
// for the immediate stretch (e.g., last 2-3 games), the recent
// baseline has already integrated their presence, so suppressing
// further would double-correct.
//
// Concrete failure mode this catches: Wemby missed 4/13 and 4/25 but
// played 4/20, 4/22, 4/26, 4/29 (tonight). Flat exposure says 2/7 =
// 29% → factor fires with -0.6 PPG suppression on Vassell. But Wemby
// played the IMMEDIATE last 2 games, so the baseline knows he's back
// — the suppression is unjustified. With this gate at lookback=3 we
// see Wemby IN for 2 of 3 most-recent (66%), still above the default
// 0.5 threshold, so the factor would skip.
export function teammateRecentlyPresent(
  ctx: RecentBaselineContext,
  teammateId: string,
  lookback = 3,
  threshold = 0.5,
): boolean {
  if (ctx.games.length === 0 || lookback <= 0) return true; // no data → don't fire spurious factor
  const window = ctx.games.slice(0, Math.min(lookback, ctx.games.length));
  let inCount = 0;
  for (const g of window) {
    if (ctx.teammatePresence.get(g.gameId)?.has(teammateId)) inCount++;
  }
  return inCount / window.length > threshold;
}

// Fraction of recent games against this same opponent. Captures
// double-counting for opponent-defense / pace / opp-allowed factors.
export function exposureToOpponent(
  ctx: RecentBaselineContext,
  opponentTeamId: string,
): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (g.opponentTeamId === opponentTeamId) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent games at the SAME side (home/away) we're projecting.
// E.g., projecting home with 6/7 recent games at home → exposure 0.86,
// so the home-court factor should apply only the 14% residual.
export function exposureSameVenueSide(
  ctx: RecentBaselineContext,
  projectingHome: boolean,
): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (g.isHome === projectingHome) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent games played at altitude (visiting team only).
// When the player has been at altitude for 3+ of last 7 games, their
// recent baseline already encodes whatever altitude effect there is;
// the "Altitude (visitor)" factor should fire only on the residual.
export function exposureToAltitude(ctx: RecentBaselineContext): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (g.altitudeFlag === true) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent games that were day games (tip < 17:00 local).
// Symmetric to exposureSameVenueSide — tonight's projection only
// adjusts when the upcoming day-game-ness differs from recent baseline.
export function exposureToDayGame(
  ctx: RecentBaselineContext,
  projectingDayGame: boolean,
): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (g.isDayGame === projectingDayGame) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent games where the team was on a long road trip
// (roadTripLeg ≥ 4 — i.e., 4th+ consecutive road game). Used to dampen
// the "Long road trip leg" factor when the baseline already reflects
// fatigue from a current trip.
export function exposureToLongRoadTrip(ctx: RecentBaselineContext): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if ((g.roadTripLeg ?? 0) >= 4) n++;
  }
  return n / ctx.games.length;
}

// Fraction of recent games that were back-to-backs (rest=0). Used to
// scale the existing "Back-to-back" factor when the player has been
// in a B2B-heavy stretch — the baseline already prices in the fatigue.
export function exposureToBackToBack(ctx: RecentBaselineContext): number {
  if (ctx.games.length === 0) return 0;
  let n = 0;
  for (const g of ctx.games) {
    if (g.daysOfRest === 0) n++;
  }
  return n / ctx.games.length;
}
