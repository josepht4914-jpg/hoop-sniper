# Hoop Sniper

[![hoopsniper.vercel.app](https://img.shields.io/badge/live-hoopsniper.vercel.app-22d3ee)](https://hoopsniper.vercel.app)

A full-stack TypeScript monorepo for **NBA player-prop analytics**: a calibrated
projection model emitting 30+ factor signals per pick, curated daily Best Bets,
matchup explorer, and ELO ratings. **Free and account-less** — no sign-in, no
subscription, every feature is public.

```
packages/backend     Fastify + Prisma + Postgres
packages/frontend    Vite + React + D3 (route-level code splitting)
```

## Quick Start

### Prerequisites
- Node.js 20+
- PostgreSQL 16+ (or Docker)
- npm 9+

### Option A: Docker (recommended for first run)

```bash
docker compose up -d
docker compose exec backend npx tsx src/scripts/seed.ts

# Frontend: http://localhost:5173
# Backend API: http://localhost:3001/api/health
```

### Option B: Local Development

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp packages/backend/.env.example packages/backend/.env
# Edit — at minimum set DATABASE_URL pointing at a local or hosted Postgres.

# 3. Generate Prisma client and push schema
cd packages/backend
npx prisma generate
npx prisma db push

# 4. (Optional) Seed sample teams/players/games
npm run seed

# 5. Start dev servers from repo root
cd ../..
npm run dev
# Backend: http://localhost:3001
# Frontend: http://localhost:5173
```

## Project Structure

```
├── packages/
│   ├── backend/                       # Fastify + Prisma + Postgres
│   │   ├── src/
│   │   │   ├── routes/                # API endpoints (see table below)
│   │   │   ├── services/
│   │   │   │   ├── analytics/         # Projection model, ELO, calibration
│   │   │   │   ├── bestBets/          # Daily Best Bets curation + snapshot
│   │   │   │   ├── consensus/         # Expert article scrapers (Covers,
│   │   │   │   │                      # Reddit, BettingPros, etc.)
│   │   │   │   ├── ingest/            # NBA / sportsbook data adapters
│   │   │   │   ├── lines/             # Underdog, OddsAPI line ingestion
│   │   │   │   ├── ai/                # Claude/Gemini clients + pick analysis
│   │   │   │   └── auth/              # ADMIN_TOKEN check for operator routes
│   │   │   ├── scripts/               # seed.ts (+ _archive of old one-shots)
│   │   │   └── services/scheduler.ts  # Cron loops (scores, ELO, calibration)
│   │   └── prisma/                    # Schema (37 models)
│   └── frontend/                      # Vite + React + D3
│       └── src/
│           ├── components/            # ShotChart, Logo, PlayerStatChart, etc.
│           ├── lib/                   # betDisplay, teamColors, analytics
│           ├── hooks/                 # useTheme, useIsAdmin
│           └── pages/                 # Landing, Dashboard, BestBets, Players,
│                                      # Player, Matchup, ELO, Admin
├── docs/                              # Ingestion, analytics, compliance
└── docker-compose.yml
```

## API Endpoints

Everything is public except `/api/admin/*` (and the feedback inbox /
manual refresh mutations), which require the `x-admin-token` header.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health check |
| GET | `/api/games/upcoming` | Today's slate with matchup-analysis status |
| GET | `/api/games/best-bets` | Curated top picks (snapshot-cached daily) |
| GET | `/api/games/:id/matchup` | Full per-game projection: shot tendencies, factor stack |
| GET | `/api/games/:id/lines` | Live sportsbook lines (Underdog, OddsAPI) |
| GET | `/api/games/calibration` | Rolling model accuracy (Brier, MAE, win-rate) |
| GET | `/api/games/source-accuracy` | Per-expert-source hit-rate leaderboard |
| GET | `/api/players` | Paginated player list |
| GET | `/api/players/:id` | Player profile + season stats |
| GET | `/api/players/:id/shotchart` | Shot bins (hex or zone) |
| GET | `/api/players/:id/onoff` | On/off plus-minus |
| GET | `/api/players/:id/recent-games` | Last-N stat lines for the in-app chart |
| GET | `/api/elo` | Current ELO ratings (with last-5 trend) |
| GET | `/api/elo/:teamId/history` | Per-game ELO history |
| GET | `/api/form/:teamId` | Recent-form summary |
| POST | `/api/analytics/estimate` | Probability/EV estimator |
| POST | `/api/analytics/wowy` | With-or-without-you teammate analysis |
| GET | `/api/picks/analysis` | Long-form AI analysis for a pick (cached) |
| POST | `/api/feedback` | In-app feedback widget submissions |
| GET | `/api/feed.xml` | Atom feed of today's Best Bets |
| GET | `/sitemap.xml` | Sitemap |

Admin (`x-admin-token` header must match the `ADMIN_TOKEN` env var):

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/admin/results/*` | Reconciled pick history, per-day accuracy |
| POST | `/api/admin/results/refresh` | Manual box-score pull from NBA.com |
| POST | `/api/admin/expert-consensus/refresh` | Manual expert-scrape trigger |
| POST | `/api/admin/best-bets/recompute-snapshot` | Overwrite today's snapshot |
| GET/POST | `/api/feedback` (list/resolve) | Feedback inbox management |
| POST | `/api/elo/refresh` | Manual schedule ingest + ELO recompute |

## Core Features

### Calibrated Projection Model
`services/analytics/matchupAnalyzer.ts` is the engine. Per game it emits player
projections with a stack of named factors (pace, B2B, rest diff, opponent
defensive zone, teammate-out effects, recent-form delta, etc.) — each with a
predicted delta. `services/analytics/playerPropCalibration.ts` reconciles
predictions against actual stat lines after every game and Bayesian-shrinks
per-factor scale corrections. Factors that consistently miss shrink toward
`scale = 0`; real signal accumulates `scale > 1` over hundreds of reconciled
picks.

### Best Bets Curation
`services/bestBets/computeBestBets.ts` curates the daily slate down to picks
where (a) the model edge clears a stat-specific threshold and (b) at least one
independent confirmation source (sharp line movement OR ≥2 expert articles)
agrees. The first request of each Central-time day snapshots the curated list
into `daily_best_bet_snapshots` so repeated requests return identical picks.

### Expert Consensus
`services/consensus/expertConsensus.ts` scrapes article-form expert picks,
extracts structured picks via Claude, and stores them in `expert_picks`.
Bayesian-shrunk per-source hit rates weight each source's contribution to the
Best Bets gate.

### ELO + Recent Form
`services/analytics/eloEngine.ts` runs a 538-style team ELO (K=20, HCA=100,
MoV multiplier, between-season regression). `services/analytics/formEngine.ts`
weights the last 10–15 games with exponential decay, opponent-ELO-adjusted.

### Auto-deploy
GitHub Actions push on `main` → `prisma db push` against prod Postgres →
typecheck → build → zip → Azure App Service with a post-deploy `/api/health`
check. Frontend deploys via Vercel Git integration.

## Configuration

Copy `packages/backend/.env.example` → `packages/backend/.env` and fill in:

Required for any run:
- `DATABASE_URL` — Postgres connection string

Required for production:
- `FRONTEND_URL` — used for CORS

Optional / feature-flagged:
- `ADMIN_TOKEN` — enables the operator console (`/api/admin/*`); unset = admin disabled
- `ANTHROPIC_API_KEY` and/or `GEMINI_API_KEY` — pick analysis writeups,
  matchup summaries, form notes
- `ODDS_API_KEY` / `SGO_API_KEY` — additional sportsbook line sources
- `SENTRY_DSN` — error tracking

## Testing

```bash
# All backend tests
npm run test

# Specific suite
cd packages/backend && npx jest tests/analytics/elo.test.ts
```

Typecheck both packages:

```bash
cd packages/backend && npx tsc --noEmit
cd packages/frontend && npx tsc --noEmit
```

## Documentation

- [`docs/ingestion.md`](docs/ingestion.md) — Data formats, coordinate system, adapter interface
- [`docs/analytics.md`](docs/analytics.md) — Algorithm descriptions, tradeoffs, upgrade paths
- [`docs/betting_compliance.md`](docs/betting_compliance.md) — Legal and regulatory warnings

## Legal Notice

This software is for **informational and educational purposes only**. Statistical
estimates do not constitute financial, legal, or gambling advice. See
[`docs/betting_compliance.md`](docs/betting_compliance.md) for full compliance
information.
