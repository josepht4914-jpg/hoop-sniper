// Shared playoff-series helpers. Originally lived inline in
// `routes/games.ts` for the upcoming-games slate; extracted here so
// the best-bets / matchup / scheduler code paths can apply the same
// "drop closed-series Game-N-if-necessary placeholders" logic without
// duplicating the H2H tally.

import type { PrismaClient } from "@prisma/client";

// NBA's externalId encodes game type. `00X` prefix:
//   002 = regular season
//   004 = playoffs
// We need this distinction because regular-season meetings between two
// playoff teams should NOT count toward series wins — without that
// filter, a regular-season blowout from earlier in the same calendar
// window prematurely closes a live playoff series.
function isPlayoffGame(extId: string): boolean {
  return /(?:^|_)004\d/.test(extId);
}

// Drop "if necessary" playoff games whose series has already ended.
// Logic: tally last-30-day playoff H2H wins per team-pair; if either
// team in an unplayed playoff game has 4+ wins, drop it. Played games
// (with scores) and regular-season games always pass through.
//
// Caller-side: pass the unfiltered game list and await the result.
// Cheap — one indexed read of recent games for the relevant teams.
export async function filterClosedPlayoffSeries<
  T extends {
    id: string;
    homeScore: number | null;
    awayScore: number | null;
    homeTeamId: string;
    awayTeamId: string;
    externalId: string;
  },
>(prisma: PrismaClient, rows: T[]): Promise<T[]> {
  const unplayed = rows.filter((g) => g.homeScore == null || g.awayScore == null);
  const playoffUnplayed = unplayed.filter((g) => isPlayoffGame(g.externalId));
  if (playoffUnplayed.length === 0) return rows;
  const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const pairs = new Set<string>();
  for (const g of playoffUnplayed) pairs.add(pairKey(g.homeTeamId, g.awayTeamId));
  const since = new Date(Date.now() - 30 * 86_400_000);
  const teamIds = new Set<string>();
  for (const g of playoffUnplayed) {
    teamIds.add(g.homeTeamId);
    teamIds.add(g.awayTeamId);
  }
  const recent = await prisma.game.findMany({
    where: {
      date: { gte: since },
      homeScore: { not: null },
      awayScore: { not: null },
      homeTeamId: { in: Array.from(teamIds) },
      awayTeamId: { in: Array.from(teamIds) },
    },
    select: {
      externalId: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
  });
  const winsByPairAndTeam = new Map<string, Map<string, number>>();
  for (const g of recent) {
    if (!isPlayoffGame(g.externalId)) continue;
    const k = pairKey(g.homeTeamId, g.awayTeamId);
    if (!pairs.has(k)) continue;
    const winner = (g.homeScore ?? 0) > (g.awayScore ?? 0) ? g.homeTeamId : g.awayTeamId;
    const inner = winsByPairAndTeam.get(k) ?? new Map<string, number>();
    inner.set(winner, (inner.get(winner) ?? 0) + 1);
    winsByPairAndTeam.set(k, inner);
  }
  return rows.filter((g) => {
    if (g.homeScore != null && g.awayScore != null) return true;
    if (!isPlayoffGame(g.externalId)) return true;
    const k = pairKey(g.homeTeamId, g.awayTeamId);
    const wins = winsByPairAndTeam.get(k);
    if (!wins) return true;
    for (const w of wins.values()) {
      if (w >= 4) return false;
    }
    return true;
  });
}
