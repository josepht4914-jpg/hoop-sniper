// Selects the top picks for the daily X post slate.
//
// Strategy: walk every upcoming game in the next ~36h, pull its cached
// MatchupAnalysis, expand each player's StatProjection rows, and score them by
// (strengthTier × edge magnitude). Strength tiers come from the same banding
// the admin tab uses, so what posts on X matches what shows in the picks UI.
//
// Filters:
//   - bookLine must exist (no fake baseline-proxy posts)
//   - skip players we've posted in the last `dedupeWindowDays` (default 5)
//   - skip exact (player, stat, game) tuples we've ever posted
//   - skip games that have already started

import type { PrismaClient } from "@prisma/client";

export type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

// Same numbers admin.ts uses — keep these in sync. `strong` is the gap
// between modelMid and bookLine that earns a STRONG label, etc.
export const STAT_STRENGTH_BANDS: Record<StatKind, { strong: number; moderate: number; label: string }> = {
  points: { strong: 4, moderate: 2.5, label: "PTS" },
  rebounds: { strong: 1.6, moderate: 1.0, label: "REB" },
  assists: { strong: 1.6, moderate: 1.0, label: "AST" },
  threes: { strong: 0.9, moderate: 0.6, label: "3PM" },
  pra: { strong: 4.5, moderate: 3.0, label: "PRA" },
};

// High-conviction filter thresholds. A pick survives only when at least
// HIGH_CONVICTION_MIN_FACTORS of its factors push the same direction
// as the recommended side, AND each of those factors has |delta| ≥
// HIGH_CONVICTION_FACTOR_FLOOR (in stat units). The model emits ~10
// factors per projection, most of which round to noise in either
// direction; requiring multi-factor agreement filters out picks where
// the edge comes from a single noisy signal. Defaults tuned so a
// "Heating up + Favorable matchup + Teammate out" pick survives but a
// "single Heating up factor barely meeting threshold" pick doesn't.
export const HIGH_CONVICTION_MIN_FACTORS = 2;
export const HIGH_CONVICTION_FACTOR_FLOOR = 0.5;

// Minimum recent log sample. The last-7 baseline (and every recency
// factor that reads from it) is meaningless when we have <5 logged
// games for the player — projection effectively falls back to season
// average and the "edge" is more model-noise than real read on form.
export const MIN_LOGGED_GAMES_FOR_PICK = 5;

// Pure helper exposed for unit tests. Returns true when the pick
// passes the high-conviction gate. Strong-tier picks bypass the
// multi-factor requirement (the raw edge is already large enough
// that single-factor reasoning is acceptable), but every pick still
// needs the minimum log sample.
export function passesHighConvictionGate(input: {
  tier: "strong" | "moderate" | "lean";
  side: "over" | "under";
  factors: Array<{ delta: number }>;
  loggedGameCount: number;
}): boolean {
  if (input.loggedGameCount < MIN_LOGGED_GAMES_FOR_PICK) return false;
  if (input.tier === "strong") return true;
  const agreeing = input.factors.filter((f) => {
    if (Math.abs(f.delta) < HIGH_CONVICTION_FACTOR_FLOOR) return false;
    return input.side === "over" ? f.delta > 0 : f.delta < 0;
  });
  return agreeing.length >= HIGH_CONVICTION_MIN_FACTORS;
}

export interface SelectedPick {
  gameId: string;
  gameDate: Date;
  matchup: string; // "OKC @ MIN"
  homeTeamAbbr: string;
  awayTeamAbbr: string;
  player: {
    id: string;
    name: string;
    teamAbbr: string;
    headshotUrl: string | null;
  };
  stat: StatKind;
  statLabel: string; // PTS / REB / AST / 3PM / PRA
  bookLine: number;
  bookSource: string;
  modelMid: number;
  modelLow: number;
  modelHigh: number;
  side: "over" | "under";
  edge: number; // signed: positive when modelMid > bookLine
  edgeMagnitude: number;
  strengthTier: "strong" | "moderate" | "lean";
  // Raw projection factor list from the model — top 3 used in tweet copy.
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Last-N per-stat averages, for the chart card.
  last10: number | null;
  last5: number | null;
  last3: number | null;
  // Last 10 game-by-game logs of this stat — used to render the bar chart
  // on the post image. Empty when we have no per-game logs.
  recentGames: Array<{ value: number; label: string }>;
}

interface PlayerProjectionShape {
  playerId: string;
  name: string;
  team: "home" | "away";
  teamAbbr?: string;
  headshotUrl?: string | null;
  factors?: Array<{ label: string; delta: number; detail: string }>;
  projections?: Array<{
    stat: StatKind;
    baseline: number;
    low: number;
    mid: number;
    high: number;
    leaning: "over" | "under" | "neutral";
    factors?: Array<{ label: string; delta: number; detail: string }>;
    last10?: number;
    last5?: number;
    last3?: number;
    bookLine?: { value: number; book: string; capturedAt: string } | null;
  }>;
}

