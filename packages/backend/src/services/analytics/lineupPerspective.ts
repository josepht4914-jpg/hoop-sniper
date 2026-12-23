/** A game ID is required because bench stints contain no evidence of the player's team. */
export interface LineupSnapshotInput {
  gameId: string;
  homePlayers: string;
  awayPlayers: string;
  homePoints: number;
  awayPoints: number;
}

function members(csv: string): Set<string> {
  return new Set(csv.split(",").map(id => id.trim()).filter(Boolean));
}

/** Resolve the side independently in each game, before walking any bench stints.
 * A player can change teams or venues. Skip games missing a requested participant
 * or with inconsistent sides, and exclude opponents from teammate splits.
 */
export function* teamStints(snapshots: LineupSnapshotInput[], ids: string[]) {
  if (new Set(ids).size !== ids.length || ids.some(id => !id)) return;
  const games = new Map<string, number[]>();
  const rows = snapshots.map(snap => {
    const home = members(snap.homePlayers);
    const away = members(snap.awayPlayers);
    const sides = games.get(snap.gameId) ?? ids.map(() => 0);
    ids.forEach((id, i) => {
      if (home.has(id)) sides[i] |= 1;
      if (away.has(id)) sides[i] |= 2;
    });
    games.set(snap.gameId, sides);
    return { snap, home, away, sides };
  });
  for (const {snap, home, away, sides} of rows) {
    const side = sides[0];
    if (!snap.gameId || (side !== 1 && side !== 2) || !sides.every(s => s === side)) continue;
    yield {
      players: side === 1 ? home : away,
      teamPoints: side === 1 ? snap.homePoints : snap.awayPoints,
      opponentPoints: side === 1 ? snap.awayPoints : snap.homePoints,
    };
  }
}
