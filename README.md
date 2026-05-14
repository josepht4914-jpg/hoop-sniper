# Hoop Sniper

[![hoopsniper.vercel.app](https://img.shields.io/badge/live-hoopsniper.vercel.app-22d3ee)](https://hoopsniper.vercel.app)

A full-stack TypeScript monorepo for **NBA player-prop analytics**: a calibrated
projection model emitting 30+ factor signals per pick, curated daily Best Bets,
matchup explorer, ELO ratings, and an automated social pipeline that cross-posts
to X, Bluesky, Reddit, YouTube Shorts, and Instagram.

Solo end-to-end: data ingestion → projection model → Stripe-subscribed Vite/React
frontend → cross-posted social automation.

```
packages/backend     Fastify + Prisma + Postgres   211 .ts files
packages/frontend    Vite + React + D3              31 .ts/.tsx files
Total                                            ~79k LOC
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
cp .env.example .env
# Edit .env — at minimum set DATABASE_URL pointing at a local or hosted Postgres.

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
lfg/
├── packages/
│   ├── backend/                       # Fastify + Prisma + Postgres
│   │   ├── src/
│   │   │   ├── routes/                # 15 API endpoints (see table below)
│   │   │   ├── services/
│   │   │   │   ├── analytics/         # Projection model, ELO, calibration
│   │   │   │   ├── bestBets/          # Daily Best Bets curation + snapshot
│   │   │   │   ├── consensus/         # Expert article scrapers (Covers,
│   │   │   │   │                      # Reddit, BettingPros, etc.)
│   │   │   │   ├── ingest/            # 13 NBA / sportsbook / social adapters
│   │   │   │   ├── lines/             # Underdog, OddsAPI line ingestion
│   │   │   │   ├── auth/              # Clerk JWT verification
│   │   │   │   ├── billing/           # Stripe Checkout + Portal
│   │   │   │   ├── email/             # Resend daily-digest mailer
│   │   │   │   └── social/            # Card / reel / slide renderers +
│   │   │   │                          # X, Bluesky, Reddit, YouTube, IG
│   │   │   ├── scripts/               # One-shot helpers (logo gen, manual ingest)
│   │   │   └── scheduler.ts           # Cron loops (scores, calibration, social)
│   │   └── prisma/                    # 37 models, 97 indexes
│   └── frontend/                      # Vite + React + D3
│       ├── public/                    # Hoop Sniper brand assets (target logo)
│       └── src/
│           ├── components/            # ShotChart, Logo, PlayerStatChart, etc.
│           ├── lib/                   # betDisplay, analytics
│           ├── hooks/                 # useTheme, useIsAdmin
│           └── pages/                 # Landing, Dashboard, BestBets, Players,
│                                      # Player, Matchup, ELO, Admin, Onboarding
├── docs/                              # Ingestion, analytics, compliance
└── docker-compose.yml
```

## API Endpoints

Public (unauthenticated):

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health check |
| GET | `/api/games/upcoming` | Today's slate with matchup-analysis status |
| GET | `/api/feed.xml` | Atom feed of today's Best Bets |
| GET | `/api/sitemap.xml` | Sitemap |
| POST | `/api/subscribers/identify` | Track returning visitors (rate-limited) |
| POST | `/api/feedback` | In-app feedback widget submissions |

Subscription-gated (Clerk JWT + active Stripe sub):

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/games/best-bets` | Curated top picks (snapshot-cached daily) |
| GET | `/api/games/:id/matchup` | Full per-game projection: shot tendencies, factor stack, Claude writeup |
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
| GET | `/api/form/:teamId` | Recent-form summary with Claude writeup |
| POST | `/api/analytics/estimate` | Probability/EV estimator |
| POST | `/api/analytics/wowy` | With-or-without-you teammate analysis |
| POST | `/api/picks/analysis` | Long-form AI analysis for a pick (cached) |

Billing:

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/billing/checkout` | Stripe Checkout session (monthly or yearly) |
| POST | `/api/billing/portal` | Stripe Customer Portal session |
| GET | `/api/billing/subscription` | Current sub status |
| POST | `/api/billing/webhook` | Stripe event webhook |

Admin (allowlisted email + Clerk JWT):

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/admin/results/*` | Reconciled pick history, per-day accuracy |
| POST | `/api/admin/results/refresh` | Manual box-score pull from NBA.com |
| POST | `/api/admin/expert-consensus/refresh` | Manual expert-scrape trigger |
| GET/POST | `/api/admin/reddit-drafts/*` | Reddit post draft inbox |
| GET/POST | `/api/admin/social-posts/*` | A/B variant tracking + manual fire |
| POST | `/api/admin/digest/send` | Force-send the daily digest email |
| POST | `/api/admin/social-fire-now` | Force-run the full social pipeline |
| GET/POST | `/api/admin/feedback/*` | Feedback inbox management |

## Core Features

### Calibrated Projection Model
`services/analytics/matchupAnalyzer.ts` is the engine. Per game it emits player
projections with a stack of named factors (pace, B2B, rest diff, opponent
defensive zone, teammate-out effects, recent-form delta, etc.) — each with a
predicted delta. `services/analytics/playerPropCalibration.ts` reconciles
predictions against actual stat lines after every game and Bayesian-shrinks
per-factor scale corrections (per-player → per-archetype → per-stat-global
fallback chain). Factors that consistently miss shrink toward `scale = 0`;
real signal accumulates `scale > 1` over hundreds of reconciled picks.

### Best Bets Curation
`services/bestBets/computeBestBets.ts` curates the daily slate down to picks
where (a) the model edge clears a stat-specific threshold and (b) at least one
independent confirmation source (sharp line movement OR ≥2 expert articles)
agrees. The 2pm CT scheduler snapshots the curated list into
`daily_best_bet_snapshots` so repeated requests in the same Central-time day
return identical picks (no inter-request drift).

### Expert Consensus
`services/consensus/expertConsensus.ts` scrapes article-form expert picks from
Covers, Reddit, BettingPros, and a rotating set of other sources, sends them
through Claude Opus to extract structured picks (player, stat, side, line,
rationale), and stores them in `expert_picks`. Bayesian-shrunk per-source hit
rates weight each source's contribution to the Best Bets gate. Sites that
demonstrate a track record float toward weight 1.5; cold-start sources sit
at neutral 1.0.

### ELO + Recent Form
`services/analytics/eloEngine.ts` runs a 538-style team ELO (K=20, HCA=100,
MoV multiplier, between-season regression to 1505 × 0.75). Idempotent backfill
via `@@unique([teamId, gameId])`. `services/analytics/formEngine.ts` weights
the last 10–15 games with exponential decay, opponent-ELO-adjusted, and asks
Claude to summarize.

### Social Automation
`services/social/` cross-posts the daily picks to X (multi-tweet thread +
image), Bluesky (thread + images), Reddit (drafts → manual fire), YouTube
Shorts (mp4 reel), and Instagram Reels/Carousel (Meta Graph 3-phase async).
Renderers are pure SVG → PNG via `@resvg/resvg-js` so no headless Chrome on
the deploy target. Three rotating content archetypes (loud-capper, analytical
long-form, money-flex) keep the feed varied; A/B variant tracking lives in
`social_posts` for post-engagement analysis.

### Auto-deploy
GitHub Actions push on `main` → `prisma db push` against prod Neon →
typecheck → build → zip → Azure App Service (`propedge-api-k9p03`) with
a post-deploy `/api/health` check. Frontend deploys via Vercel webhook.
`.github/workflows/deploy-backend.yml` documents the full path including
the Prisma-client copy step that handles npm-workspace hoisting.

## Configuration

Copy `.env.example` → `.env` and fill in:

Required for any run:
- `DATABASE_URL` — Postgres connection string
- `JWT_SECRET` — random 32-byte hex (any cryptographic random will do)

Required for production:
- `CLERK_SECRET_KEY` — Clerk JWT verification key
- `STRIPE_SECRET_KEY` + `STRIPE_PRICE_ID` + `STRIPE_WEBHOOK_SECRET`
- `FRONTEND_URL` — used for Stripe success/cancel redirects + CORS
- `RESEND_API_KEY` — daily-digest email sender

Optional / feature-flagged:
- `ANTHROPIC_API_KEY` and/or `GEMINI_API_KEY` — pick analysis writeups,
  matchup summaries, form notes. Falls back from Opus → Sonnet → Gemini.
- `STRIPE_PRICE_ID_YEARLY` — annual plan ($11.99/mo equivalent, no trial)
- `ODDS_API_KEY` — adds OddsAPI as a sportsbook line source alongside
  Underdog
- `X_*` / `BLUESKY_*` / `REDDIT_*` / `YOUTUBE_*` / `IG_*` — social client
  credentials. Each platform's posting path is independently gated;
  missing creds skip just that platform.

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
information. Users must verify local laws and obtain necessary licenses before
any monetization or betting-related use.
