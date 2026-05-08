import { BaseAdapter, GameRecord, PlayRecord, ShotRecord } from "./BaseAdapter";

/**
 * SampleJsonAdapter — parses JSON arrays matching the seed format.
 */
export class SampleJsonAdapter extends BaseAdapter {
  async parseGames(raw: string): Promise<GameRecord[]> {
    const data = JSON.parse(raw) as Array<Record<string, unknown>>;
    return data.map((r) => ({
      externalId: String(r.game_id),
      date: new Date(String(r.date)),
      homeTeamId: String(r.home_team_id),
      awayTeamId: String(r.away_team_id),
      homeScore: r.home_score != null ? Number(r.home_score) : undefined,
      awayScore: r.away_score != null ? Number(r.away_score) : undefined,
      season: r.season ? String(r.season) : undefined,
    }));
  }

  async parsePlays(raw: string): Promise<PlayRecord[]> {
    const data = JSON.parse(raw) as Array<Record<string, unknown>>;
    return data.map((r) => ({
      externalId: String(r.play_id),
      gameId: String(r.game_id),
      period: Number(r.period),
      timeRemaining: String(r.time_remaining),
      eventType: String(r.event_type),
      playerId: r.player_id ? String(r.player_id) : undefined,
      teamId: r.team_id ? String(r.team_id) : undefined,
      points: Number(r.points ?? 0),
      assistId: r.assist_id ? String(r.assist_id) : undefined,
      description: r.description ? String(r.description) : undefined,
      homeScore: r.home_score != null ? Number(r.home_score) : undefined,
      awayScore: r.away_score != null ? Number(r.away_score) : undefined,
    }));
  }

  async parseShots(raw: string): Promise<ShotRecord[]> {
    const data = JSON.parse(raw) as Array<Record<string, unknown>>;
    return data.map((r) => ({
      externalId: String(r.shot_id),
      gameId: String(r.game_id),
      playerId: String(r.player_id),
      teamId: r.team_id ? String(r.team_id) : undefined,
      period: Number(r.period),
      timeRemaining: String(r.time_remaining),
      x: Number(r.x),
      y: Number(r.y),
      made: Boolean(r.made),
      shotDistance: r.shot_distance != null ? Number(r.shot_distance) : undefined,
      shotType: String(r.shot_type),
      shotZone: r.shot_zone ? String(r.shot_zone) : undefined,
      defenderId: r.defender_id ? String(r.defender_id) : undefined,
    }));
  }
}
