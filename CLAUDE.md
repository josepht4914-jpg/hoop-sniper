# Hoop Sniper — agent guidance

NBA prop-bet analytics product, **free and account-less** (July 2026
pivot: Stripe billing, Clerk sign-in, the social auto-posting pipeline,
and all automated email were removed). Backend in `packages/backend/`
(Fastify + Prisma + TypeScript), frontend in `packages/frontend/`
(Vite + React, route-level code splitting).

Read [DESIGN.md](DESIGN.md) before UI work. Follow its component and responsive checks, and keep it current when shared design decisions change.

## Architecture invariants

- **No auth for users.** Every read endpoint is public; abuse control is
  per-IP rate limiting (global 200/min + tighter per-route buckets).
  Do not add sign-in flows.
- **Admin = shared secret.** `/api/admin/*`, the feedback inbox, and
  manual refresh mutations gate on the `x-admin-token` header matching
  the `ADMIN_TOKEN` env var (`services/auth/adminToken.ts`, fail-closed
  503 when unset). The Admin page has a paste box that stores the token
  in localStorage; `api.ts` attaches it to every request.
- **Deploys are automatic.** Push to `main` → GitHub Actions zips the
  backend to Azure App Service (`propedge-api-k9p03`) with a
  non-destructive `prisma db push` (NO `--accept-data-loss` — a deploy
  must fail rather than drop data); the frontend deploys via Vercel.
- **Prisma schema still contains retired models** (User, SocialPost,
  RedditDraft, DailyPick, subscription fields). They are kept so `db
  push` stays non-destructive against prod data. Don't resurrect code
  for them; a future migration can drop them deliberately.
- **Scheduler is the engine room** (`services/scheduler.ts`): score
  fast-poll (5 min), hourly ELO + ingest sweep, injury poll, expert
  consensus (20 min), stats projections (30 min). Jobs must stay
  mutually exclusive via the generation-token locks already in the file
  and must never let an exception escape an interval callback.

## Model correctness guardrails

- Factor stacking is the #1 historical bug class: multiple layers
  (heuristic usage boost vs empirical teammate-out ridge; per-stat
  blowout risk vs minutes truncation; zone matchup vs defender pair
  effect) measuring the same signal must not both fire for the same
  player. When touching projection code, check the reconciliation
  passes in `matchupAnalyzer.ts` and keep the cumulative-delta clamp
  intact.
- Every data loader that feeds projections must respect the `asOf`
  upper bound / finished-game filter so in-progress games never leak
  into baselines.
- `tests/analytics/` must stay green; the calibration tests pin the
  clock with fake timers because the shrinkage math is
  recency-weighted (never bake in wall-clock-dependent expectations).

## Workflow guardrails

- Before claiming work is done: `npx tsc --noEmit` in both packages,
  `npx jest --forceExit` in the backend, and `npx vite build` in the
  frontend.
- Perf-sensitive paths: `/api/games/:id/matchup` (per-player loaders
  batched — don't reintroduce serial awaits in the contributor loops),
  `/api/elo` (windowed top-5-per-team query — never unbounded reads of
  `elo_history`), `/players/:id/onoff` + wowy (filters pushed into
  Postgres).
- One-shot diagnostics belong in `src/scripts/_archive/` (excluded from
  tsc/build). Only `seed.ts` lives in `src/scripts/`.
