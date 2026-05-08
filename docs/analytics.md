# Analytics Module Documentation

## Overview

All analytics services live in `packages/backend/src/services/analytics/`. Each module is pure-functional (no database calls) — it receives pre-fetched data and returns computed results. This makes them testable and composable.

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
Groups shots by predefined court zones (Restricted Area, Paint, Mid-Range, Corner 3, Wing 3, Center 3). Zone classification uses the coordinate-based algorithm documented in `ingestion.md`.

### Tradeoffs
- Hex binning provides granular spatial data but may have noisy bins with few shots.
- Zone aggregation provides cleaner aggregates but loses spatial detail.
- `minAttempts` filter controls noise vs. coverage tradeoff.

## 2. On/Off Plus-Minus (`onoff.ts`)

### Algorithm
Uses `LineupSnapshot` records that track which 5 players were on court for each stint and how many points each team scored.

1. For each snapshot, check if the target player's ID appears in `homePlayers` or `awayPlayers`.
2. Classify as "on-court" or "off-court" stint.
3. From the player's team perspective, accumulate team points and opponent points.
4. Compute `netRatingPer100 = (netPoints / stints) * 100`

### Assumptions
- Each snapshot covers one continuous stint (substitution-to-substitution).
- The "per 100" proxy uses stints, not actual possessions.

### Upgrade Path
For production accuracy:
1. **Possession-based**: Count possessions from play-by-play (FGA - OREB + TOV + 0.44*FTA) and use possessions instead of stints.
2. **RAPM (Regularized Adjusted Plus-Minus)**: Ridge regression on lineup-vs-lineup data to isolate individual player contributions. This is the gold standard but requires a large sample (full season) and matrix computation.

## 3. WOWY — With-Or-Without-You (`wowy.ts`)

### Algorithm
Splits lineup snapshots into four buckets for two players A and B:
- **Both On**: A and B both on court
- **A On, B Off**: Only A is on court
- **A Off, B On**: Only B is on court
- **Both Off**: Neither is on court

For each bucket, computes net rating from Player A's team perspective.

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

### Supported Metrics

**Points (Poisson approximation):**
- Models per-game scoring as Poisson(λ) where λ is the historical average.
- Returns P(X ≥ threshold), mean, and 90% CI.
- Limitation: Poisson assumes mean ≈ variance; real scoring data is often overdispersed.

**Three-Pointers Made (Binomial):**
- Models as Binomial(n, p) where n = average attempts per game, p = historical make rate.
- Returns P(X ≥ threshold).

**Field Goal % (Bootstrap):**
- Uses bootstrap resampling (2000 iterations) to estimate the sampling distribution of FG%.
- Returns mean, median, and 90% confidence interval.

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
