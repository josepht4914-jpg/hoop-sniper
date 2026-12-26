# Forecast history

The public Accuracy tab at `/accuracy` reads `GET /api/accuracy`. The Azure worker keeps one record per ESPN game ID for the active season. It starts with pregame forecasts observed after installation. It never reconstructs earlier picks from a rating replay or imports private grading rows.

| Record | Saved observation | How a pick is graded |
| --- | --- | --- |
| Moneyline | First published season Elo probability before tip | The side above 50% must win outright. Exactly 50% is a pass. This measures winner accuracy without prices or returns. |
| Elo spread | First scheduled ESPN summary with opposite signed home and away lines from one book within 24 hours before tip | The experimental season Elo margin at the time of that observation is rounded to a tenth of a point. Positive projected home margin plus the signed home line selects home. Negative selects away. Zero is a pass. |
| Best Bets spread | First verified spread served by the public Best Bets API for that scheduled game before tip | Use the published side and the signed home line from its own model and market observation. There is no entry when the board was never served or a verified pick was unavailable. |

Example with home −5 and a projected home win by 3 points. The model picks away +5. A four-point home win grades as an away cover, a five-point home win pushes, and a six-point home win grades as a loss. Each hit rate is wins divided by wins plus losses. Pushes, passes, missing lines, pending scores and voids stay outside that denominator. With no decisions the rate is blank.

The worker matches the event ID, tip and both teams before accepting a final score. A conflicting schedule voids the record. Missing finals stay pending. Lines use the time the worker observed the ESPN response, which may come from a shared preview no older than 60 seconds. ESPN does not guarantee a bookmaker update time in that response. The pick is a snapshot of the displayed line, without a guarantee of availability, payout or profit.

The season Elo worker handles observation and settlement on its usual refresh cycle, approximately every 20 minutes. The public winner and experimental spread records continue during a database outage. The independent Best Bets feed and the original private results at `/admin` depend on the database. The private page uses the existing operator token. Its spread grade requires a paired pregame quote and projection. A historical line with a differently timestamped model stays visible as ungraded.

Active storage is `accuracy-v1.json` alongside the slate in the worker data directory. On a season change, the previous file is archived as `accuracy-v1.YYYY-YY.json` before replacement. Only the active season is displayed. The UI flags stale feeds and in-memory operation after a failed write.

Run `node --import tsx --test packages/frontend/tests/accuracy.test.mjs` from the repository root. The backend grading, persistence and outage tests are in `packages/backend/tests/accuracy.test.ts` and `packages/backend/tests/analytics/marketIntegrity.test.ts`.
