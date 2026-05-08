# LFG Basketball Analytics

A full-stack TypeScript monorepo for basketball shot chart visualization, matchup statistics, probabilistic performance estimation, and a **prediction-market intelligence layer** (Kalshi + Polymarket drift detection, Smart-ELO, recent-form engine, matchup analyzer, and a rule-based bot with paper/live trading).

## Quick Start

### Prerequisites
- Node.js 20+
- PostgreSQL 16+ (or Docker)
- npm 9+

### Option A: Docker (recommended)

```bash
# Start all services
docker compose up -d

# Seed the database
docker compose exec backend npx tsx src/scripts/seed.ts

# Open the app
# Frontend: http://localhost:5173
# Backend API: http://localhost:3001/api/health
```

### Option B: Local Development

```bash
# 1. Install dependencies
npm install

# 2. Set up environment
cp .env.example .env
# Edit .env with your PostgreSQL connection string

# 3. Generate Prisma client and push schema
cd packages/backend
npx prisma generate
npx prisma db push

# 4. Seed sample data
npm run seed

# 5. Start dev servers (from root)
cd ../..
npm run dev
# Backend: http://localhost:3001
# Frontend: http://localhost:5173
```

## Project Structure

```
lfg/
├── packages/
│   ├── backend/          # Fastify + Prisma + PostgreSQL
│   │   ├── src/
│   │   │   ├── adapters/     # Pluggable data ingestion adapters
│   │   │   ├── middleware/   # JWT auth
│   │   │   ├── routes/       # API endpoints
│   │   │   ├── services/
│   │   │   │   └── analytics/  # Core analytics modules
│   │   │   └── scripts/      # Seed script
│   │   ├── prisma/           # Schema and migrations
│   │   └── tests/
│   └── frontend/         # React + Vite + D3
│       └── src/
│           ├── components/   # ShotChart (D3/SVG)
│           └── pages/        # Player, Matchup, Estimator, Admin
├── seed/                 # Sample CSV/JSON data
├── docs/                 # Ingestion, analytics, compliance docs
└── docker-compose.yml
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health check |
| GET | `/api/players` | Paginated player list |
| GET | `/api/players/:id` | Player profile + season totals |
| GET | `/api/players/:id/shotchart` | Aggregated shot bins (hex or zone) |
| GET | `/api/players/:id/onoff` | On/off plus-minus metrics |
| GET | `/api/analytics/wowy` | WOWY comparison for two players |
| GET | `/api/matchups` | Head-to-head matchup aggregates |
| POST | `/api/analytics/estimate` | Probability/EV estimator |
| POST | `/api/ingest` | Upload CSV/JSON (admin, JWT required) |
| POST | `/api/admin/login` | Get admin JWT token |
| GET/POST/PUT/DELETE | `/api/admin/*` | CRUD endpoints (JWT required) |
| GET | `/api/elo` | Current ELO ratings for all teams (with trend5) |
| GET | `/api/elo/:teamId/history` | Per-game ELO history for one team |
| POST | `/api/elo/backfill` | Rebuild ELO from completed games |
| GET | `/api/form/:teamId` | Recent-form summary (last 10–15 games, Claude writeup) |
| GET | `/api/markets/contracts` | Kalshi + Polymarket contracts with latest prices |
| GET | `/api/markets/drift` | Drift signals (buy / sell / pass + Claude writeup) |
| POST | `/api/markets/poll` | Trigger a market poll immediately |
| POST | `/api/markets/drift/run` | Recompute drift signals against current snapshots |
| GET | `/api/games/upcoming` | Upcoming games with matchup-analysis availability |
| GET | `/api/games/:id/matchup` | Shot-zone tendencies, mismatch scores, Claude summary |
| GET | `/api/bot/mode` | Reports current trading mode (paper/live) |
| GET/POST/DELETE | `/api/bot/rules` | Create / list / cancel bot rules |
| POST | `/api/bot/evaluate` | Run one pass of the bot evaluator |
| GET | `/api/bot/orders` | Order log (paper fills + live executions) |

## Prediction-Market Features

Five new modules extend the analytics stack with a full market-intelligence pipeline. They live alongside the existing player/matchup code and share the same database.

### 1. Market Drift Detector (Kalshi + Polymarket)
Every poll interval, `services/markets/poller.ts` upserts contracts from Kalshi (`KALSHI_NBA_SERIES`) and Polymarket (Gamma + CLOB). The **first** snapshot for each contract is pinned as `openingYesPrice` — no paid historical backfill needed. `services/markets/drift.ts` compares current price vs. opening and vs. an ELO-implied fair value, flags `buy` / `sell` / `pass`, and asks Claude Opus 4.7 to write a 3–5-sentence rationale. The frontend's **Drift** tab shows the feed with signal pills.

### 2. Smart-ELO
`services/analytics/elo.ts` is a pure module (unit-tested in `tests/analytics/elo.test.ts`). K = 20, HCA = 100, 538-style MoV multiplier, between-season regression to mean 1505 with factor 0.75. `eloEngine.runEloBackfill` iterates games chronologically and is idempotent via `@@unique([teamId, gameId])`. Drift detection reads `eloFairProbability` when both teams in a contract are known.

### 3. Matchup Analyzer
`services/analytics/matchupAnalyzer.ts` aggregates **offensive** zone tendencies from each team's shots and **defensive** tendencies from the zones their opponents scored on. Mismatch score = `offense.share × defense.ePts` per zone. Claude produces a plain-English breakdown. Results are cached in `MatchupAnalysis` and served from `GET /api/games/:id/matchup` (add `?refresh=1` to regenerate).

### 4. Recent-Form Engine
`services/analytics/form.ts` weights the last 10–15 games with exponential decay (`0.5^(1/halfLife)`), adjusts for opponent ELO, tags patterns (`weak_schedule_inflation`, `trending_down`, `dominating`, etc.), pulls injuries from the last 7 days, and asks Claude to summarize.

### 5. Bot Layer (paper → live)
`services/bot/botEngine.ts` evaluates every active rule against the latest snapshot. Triggers: `buy_limit` (price ≤ target), `stop_loss` (≤ target), `take_profit` (≥ target). It checks the Kalshi orderbook for real liquidity before filling. In `TRADING_MODE=paper` it records simulated fills; in `live` it signs orders with `KALSHI_PRIVATE_KEY_PEM` (RSA-PSS-SHA256) and posts to Kalshi's production API. Polymarket is explicitly **read-only**.

### Dashboard & Pages
- `/` — combined dashboard (drift feed, ELO leaders, upcoming games, bot activity)
- `/drift` — full drift feed with BUY/SELL/PASS filter
- `/elo` — full rankings with trend arrows; click a row for per-game history
- `/upcoming` → `/games/:id` — matchup analyzer with tendency cards
- `/bot` — rule creation, live LIVE-mode warning banner, rules table, order log

### Scheduler
`services/scheduler.ts` runs three independent loops (market poll, drift detection, bot evaluation). Each is gated by `{POLL_MARKETS,DRIFT_DETECTION,BOT_EVAL}_INTERVAL_MS` and uses an in-flight flag to prevent overlap. Set `SCHEDULER_ENABLED=false` to run the API with the loops disabled (useful for tests or manual-only workflows).

### Configuration

Copy `.env.example` → `.env` and fill in:

- `ANTHROPIC_API_KEY` — required for drift writeups, matchup summaries, form notes. The client falls back from `claude-opus-4-7` to `claude-sonnet-4-6` on error.
- `KALSHI_API_KEY_ID` + `KALSHI_PRIVATE_KEY_PEM` — **only needed when `TRADING_MODE=live`**. Paper mode polls Kalshi without them.
- `TRADING_MODE=paper` (default) or `live`. Switch at runtime by editing `.env` and restarting the backend.
- `KALSHI_NBA_SERIES` — comma-separated series tickers to poll (e.g. `KXNBA`).

> ⚠️ **Switching to live trading** puts real money at risk. The frontend's `/bot` page shows a red warning banner whenever mode is `live`. Start in paper mode, verify your rules and liquidity behaviour, then flip the flag.

## Replacing Sample Data with Real Feeds

1. Implement the `BaseAdapter` interface in `packages/backend/src/adapters/`:
   ```typescript
   class MyNbaAdapter extends BaseAdapter {
     async parseGames(raw: string): Promise<GameRecord[]> { /* map your format */ }
     async parsePlays(raw: string): Promise<PlayRecord[]> { /* map your format */ }
     async parseShots(raw: string): Promise<ShotRecord[]> { /* map your format */ }
   }
   ```
2. Register your adapter in `packages/backend/src/routes/ingest.ts`
3. See `docs/ingestion.md` for the full field specification

## Testing

```bash
# Run all backend tests
npm run test

# Run specific test file
cd packages/backend && npx jest tests/analytics/onoff.test.ts
```

## Documentation

- [`docs/ingestion.md`](docs/ingestion.md) — Data formats, coordinate system, adapter interface
- [`docs/analytics.md`](docs/analytics.md) — Algorithm descriptions, tradeoffs, upgrade paths
- [`docs/betting_compliance.md`](docs/betting_compliance.md) — Legal and regulatory warnings

## Legal Notice

This software is for **informational and educational purposes only**. Statistical estimates do not constitute financial, legal, or gambling advice. See [`docs/betting_compliance.md`](docs/betting_compliance.md) for full compliance information. Users must verify local laws and obtain necessary licenses before any monetization or betting-related use.
