import type { PrismaClient } from "@prisma/client";
import { activePlayers, rosterSnapshot } from "../ingest/activeRoster";

type Matchup = { homeTeamId: string; awayTeamId: string; date: Date };

// Apply the verified membership to future forecasts only. Historical
// replays must not be conditioned on which players are still signed today.
export function forecastTeam(teamId: string, tip: Date) {
  return { teamId, ...(+tip > Date.now() ? activePlayers(teamId) : {}) };
}

// Match IDs to their own team. A union of IDs could accept an old team
// assignment when a player is traded between these two opponents.
export function forecastRoster(game: Matchup) {
  return { OR: [
    forecastTeam(game.homeTeamId, game.date),
    forecastTeam(game.awayTeamId, game.date),
  ] };
}

// Bookmaker and expert name matching need only identity fields already
// captured by the verified roster. Keep each consumer's ambiguity checks.
export async function marketPlayers(db: Pick<PrismaClient, "player">, game: Matchup) {
  if (+game.date <= Date.now()) return [];
  const teams = [game.homeTeamId, game.awayTeamId];
  const snapshot = rosterSnapshot();
  if (snapshot) return snapshot.players.filter(p => teams.includes(p.teamId));
  return db.player.findMany({
    where: { teamId: { in: teams } },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
}
