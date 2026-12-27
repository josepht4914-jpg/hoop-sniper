import type { SeasonRatings } from "./seasonElo";

// A fixed, price-independent benchmark for prospective review. All constants
// are selected before collecting results, not tuned against the accuracy log.
const MIN_LEAGUE_GAMES = 100;
const MIN_TEAM_GAMES = 10;
const PRIOR_GAMES = 20;

export function seasonTotal(
  ratings: Pick<SeasonRatings, "read">,
  game: { home: string; away: string; tip: string },
  now: number,
): number | undefined {
  const board = ratings.read();
  if (
    !board ||
    !("rows" in board) ||
    board.stale ||
    !Number.isFinite(now) ||
    !(Date.parse(game.tip) > now) ||
    game.home === game.away
  )
    return;
  const asOf = Date.parse(board.checked);
  if (!(asOf <= now)) return;

  // SeasonRatings.history contains only confirmed finals. Each appears on
  // two teams, so count the designated home row exactly once (even neutral
  // sites). Points include overtime, as do the final totals used for review.
  const seen = new Set<string>();
  let league = 0;
  const clubs = new Map([
    [game.home, { sum: 0, n: 0 }],
    [game.away, { sum: 0, n: 0 }],
  ]);
  for (const row of board.rows) {
    const detail = ratings.read(row.teamId);
    if (
      !detail ||
      !("team" in detail) ||
      detail.stale ||
      detail.season !== board.season ||
      detail.checked !== board.checked ||
      detail.team.abbreviation !== row.abbreviation
    )
      return;
    for (const result of detail.team.history) {
      if (!result.isHome || !(Date.parse(result.gameDate) < asOf)) continue;
      const { selfScore, oppScore } = result;
      if (
        seen.has(result.gameId) ||
        selfScore === oppScore ||
        ![selfScore, oppScore].every((x) => Number.isInteger(x) && x >= 50 && x <= 300)
      )
        return;
      seen.add(result.gameId);
      const points = selfScore + oppScore;
      league += points;
      for (const code of [row.abbreviation, result.opponent.abbreviation]) {
        const club = clubs.get(code);
        if (club) {
          club.n++;
          club.sum += points;
        }
      }
    }
  }
  if (seen.size < MIN_LEAGUE_GAMES) return;
  const mean = league / seen.size;
  let estimate = 0;
  for (const club of clubs.values()) {
    if (club.n < MIN_TEAM_GAMES) return;
    // Average the two teams' typical game environments. One team with a
    // short history cannot dictate the total or get a separate venue boost.
    estimate += (0.5 * (club.sum + PRIOR_GAMES * mean)) / (club.n + PRIOR_GAMES);
  }
  return Math.round(estimate * 10) / 10;
}