export interface SelectorOptions {
  // How many picks to return (default 3)
  count?: number;
  // Sliding window for game search — anything within this many hours of `now`.
  // Defaults to 36 so posts at 1pm CT can choose from same-day evening games.
  horizonHours?: number;
  // Don't post the same player twice within this many days.
  dedupeWindowDays?: number;
  // Override "now" for testing.
  now?: Date;
  // Allow games that have already tipped (homeScore !== null) when true.
  // The default flow targets pre-tip posting where the prop window is still
  // open; setting this true relaxes the filter so admin can fire a post
  // mid-action (for content marketing) or after a delayed scheduler run.
  // When true, the past-cutoff also widens from 30min to 4h to catch games
  // that started earlier the same evening.
  includeStartedGames?: boolean;
}

export async function selectTopPicks(
  prisma: PrismaClient,
  options: SelectorOptions = {},
): Promise<SelectedPick[]> {
  const count = options.count ?? 3;
  const horizonHours = options.horizonHours ?? 36;
  const dedupeWindowDays = options.dedupeWindowDays ?? 5;
  const now = options.now ?? new Date();
  const includeStartedGames = options.includeStartedGames ?? false;

  // 1) Upcoming games inside the horizon. Default flow excludes in-progress
  //    games (homeScore not null) since the prop window has effectively
  //    closed by then. When includeStartedGames is set, we widen the
  //    past-cutoff and drop the homeScore filter so games tipping in the
  //    last few hours are eligible — used for one-off admin fires at
  //    evening hours when the day's slate is already mid-action.
  const horizon = new Date(now.getTime() + horizonHours * 3_600_000);
  const pastGraceMs = includeStartedGames ? 4 * 3_600_000 : 30 * 60_000;
  const cutoffPast = new Date(now.getTime() - pastGraceMs);
  const games = await prisma.game.findMany({
    where: includeStartedGames
      ? { date: { gte: cutoffPast, lte: horizon } }
      : { date: { gte: cutoffPast, lte: horizon }, homeScore: null },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: {
        select: { playerProjections: true, generatedAt: true },
        orderBy: { generatedAt: "desc" },
        take: 1,
      },
    },
    orderBy: { date: "asc" },
  });
  if (games.length === 0) return [];

  // 2) Recent picks for dedupe — don't pitch the same player two days in
  //    a row. We dedupe on player (cross-stat) since pitching the same guy
  //    on different props on consecutive days reads as repetitive too.
  //
  // Only "sent" rows count toward dedupe. "skipped" rows (dry-runs from
  // admin previews + the digest scheduler's no-op dry-runs) and "failed"
  // rows (Resend / API failures that never reached an audience) shouldn't
  // burn a pick's eligibility for the actual next-day post. Previous
  // behaviour included "skipped" which made repeated /digest/send dry-runs
  // leave the next live fire with zero picks.
  const recentPicks = await prisma.dailyPick.findMany({
    where: {
      emailedAt: { gte: new Date(now.getTime() - dedupeWindowDays * 86_400_000) },
      status: "sent",
    },
    select: { playerId: true, stat: true, gameId: true },
  });
  const recentPlayerIds = new Set(recentPicks.map((p) => p.playerId));
  const everPostedTuples = new Set(recentPicks.map((p) => `${p.playerId}::${p.stat}::${p.gameId}`));

  // 3) Per-player game logs (for the bar chart on the card). One query for
  //    all players we're considering, indexed locally.
  const candidatePlayerIds = new Set<string>();
  for (const g of games) {
    const proj = ((g.matchupAnalyses[0]?.playerProjections ?? []) as unknown) as PlayerProjectionShape[];
    for (const p of proj) candidatePlayerIds.add(p.playerId);
  }
  const recentLogs = candidatePlayerIds.size
    ? await prisma.playerGameLog.findMany({
        where: {
          playerId: { in: Array.from(candidatePlayerIds) },
          minutes: { gt: 0 },
          game: { date: { lt: now, gte: new Date(now.getTime() - 75 * 86_400_000) } },
        },
        orderBy: { game: { date: "desc" } },
        select: {
          playerId: true,
          points: true,
          rebounds: true,
          assists: true,
          threesMade: true,
          game: { select: { date: true, homeTeamId: true, awayTeamId: true } },
          player: { select: { teamId: true } },
        },
      })
    : [];
  const logsByPlayer = new Map<string, typeof recentLogs>();
  for (const l of recentLogs) {
    const arr = logsByPlayer.get(l.playerId) ?? [];
    arr.push(l);
    logsByPlayer.set(l.playerId, arr);
  }

  // 4) Score every (player, stat) candidate.
  const candidates: SelectedPick[] = [];
  for (const g of games) {
    const analysis = g.matchupAnalyses[0];
    if (!analysis) continue;
    const projections = ((analysis.playerProjections ?? []) as unknown) as PlayerProjectionShape[];
    for (const pp of projections) {
      if (recentPlayerIds.has(pp.playerId)) continue;
      const teamAbbr = pp.team === "home" ? g.homeTeam.abbreviation : g.awayTeam.abbreviation;
      for (const sp of pp.projections ?? []) {
        if (!sp.bookLine || !Number.isFinite(sp.bookLine.value)) continue;
        const tupleKey = `${pp.playerId}::${sp.stat}::${g.id}`;
        if (everPostedTuples.has(tupleKey)) continue;

        const bookLine = sp.bookLine.value;
        const edge = sp.mid - bookLine;
        const edgeMag = Math.abs(edge);
        if (edgeMag < 0.1) continue; // skip neutral; not worth posting

        const bands = STAT_STRENGTH_BANDS[sp.stat];
        if (!bands) continue;
        const tier: "strong" | "moderate" | "lean" =
          edgeMag >= bands.strong ? "strong" : edgeMag >= bands.moderate ? "moderate" : "lean";

        // Build the chart data: last 10 game values for THIS stat.
        const playerLogs = (logsByPlayer.get(pp.playerId) ?? []).slice(0, 10);
        const recentGames = playerLogs.map((log) => ({
          value: actualForStat(sp.stat, log),
          label: shortGameLabel(log.game.date, log.game.homeTeamId, log.game.awayTeamId, log.player.teamId),
        }));

        // High-conviction filter — uses the pure helper so unit tests
        // can validate the same gate the production path enforces.
        if (
          !passesHighConvictionGate({
            tier,
            side: edge >= 0 ? "over" : "under",
            factors: sp.factors ?? pp.factors ?? [],
            loggedGameCount: playerLogs.length,
          })
        ) {
          continue;
        }

        candidates.push({
          gameId: g.id,
          gameDate: g.date,
          matchup: `${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}`,
          homeTeamAbbr: g.homeTeam.abbreviation,
          awayTeamAbbr: g.awayTeam.abbreviation,
          player: {
            id: pp.playerId,
            name: pp.name,
            teamAbbr: teamAbbr,
            headshotUrl: pp.headshotUrl ?? null,
          },
          stat: sp.stat,
          statLabel: bands.label,
          bookLine,
          bookSource: sp.bookLine.book,
          modelMid: sp.mid,
          modelLow: sp.low,
          modelHigh: sp.high,
          side: edge >= 0 ? "over" : "under",
          edge,
          edgeMagnitude: edgeMag,
          strengthTier: tier,
          factors: sp.factors ?? pp.factors ?? [],
          last10: sp.last10 ?? null,
          last5: sp.last5 ?? null,
          last3: sp.last3 ?? null,
          recentGames,
        });
      }
    }
  }

  // 5) Sort: tier > edge magnitude. Then take the top N — but spread across
  //    different players so we don't post 3 picks for the same star.
  candidates.sort((a, b) => {
    const tierRank = { strong: 0, moderate: 1, lean: 2 };
    const tierDiff = tierRank[a.strengthTier] - tierRank[b.strengthTier];
    if (tierDiff !== 0) return tierDiff;
    return b.edgeMagnitude - a.edgeMagnitude;
  });

  const picked: SelectedPick[] = [];
  const seenPlayers = new Set<string>();
  for (const c of candidates) {
    if (seenPlayers.has(c.player.id)) continue;
    picked.push(c);
    seenPlayers.add(c.player.id);
    if (picked.length >= count) break;
  }
  return picked;
}

function actualForStat(
  stat: StatKind,
  log: { points: number; rebounds: number; assists: number; threesMade: number },
): number {
  switch (stat) {
    case "points": return log.points;
    case "rebounds": return log.rebounds;
    case "assists": return log.assists;
    case "threes": return log.threesMade;
    case "pra": return log.points + log.rebounds + log.assists;
  }
}

// Short label for a chart x-axis tick: "vs OKC" or "@ LAL" — the OPPONENT
// abbreviation isn't in the row's selected fields here so we fall back to a
// game date if we can't infer it cleanly.
function shortGameLabel(
  date: Date,
  homeTeamId: string,
  awayTeamId: string,
  selfTeamId: string | null,
): string {
  if (!selfTeamId) {
    // Fallback to date "MMM D" — caller can still draw the bar.
    return monthDay(date);
  }
  const isHome = homeTeamId === selfTeamId;
  void isHome;
  // We only have IDs here — a proper opponent abbreviation lookup is in the
  // pickSelector callers if they want it. For the X card we render dates
  // since labels would otherwise need a team-abbr index.
  return monthDay(date);
}

function monthDay(date: Date): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(date);
}
