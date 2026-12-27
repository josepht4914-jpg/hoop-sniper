# Serving a slate during a database outage

The public player board at `/projections` reads one same-origin `GET /api/slate` response. Vercel shares the response for a minute. The Azure application serves it from memory and saves the last validated forecasts outside the deployment directory. Visitors never start a new model run through this endpoint. The existing game detail, Best Bets and analytics APIs still depend on Postgres.

## Timing and recovery

The public worker checks the clock every minute. Schedule lookups use Eastern calendar dates and refresh hourly or at the next checkpoint. It builds previews about 24 hours before each tip, revisits them at three hours, and checks reported availability around 30 minutes before tip. It also previews the next day early when the current schedule has no upcoming games. Only games due for work enter the two-worker queue. Once play starts, the board keeps the last pregame values until the Eastern date rolls over.

When reports change, the board filters unavailable players and flags uncertain ones. It cannot guarantee that a starting lineup is confirmed. Missing or malformed inputs keep the last successful timestamp. The response marks failed refreshes as stale. In a Vercel process with a cached response, a failed origin request can reuse it for up to 15 minutes with a warning.

The full database worker groups history ingestion and grading at 03:15 and 14:15 America/Chicago, plus startup catch-up when a slot was missed. It uses narrow pregame and final-score passes between batches. This is a target of two heavy jobs per day. There can be additional database reads for changed inputs, live features, manual operations and recovery. With the worker asleep, missed checkpoints run on the next eligible wake. A cold first run without a saved board needs time for the upstream requests to finish.

Successful model batches extract the player names, teams, three projections, baseline values and a short list of scoring factors needed by the public board. The logged compactModelBytes is the serialized size of those results. Measure total outbound traffic through Neon's own usage counters over several days, including a busy slate. An initial budget of 2.5 GB in 31 days is about 81 MB per day for the whole project. The snapshot size alone cannot predict actual monthly transfer.

## Forecast sources

- The model label indicates a compatible prediction from the existing matchup model for the same game and date. The board includes its baselines and up to three largest scoring adjustments when available.
- The Bayesian label indicates an independent estimate using public ESPN data. It has no market lines or individual defender assignments. Its parameters are heuristic and have not been backtested against the main model.
- The first eligible full player forecast remains the input to the existing grading history. Early previews and independent estimates do not create player grading records. A late update can differ from the graded forecast.

## Public projection method

The aggregate player feed and one shared team feed are cached for 30 minutes. The job checks season, competition type and player IDs. It excludes unavailable or doubtful players and ignores games that have not finished. It can reconcile regular-season box scores that arrive before the season tables update. This requires matching league totals for points, rebounds and assists and a contiguous sequence of new team game counts. If an identified lag cannot be resolved, the worker avoids using that split.

1. Separate appearances from the last three team games before weighting older data. Discount all older appearances to the equivalent of at most six games for minutes and twelve games for rates. An appearance only enters once.
2. For each stat, use an empirical Gamma–Poisson posterior mean per minute, `(weighted count + 72 × peer rate) / (weighted minutes + 72)`. Use other active players at the same ESPN position when they have at least 5,000 combined minutes. Otherwise use the rest of the league. The player is always excluded from the prior. This is a working model for a point estimate. It does not establish a calibrated probability.
3. Cap individuals at 42 minutes and rotations at 240 in regulation. If necessary trim more time from players with more time off court. Never inflate a partial rotation. The resulting rate times projected minutes is the pre-matchup baseline.
4. Approximate possessions from each side’s field-goal attempts, free-throw attempts, offensive rebounds and turnovers using `FGA + 0.44 × FTA − OREB + TOV`. Average both estimates. Stabilize each team’s possessions per game with twelve games of league data and adjust the player relative to their own team’s usual tempo, capped at ±6%. Use the opponent’s allowed rates per possession with a twenty-game league prior and ±10% caps. If team inputs fail validation, omit these adjustments.
5. A verified prior-day appearance applies a 3% penalty at home or 5.5% away, using Eastern calendar dates. A small exposure-adjusted court offset accounts for recent home and away minutes. Neutral venues have no court offset. These are assumptions borrowed from the existing model, without its player-specific calibration.

The public projection cards expose the weights, season and recent averages, estimated minutes, pre-matchup baseline and final estimates. Figures shown in the UI are rounded. At startup, earlier public snapshots without explanation fields remain available until the first successful refresh. A locked game retains its pregame values.

## Operations

- Compare `/api/live` for the running revision, `/api/health` for database readiness and `/api/slate` for the public feed. A database failure can coexist with a healthy slate.
- On Azure, public estimates use `/home/data/hoop-sniper/slate-v1.json`. Set `SLATE_DATA_DIR` for a different persistent directory. Unwritable storage leaves memory caching in place.
- `SCHEDULER_ENABLED=false` stops database jobs. The public worker continues independently unless `PUBLIC_SLATE_ENABLED=false`. The existing interval settings still accept zero to disable their individual jobs. Positive values now use the grouped schedule.
- Run backend Jest tests against a disposable Postgres instance and build both packages. Run `node --test packages/frontend/tests/slate-proxy.test.mjs` and `npm run test:headless -w packages/frontend` with Playwright and Chrome installed. Use `PLAYWRIGHT_MODULE` and `CHROME_PATH` to point to local installations.

