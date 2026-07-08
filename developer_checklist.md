# Developer Checklist

## First-Time Setup

```bash
# Clone and install
cd lfg
npm install

# Copy environment
cp packages/backend/.env.example packages/backend/.env
# Edit it — set DATABASE_URL to your PostgreSQL instance

# Generate Prisma client
cd packages/backend
npx prisma generate

# Push schema to database (creates tables)
npx prisma db push

# Seed sample data
npm run seed

# Return to root
cd ../..
```

## Run Locally

```bash
# Start both backend (port 3001) and frontend (port 5173)
npm run dev
```

## Run with Docker

```bash
docker compose up -d
docker compose exec backend npx tsx src/scripts/seed.ts
# Frontend: http://localhost:5173
# API: http://localhost:3001/api/health
```

## Run Tests

```bash
# All backend tests
npm run test

# Specific test suite
cd packages/backend
npx jest tests/analytics/onoff.test.ts
npx jest tests/analytics/wowy.test.ts
npx jest tests/analytics/shotAggregation.test.ts
npx jest tests/analytics/matchup.test.ts
npx jest tests/analytics/estimator.test.ts
npx jest tests/analytics/adapter.test.ts
```

## Build for Production

```bash
npm run build
```

## Key URLs (Local Dev)

| Service | URL |
|---------|-----|
| Frontend | http://localhost:5173 |
| Backend API | http://localhost:3001/api |
| Health Check | http://localhost:3001/api/health |
| Players List | http://localhost:3001/api/players |

## Verify Everything Works

1. `npm run dev` — both servers start without errors
2. Visit http://localhost:5173 — see Players page
3. `curl http://localhost:3001/api/health` — returns `{"status":"ok"}`
4. `curl http://localhost:3001/api/players` — returns paginated player list
5. `npm run test` — all tests pass
