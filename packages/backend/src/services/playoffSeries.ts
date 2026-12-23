// Shared playoff-series helpers. Originally lived inline in
// `routes/games.ts` for the upcoming-games slate; extracted here so
// the best-bets / matchup / scheduler code paths can apply the same
// "drop closed-series Game-N-if-necessary placeholders" logic without
// duplicating the H2H tally.

import type { PrismaClient } from "@prisma/client";
import { isEloFinal } from "./analytics/eloEngine";

// Match the playoff adjustment horizon. Anchor each series on its own
// fixture so historical slates never depend on today's date.
export const SERIES_WINDOW_MS = 45 * 86_400_000;
function seriesBounds(rows: Array<{ date?: Date }>) {
  const now = Date.now();
  const times = rows.map(r => r.date?.getTime() ?? now);
  return { gte: new Date(Math.min(...times) - SERIES_WINDOW_MS), lte: new Date(Math.max(...times)) };
}


// NBA's externalId encodes game type. `00X` prefix:
//   002 = regular season
//   004 = playoffs
// We need this distinction because regular-season meetings between two
// playoff teams should NOT count toward series wins — without that
// filter, a regular-season blowout from earlier in the same calendar
// window prematurely closes a live playoff series.
export function isPlayoffGame(extId: string): boolean {
  return /(?:^|_)004\d/.test(extId);
}

// Drop "if necessary" playoff games whose series has already ended.
// Logic: tally prior playoff H2H wins per team-pair; if either
// team in an unplayed playoff game has 4+ wins, drop it. Played games
// (with scores) and regular-season games always pass through.
//
// Caller-side: pass the unfiltered game list and await the result.
// Cheap — one indexed read of recent games for the relevant teams.
export async function filterClosedPlayoffSeries<
  T extends {
    id: string;
    date?: Date;
    homeScore: number | null;
    awayScore: number | null;
    homeTeamId: string;
    awayTeamId: string;
    externalId: string;
  },
