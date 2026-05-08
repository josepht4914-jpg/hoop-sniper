/**
 * Seed script — loads sample data from seed/ directory into the database.
 * Run: npm run seed -w packages/backend
 */
import { readFileSync } from "fs";
import { join } from "path";
import prisma from "../db";
import { SampleCsvAdapter } from "../adapters/SampleCsvAdapter";

const SEED_DIR = join(__dirname, "..", "..", "..", "..", "seed");

async function main() {
  console.log("Seeding database...");

  // --- Teams ---
  const teamsRaw = JSON.parse(readFileSync(join(SEED_DIR, "teams.json"), "utf-8")) as Array<{
    external_id: string;
    name: string;
    abbreviation: string;
    conference?: string;
    division?: string;
  }>;

  for (const t of teamsRaw) {
    await prisma.team.upsert({
      where: { externalId: t.external_id },
      update: { name: t.name, abbreviation: t.abbreviation, conference: t.conference, division: t.division },
      create: { externalId: t.external_id, name: t.name, abbreviation: t.abbreviation, conference: t.conference, division: t.division },
    });
  }
  console.log(`  Teams: ${teamsRaw.length}`);

  // Build team lookup
  const teams = await prisma.team.findMany();
  const teamByExt = new Map(teams.map((t) => [t.externalId, t.id]));

  // --- Players ---
  const playersRaw = JSON.parse(readFileSync(join(SEED_DIR, "players.json"), "utf-8")) as Array<{
    external_id: string;
    first_name: string;
    last_name: string;
    team_external_id: string;
    position?: string;
    jersey?: number;
  }>;

  for (const p of playersRaw) {
    await prisma.player.upsert({
      where: { externalId: p.external_id },
      update: { firstName: p.first_name, lastName: p.last_name, teamId: teamByExt.get(p.team_external_id), position: p.position, jersey: p.jersey },
      create: { externalId: p.external_id, firstName: p.first_name, lastName: p.last_name, teamId: teamByExt.get(p.team_external_id), position: p.position, jersey: p.jersey },
    });
  }
  console.log(`  Players: ${playersRaw.length}`);

  // Build player lookup
  const players = await prisma.player.findMany();
  const playerByExt = new Map(players.map((p) => [p.externalId, p.id]));

  // --- Games ---
  const adapter = new SampleCsvAdapter();
  const gamesRaw = await adapter.parseGames(readFileSync(join(SEED_DIR, "games.csv"), "utf-8"));

  for (const g of gamesRaw) {
    const homeId = teamByExt.get(g.homeTeamId);
    const awayId = teamByExt.get(g.awayTeamId);
    if (!homeId || !awayId) {
      console.warn(`  Skipping game ${g.externalId}: missing team`);
      continue;
    }
    await prisma.game.upsert({
      where: { externalId: g.externalId },
      update: { date: g.date, homeTeamId: homeId, awayTeamId: awayId, homeScore: g.homeScore, awayScore: g.awayScore, season: g.season },
      create: { externalId: g.externalId, date: g.date, homeTeamId: homeId, awayTeamId: awayId, homeScore: g.homeScore, awayScore: g.awayScore, season: g.season },
    });
  }
  console.log(`  Games: ${gamesRaw.length}`);

  // Build game lookup
  const games = await prisma.game.findMany();
  const gameByExt = new Map(games.map((g) => [g.externalId, g.id]));

  // --- Plays ---
  const playsRaw = await adapter.parsePlays(readFileSync(join(SEED_DIR, "plays.csv"), "utf-8"));

  for (const p of playsRaw) {
    const gameId = gameByExt.get(p.gameId);
    const playerId = p.playerId ? playerByExt.get(p.playerId) : undefined;
    const teamId = p.teamId ? teamByExt.get(p.teamId) : undefined;
    const assistId = p.assistId ? playerByExt.get(p.assistId) : undefined;
    if (!gameId) {
      console.warn(`  Skipping play ${p.externalId}: missing game`);
      continue;
    }
    await prisma.play.upsert({
      where: { externalId: p.externalId },
      update: { gameId, period: p.period, timeRemaining: p.timeRemaining, eventType: p.eventType, playerId, teamId, points: p.points, assistId, description: p.description, homeScore: p.homeScore, awayScore: p.awayScore },
      create: { externalId: p.externalId, gameId, period: p.period, timeRemaining: p.timeRemaining, eventType: p.eventType, playerId, teamId, points: p.points, assistId, description: p.description, homeScore: p.homeScore, awayScore: p.awayScore },
    });
  }
  console.log(`  Plays: ${playsRaw.length}`);

  // --- Shots ---
  const shotsRaw = await adapter.parseShots(readFileSync(join(SEED_DIR, "shots.csv"), "utf-8"));

  for (const s of shotsRaw) {
    const gameId = gameByExt.get(s.gameId);
    const playerId = playerByExt.get(s.playerId);
    const teamId = s.teamId ? teamByExt.get(s.teamId) : undefined;
    const defenderId = s.defenderId ? playerByExt.get(s.defenderId) : undefined;
    if (!gameId || !playerId) {
      console.warn(`  Skipping shot ${s.externalId}: missing game or player`);
      continue;
    }
    await prisma.shot.upsert({
      where: { externalId: s.externalId },
      update: { gameId, playerId, teamId, period: s.period, timeRemaining: s.timeRemaining, x: s.x, y: s.y, made: s.made, shotDistance: s.shotDistance, shotType: s.shotType, shotZone: s.shotZone, defenderId },
      create: { externalId: s.externalId, gameId, playerId, teamId, period: s.period, timeRemaining: s.timeRemaining, x: s.x, y: s.y, made: s.made, shotDistance: s.shotDistance, shotType: s.shotType, shotZone: s.shotZone, defenderId },
    });
  }
  console.log(`  Shots: ${shotsRaw.length}`);

  // --- Lineup Snapshots ---
  const snapshotsRaw = JSON.parse(readFileSync(join(SEED_DIR, "lineup_snapshots.json"), "utf-8")) as Array<{
    game_external_id: string;
    period: number;
    time_start: string;
    time_end: string;
    home_players: string;
    away_players: string;
    home_points: number;
    away_points: number;
  }>;

  // Map external player IDs to internal IDs in lineup strings
  function mapPlayerIds(extIds: string): string {
    return extIds
      .split(",")
      .map((ext) => playerByExt.get(ext.trim()) ?? ext.trim())
      .sort()
      .join(",");
  }

  let snapCount = 0;
  for (const snap of snapshotsRaw) {
    const gameId = gameByExt.get(snap.game_external_id);
    if (!gameId) continue;
    await prisma.lineupSnapshot.create({
      data: {
        gameId,
        period: snap.period,
        timeStart: snap.time_start,
        timeEnd: snap.time_end,
        homePlayers: mapPlayerIds(snap.home_players),
        awayPlayers: mapPlayerIds(snap.away_players),
        homePoints: snap.home_points,
        awayPoints: snap.away_points,
      },
    });
    snapCount++;
  }
  console.log(`  Lineup Snapshots: ${snapCount}`);

  console.log("Seeding complete!");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
