/**
 * BaseAdapter — pluggable interface for data ingestion.
 *
 * To add a new data source (e.g., official NBA feed, Synergy, Second Spectrum):
 * 1. Create a new class extending BaseAdapter.
 * 2. Implement parseGames, parsePlays, parseShots to map the source format to our schema.
 * 3. Register it in the ingest route or a factory function.
 *
 * See docs/ingestion.md for the expected output format of each method.
 */

export interface GameRecord {
  externalId: string;
  date: Date;
  homeTeamId: string;
  awayTeamId: string;
  homeScore?: number;
  awayScore?: number;
  season?: string;
}

export interface PlayRecord {
  externalId: string;
  gameId: string;
  period: number;
  timeRemaining: string;
  eventType: string;
  playerId?: string;
  teamId?: string;
  points: number;
  assistId?: string;
  description?: string;
  homeScore?: number;
  awayScore?: number;
}

export interface ShotRecord {
  externalId: string;
  gameId: string;
  playerId: string;
  teamId?: string;
  period: number;
  timeRemaining: string;
  x: number;
  y: number;
  made: boolean;
  shotDistance?: number;
  shotType: string;
  shotZone?: string;
  defenderId?: string;
}

export abstract class BaseAdapter {
  abstract parseGames(raw: string): Promise<GameRecord[]>;
  abstract parsePlays(raw: string): Promise<PlayRecord[]>;
  abstract parseShots(raw: string): Promise<ShotRecord[]>;
}
