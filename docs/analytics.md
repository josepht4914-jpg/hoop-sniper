# Analytics Module Documentation

## Overview

All analytics services live in `packages/backend/src/services/analytics/`. The event aggregators below accept pre-fetched records. Historical context and calibration services use Prisma to load and store model inputs.

## 1. Shot Aggregation (`shotAggregation.ts`)

### Hex Binning
Divides the court into a hexagonal grid. Each hex bin collects shots that fall within it and reports:
- Attempts, makes, FG%
- Expected points per shot (total points / attempts)
- Sample size

**Parameters:**
- `binSize` (default 30): Grid spacing in coordinate units (~3 feet)
- `minAttempts`: Minimum shots to include a bin in results

### Zone Aggregation
Free throws are excluded from field goal attempts and points per field goal attempt. Each make is valued using its actual shot type. The corner boundary is 220 coordinate units from center and the arc radius is 237.5. The aggregator groups shots by predefined court zones (Restricted Area, Paint, Mid-Range, Corner 3, Wing 3, Center 3). Zone classification uses the coordinate-based algorithm documented in `ingestion.md`.

### Tradeoffs
- Hex binning provides granular spatial data but may have noisy bins with few shots.
- Zone aggregation provides cleaner aggregates but loses spatial detail.
- `minAttempts` filter controls noise vs. coverage tradeoff.

## 2. On/Off Plus-Minus (`onoff.ts`)

### Algorithm
Uses `LineupSnapshot` records that track which 5 players were on court for each stint and how many points each team scored.

1. Identify the player's side in each game from exact, trimmed IDs in the home and away lineup lists. Discard games with missing or contradictory side evidence. This keeps the same perspective during bench minutes, including stints before a player's first appearance.
2. Classify as "on-court" or "off-court" stint.
3. From the player's team perspective, accumulate team points and opponent points.
4. Compute `netRatingPer100 = (netPoints / stints) * 100`

### Assumptions
- Each snapshot covers one continuous stint (substitution-to-substitution).
- The rate is per 100 stints. Possession counts are unavailable. Only compare players when both groups contain observations. The API reports `hasComparison: false` when a difference cannot be computed, with a compatibility value of zero for the numeric result.

### Upgrade Path
For production accuracy:
1. **Possession-based**: Count possessions from play-by-play (FGA - OREB + TOV + 0.44*FTA) and use possessions instead of stints.
2. **RAPM (Regularized Adjusted Plus-Minus)**: Ridge regression on lineup-vs-lineup data to isolate individual player contributions. This is the gold standard but requires a large sample (full season) and matrix computation.

## 3. WOWY — With-Or-Without-You (`wowy.ts`)

### Algorithm
The service requires two distinct players who appeared on the same side in each included game. It assigns every stint from that game to one of four groups.
- **Both On**: A and B both on court
- **A On, B Off**: Only A is on court
- **A Off, B On**: Only B is on court
- **Both Off**: Neither is on court

The service measures net points per 100 stints from the shared team’s perspective. Games with ambiguous side evidence are omitted. Only interpret synergy when `hasComparison` is true. The three required groups are both on and each player alone.

### Synergy Metric
```
synergy = bothOn.netRating - average(aOnBOff.netRating, aOffBOn.netRating)
```
Positive synergy means the pair performs better together than the average of each alone.

### Limitations
- Small sample sizes can produce extreme ratings. Always check `.stints` count.
- Does not control for opponent quality or garbage time.

## 4. Matchup Aggregator (`matchup.ts`)

### Algorithm
Aggregates shot outcomes where a specific offensive player was guarded by a specific defender:
- Overall contested FG%
- Points scored and points per shot
- Zone-by-zone breakdown
- Shot type distribution

### Data Dependency
Requires the `defender_id` field on shot records. In the sample data, this is manually annotated. In production, this would come from player tracking data (Second Spectrum, Hawkeye, etc.).

## 5. Probabilistic Estimator (`estimator.ts`)

### Population and timing

The estimate endpoint reads up to 82 prior appearances from player box scores. It keeps games with positive minutes, two positive unequal scores and a tip before the earlier of now and the requested date. Ingestion must supply final scores only. There is no separate final flag in this table. A recorded zero in an appearance is valid. A missing appearance is excluded. Opponent-specific estimates require supporting game-level shot or play records. Missing coverage may reduce the sample. Requests with no usable observations return HTTP 422. Invalid identifiers, metrics, dates and nonnumeric or out-of-range thresholds return HTTP 400.

### Supported metrics

- **Points** use the per-game mean as the Poisson rate. The default threshold is 20. The Poisson model can understate spread in real scoring.
- **Made threes** use a mixture of binomial distributions, one for each observed three-point attempt count. They share the pooled historical conversion rate. Zero-attempt games stay in the mixture. Games with unknown attempts are omitted. The default threshold is two.
- **Field goal percentage** pools made and attempted field goals and reports a 90% Wilson interval. Games without field goal attempts are excluded from this percentage.

For counts, `probabilityOverThreshold` retains the original inclusive definition P(X ≥ threshold). The field `confidenceInterval` holds a central 90% model prediction interval for counts and a Wilson interval for field goal percentage. See `intervalKind` to distinguish these. The median and population standard deviation describe the observed per-game values. The input guards exclude counts above 500 points or 200 three-point attempts in one appearance. Thresholds must be between 0 and 1000.

The separate event adapter treats a batch without game IDs as one game. Use the box-score endpoint when scoreless games or games without shot events matter.

### Upgrade Path
1. **Negative Binomial**: Replace Poisson for overdispersed count data.
2. **Bayesian Hierarchical Models**: Use player-level priors with league-wide hyperpriors for small-sample players.
3. **Opponent Adjustment**: Weight historical data by opponent defensive rating.
4. **Recency Weighting**: Exponential decay to weight recent games more heavily.
5. **Injury/Rest Adjustment**: Factor in back-to-backs, days rest, injury status.

### Important Disclaimer
This module returns **statistical outputs only** (probabilities, expected values, confidence intervals). It does **not** implement:
- Bet placement or wagering logic
- Bankroll management
- Odds comparison or value detection
- Automated trading or bet execution

See `betting_compliance.md` for legal and regulatory information.
