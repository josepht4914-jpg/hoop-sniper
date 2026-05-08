# Data Ingestion Guide

## Coordinate System

Shot coordinates use the **NBA standard** coordinate system measured in **tenths of feet** from the center of the basket:

- **x-axis**: `[-250, 250]` — left-to-right when facing the basket
- **y-axis**: `[-47, 423]` — baseline to half-court

The basket is at `(0, 0)`. The three-point arc is at approximately `237` units (23.75 feet) from the basket center.

## File Formats

### Games CSV

| Column | Type | Description |
|--------|------|-------------|
| `game_id` | string | Unique external identifier |
| `date` | string | ISO date (YYYY-MM-DD) |
| `home_team_id` | string | External team ID (must match teams table) |
| `away_team_id` | string | External team ID |
| `home_score` | int? | Final home score |
| `away_score` | int? | Final away score |
| `season` | string? | Season identifier (e.g., "2025") |

### Plays CSV

| Column | Type | Description |
|--------|------|-------------|
| `play_id` | string | Unique external identifier |
| `game_id` | string | References a game |
| `period` | int | Period number (1-4, 5+ for OT) |
| `time_remaining` | string | Clock time (e.g., "10:30") |
| `event_type` | string | One of: `made_shot`, `missed_shot`, `rebound`, `turnover`, `foul`, `free_throw`, `substitution` |
| `player_id` | string? | External player ID |
| `team_id` | string? | External team ID |
| `points` | int | Points scored on this play (0 if none) |
| `assist_id` | string? | External ID of assisting player |
| `description` | string? | Human-readable play description |
| `home_score` | int? | Running home score |
| `away_score` | int? | Running away score |

### Shots CSV

| Column | Type | Description |
|--------|------|-------------|
| `shot_id` | string | Unique external identifier |
| `game_id` | string | References a game |
| `player_id` | string | External player ID |
| `team_id` | string? | External team ID |
| `period` | int | Period number |
| `time_remaining` | string | Clock time |
| `x` | float | Court x-coordinate [-250, 250] |
| `y` | float | Court y-coordinate [-47, 423] |
| `made` | boolean | `true` or `1` for made, `false` or `0` for missed |
| `shot_distance` | float? | Distance from basket in feet |
| `shot_type` | string | e.g., `2PT`, `3PT`, `Free Throw` |
| `shot_zone` | string? | Named zone (see Zone Classification below) |
| `defender_id` | string? | External ID of nearest defender (for matchup analytics) |

### JSON Format

JSON files use the same field names as CSV columns. The file should contain a JSON array of objects:

```json
[
  { "shot_id": "s001", "game_id": "g1", "player_id": "p1", "x": -22, "y": 15, "made": true, "shot_type": "2PT" },
  ...
]
```

## Ingestion API

**Endpoint:** `POST /api/ingest`

**Authentication:** Requires JWT Bearer token (admin role).

**Content-Type:** `multipart/form-data`

**File naming convention:** The filename must contain one of:
- `game` — to ingest game records
- `play` — to ingest play-by-play records
- `shot` — to ingest shot records

**Example:**
```bash
curl -X POST http://localhost:3001/api/ingest \
  -H "Authorization: Bearer <token>" \
  -F "file=@seed/shots.csv"
```

## Adapter Interface

To connect a real NBA data feed, implement the `BaseAdapter` interface:

```typescript
import { BaseAdapter, GameRecord, PlayRecord, ShotRecord } from "./adapters/BaseAdapter";

class MyNbaFeedAdapter extends BaseAdapter {
  async parseGames(raw: string): Promise<GameRecord[]> { ... }
  async parsePlays(raw: string): Promise<PlayRecord[]> { ... }
  async parseShots(raw: string): Promise<ShotRecord[]> { ... }
}
```

Register your adapter in `packages/backend/src/routes/ingest.ts`.

## Zone Classification

The system auto-classifies shots into these zones based on coordinates:

| Zone | Criteria |
|------|----------|
| Restricted Area | Distance from basket ≤ 40 units (4 feet) |
| Paint (Non-RA) | In the lane (|x| < 80, y < 190) but outside restricted area |
| Left/Right Corner 3 | y < 92, |x| > 220 |
| Left/Right Wing 3 | Beyond arc, |x| > 80 |
| Center 3 | Beyond arc, |x| ≤ 80 |
| Left/Right Mid-Range | Inside arc, |x| > 80 |
| Center Mid-Range | Inside arc, |x| ≤ 80, y ≥ 190 |
