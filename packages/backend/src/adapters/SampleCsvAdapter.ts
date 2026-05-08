import { parse } from "csv-parse/sync";
import { BaseAdapter, GameRecord, PlayRecord, ShotRecord } from "./BaseAdapter";

/**
 * SampleCsvAdapter — parses the included seed CSV files.
 * See seed/ directory for file formats.
 */
export class SampleCsvAdapter extends BaseAdapter {
  async parseGames(raw: string): Promise<GameRecord[]> {
    const records = parse(raw, { columns: true, skip_empty_lines: true, trim: true });
    return records.map((r: Record<string, string>) => ({
      externalId: r.game_id,
      date: new Date(r.date),
      homeTeamId: r.home_team_id,
      awayTeamId: r.away_team_id,
      homeScore: r.home_score ? parseInt(r.home_score, 10) : undefined,
      awayScore: r.away_score ? parseInt(r.away_score, 10) : undefined,
      season: r.season ?? undefined,
    }));
  }

  async parsePlays(raw: string): Promise<PlayRecord[]> {
    const records = parse(raw, { columns: true, skip_empty_lines: true, trim: true });
    return records.map((r: Record<string, string>) => ({
      externalId: r.play_id,
      gameId: r.game_id,
      period: parseInt(r.period, 10),
      timeRemaining: r.time_remaining,
      eventType: r.event_type,
      playerId: r.player_id || undefined,
      teamId: r.team_id || undefined,
      points: parseInt(r.points ?? "0", 10),
      assistId: r.assist_id || undefined,
      description: r.description || undefined,
      homeScore: r.home_score ? parseInt(r.home_score, 10) : undefined,
      awayScore: r.away_score ? parseInt(r.away_score, 10) : undefined,
    }));
  }

  async parseShots(raw: string): Promise<ShotRecord[]> {
    const records = parse(raw, { columns: true, skip_empty_lines: true, trim: true });
    return records.map((r: Record<string, string>) => ({
      externalId: r.shot_id,
      gameId: r.game_id,
      playerId: r.player_id,
      teamId: r.team_id || undefined,
      period: parseInt(r.period, 10),
      timeRemaining: r.time_remaining,
      x: parseFloat(r.x),
      y: parseFloat(r.y),
      made: r.made === "true" || r.made === "1",
      shotDistance: r.shot_distance ? parseFloat(r.shot_distance) : undefined,
      shotType: r.shot_type,
      shotZone: r.shot_zone || undefined,
      defenderId: r.defender_id || undefined,
    }));
  }
}