## Team ratings and tracking during outages

The public ratings worker replays ESPN final scores for this season in chronological order starting at 1,505. It uses the existing margin weighting, K of 20, 50-point cap and rest adjustments. All home teams receive 40 Elo points for the game, with zero for neutral courts. Historical results and upcoming games use the same setting. The worker skips preseason, All-Star exhibitions and the Cup championship. The multiseason model carries forward prior-season ratings and accounts for rest and venue in historical games. Only live forecasts use current roster and injury adjustments.

For the public win probability, let `gap = homeRating - awayRating + homeCourt + homeRest - awayRest`. The home chance is `1 / (1 + 10 ** (-gap / 400))`. The API returns these five inputs with each forecast. Use unrounded team ratings for the calculation. The standings rank and Last 5 column are for display. Last 5 sums the five most recent rating changes. Applying those changes again would double-count the games.

### Checking the home adjustment

On December 24, 2026 we replayed five complete NBA regular seasons. Each replay contained 1,230 unique games and 82 appearances per team. Each prediction was scored before updating the ratings with that result. Four seasons from 2021–22 through 2024–25 supplied 4,920 games for choosing a league-wide home adjustment. At K of 20, 40 points minimized both log loss and Brier score among the integer offsets checked from 30 through 48. A faster update and an extra recent-form adjustment did not show a consistent advantage across seasons. We kept the existing update speed and removed the separate altitude adjustments from this public replay.

| Regular-season check | Original Brier score | Revised Brier score | Original log loss | Revised log loss |
| --- | ---: | ---: | ---: | ---: |
| 2025–26, 1,230 games | 0.21236 | 0.20634 | 0.61247 | 0.59951 |
| 2026–27 through Dec 23, 452 games | 0.24499 | 0.22827 | 0.68248 | 0.64745 |

Lower scores indicate better probabilistic forecasts. The original public model gave home teams 100 points, rising to 140 in Denver and 135 in Utah. Excluding neutral venues, home teams won 55.43% of 1,225 games in 2025–26, compared with a mean forecast of 63.10% before and 55.34% after. In the current partial season they won 50.33% of 451 games against a revised 55.39% forecast. These checks apply only to season Elo. They do not validate player projections or guarantee future calibration.

The worker refreshes the current month every 20 minutes, caches earlier months and keeps normalized results on disk. A partial or failed update preserves the previous replay. Check the board at /api/ratings and a team's history with its ESPN team ID in the team parameter. The dashboard reads the shared response, even with the full database unavailable.

The player profile fetches a game log, then a shot list for the selected game. Each window pools makes and attempts. Season covers the current regular season and All is capped at 100 available appearances. A game with missing shot locations can have more attempts in the list than on the court.

Head-to-head tracking uses a verified mapping between ESPN athletes and NBA Stats. A missing player match or missing matchup row does not imply zero points. The tracking total includes free throws attributed to the matchup. A defender comparison describes past tracked possessions and does not predict a future defensive assignment.

## Forecast review and calibration

The Accuracy page links to individual game reviews and to the season’s calibration checks. A trial in the review archive compares an alternate estimate with the original. It does not change published forecasts. The initial cohort needs 100 games across 14 dates. Three later groups each need at least 50 games across seven dates. The forecast has to have been issued after training results were available. A failed trial stays rejected for that model version and season, including after a restart.

The v36 matchup model uses fixed inputs while the team evaluates adaptive corrections. Fitted game residuals and player multipliers are diagnostic only. Earlier versions fit multiple correlated inputs to the same forecast error. They also converted a spread to a probability a second time after blending it into the margin. Version 36 uses the spread in the margin once. Player forecasts retain cumulative limits after book adjustments. The 1.5-unit variability screen affects the Strong label only. It is a ranking heuristic, not a probability.

Opponent-presence estimates expire after seven days without a refresh. Rebuilding effects requires a successful complete calculation before replacement.

The diagnostic player fit uses at most one observation per game, factor and tier. Current fits exclude records from other model versions. Published forecasts and their training observations share one database transaction. A competing writer, failed transaction or missed deadline cannot earn a training observation on its own. A complete revision retires players omitted from the new roster. A price refresh alone keeps the prior issue time.

Best Bets separates open picks from started games and records without verified clocks. For game markets, the displayed timestamp is when the model observed a potentially cached price. It does not guarantee that the price is still offered. During a database outage the public season Elo and ESPN player projections remain independent. No win rate or forecast improvement can be inferred from passing the software tests.