>(prisma: PrismaClient, rows: T[], asOf = new Date()): Promise<T[]> {
  const unplayed = rows.filter((g) => g.homeScore == null || g.awayScore == null);
  const playoffUnplayed = unplayed.filter((g) => isPlayoffGame(g.externalId));
  if (playoffUnplayed.length === 0) return rows;
  const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const pairs = new Set<string>();
  for (const g of playoffUnplayed) pairs.add(pairKey(g.homeTeamId, g.awayTeamId));
  const bounds = seriesBounds(playoffUnplayed);
  const teamIds = new Set<string>();
  for (const g of playoffUnplayed) {
    teamIds.add(g.homeTeamId);
    teamIds.add(g.awayTeamId);
  }
  const recent = await prisma.game.findMany({
    where: {
      date: { gte: bounds.gte, lt: new Date(Math.min(+bounds.lte, +asOf, Date.now())) },
      homeScore: { not: null },
      awayScore: { not: null },
      homeTeamId: { in: Array.from(teamIds) },
      awayTeamId: { in: Array.from(teamIds) },
    },
    select: {
      externalId: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
  });
  const byPair = new Map<string, typeof recent>();
  for (const game of recent) {
    if (!isPlayoffGame(game.externalId) || !isEloFinal(game)) continue;
    const key = pairKey(game.homeTeamId, game.awayTeamId);
    if (!pairs.has(key)) continue;
    const games = byPair.get(key) ?? [];
    games.push(game);
    byPair.set(key, games);
  }
  return rows.filter((g) => {
    if (g.homeScore != null && g.awayScore != null) return true;
    if (!isPlayoffGame(g.externalId)) return true;
    const tip = g.date?.getTime() ?? Date.now();
    const wins = new Map<string, number>();
    for (const prior of byPair.get(pairKey(g.homeTeamId, g.awayTeamId)) ?? []) {
      if (+prior.date >= tip || +prior.date < tip - SERIES_WINDOW_MS) continue;
      const winner = prior.homeScore! > prior.awayScore! ? prior.homeTeamId : prior.awayTeamId;
      const count = (wins.get(winner) ?? 0) + 1;
      if (count >= 4) return false;
      wins.set(winner, count);
    }
    return true;
  });
}

// Series-context label for a playoff game. Used by the Upcoming tab to
// disambiguate consecutive games of the same series (which otherwise
// render as identical "DET @ CLE · 7:00 PM ET" tiles two nights in a
// row — users see the matchup, remember last night's result, and assume
// the page is showing a stale game).
export interface SeriesContext {
  // 1-indexed position of this game within the series, computed by
  // sorting all H2H playoff games between the two teams chronologically.
  // Includes both played and unplayed games so Game 7 placeholders
  // numerically follow Game 6 even before either has tipped off.
  gameNumber: number;
  // Wins for THIS game's home/away team (within the current series).
  // These flip when the home/away config swaps between games — what's
  // reported is consistent with the rendering perspective.
  homeWins: number;
  awayWins: number;
  // Team abbreviation of the series leader, or null when tied.
  leaderAbbr: string | null;
  // Short description for the chip: "CLE LEADS 3-2", "TIED 2-2",
  // or "" before Game 1 has been played. Caller decides whether to
  // pair with "GAME N" or render standalone.
  description: string;
}

export async function computeSeriesContexts<
  T extends {
    id: string;
    date?: Date;
    homeTeamId: string;
    awayTeamId: string;
    externalId: string;
  } & ({ homeTeam: { id: string; abbreviation: string } } | { homeTeam: { abbreviation: string } }),
>(prisma: PrismaClient, rows: T[]): Promise<Map<string, SeriesContext>> {
  const out = new Map<string, SeriesContext>();
  const playoffRows = rows.filter((r) => isPlayoffGame(r.externalId));
  if (playoffRows.length === 0) return out;

  // Include earlier placeholders when determining each scheduled game number.
  const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const teamIds = new Set<string>();
  for (const r of playoffRows) {
    teamIds.add(r.homeTeamId);
    teamIds.add(r.awayTeamId);
  }
  const bounds = seriesBounds(playoffRows);
  const allGames = await prisma.game.findMany({
    where: {
      date: bounds,
      homeTeamId: { in: Array.from(teamIds) },
      awayTeamId: { in: Array.from(teamIds) },
    },
    select: {
      id: true,
      date: true,
      externalId: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: [{date:"asc"}, {id:"asc"}],
  });

  // Group by team-pair, playoff games only.
  const byPair = new Map<string, typeof allGames>();
  for (const g of allGames) {
    if (!isPlayoffGame(g.externalId)) continue;
    const k = pairKey(g.homeTeamId, g.awayTeamId);
    const arr = byPair.get(k) ?? [];
    arr.push(g);
    byPair.set(k, arr);
  }

  for (const r of playoffRows) {
    const k = pairKey(r.homeTeamId, r.awayTeamId);
    const target = r.date?.getTime() ?? Date.now();
    const seriesGames = byPair.get(k)?.filter(g => +g.date >= target - SERIES_WINDOW_MS && +g.date <= target);
    if (!seriesGames || seriesGames.length === 0) continue;

    const idx = seriesGames.findIndex((g) => g.id === r.id);
    if (idx === -1) continue;
    const gameNumber = idx + 1;

    // Count wins ONLY from games strictly before this one in the
    // chronological list. The leader/tied label always reflects state
    // ENTERING this game, never after, so the chip remains correct for
    // the currently-displayed tile even as later games finalize.
    let homeWins = 0;
    let awayWins = 0;
    for (let i = 0; i < idx; i++) {
      const sg = seriesGames[i];
      if (sg.date >= seriesGames[idx].date || +sg.date >= Date.now() || !isEloFinal(sg)) continue;
      const winnerId = sg.homeScore! > sg.awayScore! ? sg.homeTeamId : sg.awayTeamId;
      if (winnerId === r.homeTeamId) homeWins++;
      else if (winnerId === r.awayTeamId) awayWins++;
    }

    let leaderAbbr: string | null = null;
    let description = "";
    // We need the abbreviations for description text — pull from the
    // joined teams if present, fall back to empty string (caller can
    // also include abbreviations on `r` and we'd read from there).
    const homeAbbr =
      ("homeTeam" in r && r.homeTeam && typeof r.homeTeam.abbreviation === "string"
        ? r.homeTeam.abbreviation
        : seriesGames[idx]?.homeTeam?.abbreviation) ?? "";
    const awayAbbr =
      seriesGames[idx]?.awayTeam?.abbreviation ?? "";

    if (homeWins > awayWins) {
      leaderAbbr = homeAbbr;
      description = `${homeAbbr} LEADS ${homeWins}-${awayWins}`;
    } else if (awayWins > homeWins) {
      leaderAbbr = awayAbbr;
      description = `${awayAbbr} LEADS ${awayWins}-${homeWins}`;
    } else if (homeWins > 0) {
      description = `TIED ${homeWins}-${awayWins}`;
    }
    // If homeWins === 0 and awayWins === 0, description stays "" —
    // it's Game 1, no series context to report yet.

    out.set(r.id, { gameNumber, homeWins, awayWins, leaderAbbr, description });
  }

  return out;
}
