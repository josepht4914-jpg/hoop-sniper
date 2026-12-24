# Serving a slate during a database outage

The public player board at `/projections` reads one same-origin `GET /api/slate` response. Vercel shares the response for a minute. The Azure application serves it from memory and saves the last validated forecasts outside the deployment directory. Visitors never start a new model run through this endpoint. The existing game detail, Best Bets and analytics APIs still depend on Postgres.

## Timing and recovery

The public worker checks the clock every minute. Schedule lookups use Eastern calendar dates and refresh hourly or at the next checkpoint. It builds previews about 24 hours before each tip, revisits them at three hours, and checks reported availability around 30 minutes before tip. It also previews the next day early when the current schedule has no upcoming games. Only games due for work enter the two-worker queue. Once play starts, the board keeps the last pregame values until the Eastern date rolls over.

When reports change, the board filters unavailable players and flags uncertain ones. It cannot guarantee that a starting lineup is confirmed. Missing or malformed inputs keep the last successful timestamp. The response marks failed refreshes as stale. In a Vercel process with a cached response, a failed origin request can reuse it for up to 15 minutes with a warning.

The full database worker groups history ingestion and grading at 03:15 and 14:15 America/Chicago, plus startup catch-up when a slot was missed. It uses narrow pregame and final-score passes between batches. This is a target of two heavy jobs per day. There can be additional database reads for changed inputs, live features, manual operations and recovery. With the worker asleep, missed checkpoints run on the next eligible wake. A cold first run without a saved board needs time for the upstream requests to finish.

Successful model batches extract just the player names, teams and three projections needed by the public board. The logged compactModelBytes is the serialized size of those results. Measure total outbound traffic through Neon's own usage counters over several days, including a busy slate. An initial budget of 2.5 GB in 31 days is about 81 MB per day for the whole project. The snapshot size alone cannot predict actual monthly transfer.

## Forecast sources

- The model label indicates a compatible prediction from the existing matchup model for the same game and date.
- The ESPN label indicates an independent estimate using season totals, up to three recent completed boxes and a league prior. It has no invented market lines. These estimates have separate assumptions and have not been backtested against the main model.
- The first eligible full player forecast remains the input to the existing grading history. Early previews and independent estimates do not create player grading records. A late update can differ from the graded forecast.

## Operations

- Compare `/api/live` for the running revision, `/api/health` for database readiness and `/api/slate` for the public feed. A database failure can coexist with a healthy slate.
- On Azure, public estimates use `/home/data/hoop-sniper/slate-v1.json`. Set `SLATE_DATA_DIR` for a different persistent directory. Unwritable storage leaves memory caching in place.
- `SCHEDULER_ENABLED=false` stops database jobs. The public worker continues independently unless `PUBLIC_SLATE_ENABLED=false`. The existing interval settings still accept zero to disable their individual jobs. Positive values now use the grouped schedule.
- Run backend Jest tests against a disposable Postgres instance and build both packages. Run `node --test packages/frontend/tests/slate-proxy.test.mjs` and `npm run test:headless -w packages/frontend` with Playwright and Chrome installed. Use `PLAYWRIGHT_MODULE` and `CHROME_PATH` to point to local installations.
