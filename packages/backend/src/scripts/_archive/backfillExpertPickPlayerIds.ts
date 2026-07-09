// Backfill player IDs on existing ExpertPick rows.
//
// 74% of scraped picks had null playerId because the resolver didn't
// handle abbreviated forms ("L. James", "A. Sengun"). We just fixed
// the resolver — this script walks all unresolved rows and re-attempts
// resolution against the (improved) per-game roster, populating playerId
// where the abbreviated form is now unambiguous.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

function canonName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.'"`-]/g, "")
    .trim()
    .toLowerCase();
}

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const unresolved = await p.expertPick.findMany({
    where: { playerId: null },
    select: { id: true, gameId: true, playerNameRaw: true },
  });
  console.log(`Found ${unresolved.length} ExpertPick rows with null playerId`);
  if (unresolved.length === 0) {
    await p.$disconnect();
    return;
  }
  // Group by gameId so we only build the resolver once per game.
  const byGame = new Map<string, Array<{ id: string; raw: string }>>();
  for (const r of unresolved) {
    if (!byGame.has(r.gameId)) byGame.set(r.gameId, []);
    byGame.get(r.gameId)!.push({ id: r.id, raw: r.playerNameRaw });
  }
  let totalResolved = 0;
  for (const [gameId, picks] of byGame) {
    const game = await p.game.findUnique({
      where: { id: gameId },
      select: { homeTeamId: true, awayTeamId: true },
    });
    if (!game) continue;
    const players = await p.player.findMany({
      where: { teamId: { in: [game.homeTeamId, game.awayTeamId] } },
      select: { id: true, firstName: true, lastName: true },
    });
    const nameToPlayerId = new Map<string, string>();
    for (const pl of players) {
      nameToPlayerId.set(canonName(`${pl.firstName} ${pl.lastName}`), pl.id);
      nameToPlayerId.set(canonName(pl.lastName), pl.id);
    }
    // Abbreviated forms — same logic as the live resolver, only add
    // if unambiguous on this game's rosters.
    const abbrevToIds = new Map<string, Set<string>>();
    for (const pl of players) {
      const initial = (pl.firstName ?? "").trim()[0] ?? "";
      if (!initial) continue;
      const abbrev = canonName(`${initial} ${pl.lastName}`);
      if (!abbrevToIds.has(abbrev)) abbrevToIds.set(abbrev, new Set());
      abbrevToIds.get(abbrev)!.add(pl.id);
    }
    for (const [abbrev, ids] of abbrevToIds) {
      if (ids.size === 1) nameToPlayerId.set(abbrev, [...ids][0]);
    }
    // Resolve each unresolved pick on this game.
    let gameResolved = 0;
    for (const pick of picks) {
      const playerId = nameToPlayerId.get(canonName(pick.raw));
      if (!playerId) continue;
      try {
        await p.expertPick.update({
          where: { id: pick.id },
          data: { playerId },
        });
        gameResolved++;
      } catch (e) {
        // Unique constraint failure — another pick for the same
        // (gameId, playerId, stat, source) may already exist with this
        // playerId. Drop the dupe.
        // eslint-disable-next-line no-console
        // console.warn(`skip dup: ${pick.id}`);
      }
    }
    if (gameResolved > 0) {
      totalResolved += gameResolved;
      console.log(`  ${gameId}: ${gameResolved}/${picks.length} resolved`);
    }
  }
  console.log(`\nDone. Resolved ${totalResolved}/${unresolved.length} previously-null picks.`);
  await p.$disconnect();
})();
