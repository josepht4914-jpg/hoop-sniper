# Season Elo replay, December 25, 2026

The public forecast retains **40 Elo for home court** and **K = 20**. On a neutral court it gives neither team a venue adjustment. At equal ratings and rest, 40 Elo corresponds to 55.73% home win probability and about two points in the experimental margin estimate.

In 2025–26, home teams won 679 of 1,225 non-neutral games (55.43%) and outscored visitors by 1.73 points on average. The mean forecast was 55.34%. In 2026–27 through December 23, they won 227 of 451 (50.33%) by an average of 0.99 points, while the mean forecast was 55.39%. The current season warrants monitoring. Removing home court improved this partial season's probability scores but hurt the prior full season. The observed margins reflect the schedule and team strengths as well as the venue.

## How the replay works

Each season begins at 1,505 for all 30 clubs. The script processes regular-season games in chronological order and scores each probability before updating the two ratings. It excludes the Cup title game and All-Star events. Each complete season contains 1,230 unique finals and 82 games per club. Rest uses Eastern calendar dates. The script independently computes the pregame probability and postgame home rating and compares both with the production replay for all 6,602 games.

Four seasons from 2021–22 through 2024–25 supplied 4,920 games for development. At K = 20, the best home adjustment on both Brier score and log loss was 40 among integers 30 through 48. We used the next complete season and the current partial season for evaluation. These periods were already available in the earlier analysis, so this is a replication. The results below reconstruct forecasts from prior finals. They cannot establish which picks visitors actually saw, when scores first became available, or how the separate matchup and player models performed.

## Probability checks

Each cell gives Brier score / log loss. Lower is better. All games, including openers and neutral venues, count toward both measures.

| Forecast | Development | 2025–26 | 2026–27 through Dec 23 |
| --- | ---: | ---: | ---: |
| 50% every game | .25000 / .69315 | .25000 / .69315 | .25000 / .69315 |
| Development home win rate, neutral 50% | .24718 / .68750 | .24707 / .68727 | .25246 / .69811 |
| Zero home adjustment | .22188 / .63360 | .20955 / .60634 | .22557 / .64235 |
| +20 Elo | .21966 / .62888 | .20721 / .60143 | .22612 / .64328 |
| **+40 Elo, K = 20** | **.21891 / .62731** | **.20634 / .59951** | **.22827 / .64745** |
| +60 Elo | .21961 / .62886 | .20687 / .60056 | .23193 / .65482 |
| Previous +100, Denver +140, Utah +135 | .22530 / .64174 | .21236 / .61247 | .24499 / .68248 |
| +40, faster updates (K = 28) | .21918 / .62782 | .20565 / .59748 | .22637 / .64315 |
| +40, add 20% of last five rating changes to the forecast | .21895 / .62736 | .20605 / .59880 | .22753 / .64585 |

The faster update and extra weight on recent games each slightly improved both later probability scores. Neither improved development scores or picked more winners in either evaluation period. Selecting one now would use the evaluation period for tuning. Future saved predictions can provide a new test.

The public app requires a prior result for each team. Applying that condition to this replay, the higher-probability side won 823 of 1,214 games (67.79%) in 2025–26 and 273 of 436 (62.61%) in the partial season. The script excludes exact 50/50 calls from directional accuracy.

## Experimental point margin

Fit one league-wide slope through the origin using the 4,920 development games. For each game, x is the unrounded home Elo gap including venue and the rest difference, and y is the final home score minus the away score. The least-squares slope is sum(x × y) / sum(x²) = 0.049812715598611224 points per Elo. The helper recovers x from the original probability p as 400 × log10(p / (1 − p)). It applies no further adjustment. A positive projected margin means the home team leads. A home favorite's quoted sportsbook handicap is usually negative.

Each cell gives mean absolute error / root mean squared error, in points.

| Forecast | 2025–26, 1,230 games | 2026–27 through Dec 23, 452 games |
| --- | ---: | ---: |
| Always even | 13.27 / 16.50 | 12.42 / 15.54 |
| Development home mean (+2.02), neutral zero | 13.10 / 16.41 | 12.47 / 15.54 |
| Experimental Elo margin | 11.42 / 14.57 | 11.58 / 14.79 |

The monthly scoreboards do not supply verified pre-tip spread quotes for these finals. These errors measure score-margin prediction. They cannot verify against-the-spread accuracy or profitability. Grade spread picks only from a recorded pregame prediction and contemporaneous market line. This comparison covers regular-season games only.

## Reproduce

From the repository root with dependencies installed, save the 38 monthly ESPN scoreboards outside the repository. The source may revise past results. Reuse the same local files to repeat a run offline.

```bash
set -eu
directory="$(mktemp -d)"
for year in 2021 2022 2023 2024 2025 2026; do
  for month in 10 11 12 01 02 03 04; do
    season_year="$year"
    if [ "$month" -lt 10 ]; then
      if [ "$year" -eq 2026 ]; then continue; fi
      season_year="$((year + 1))"
    fi
    key="${season_year}${month}"
    curl --fail --silent --show-error --retry 2 \
      "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${key}&limit=500" \
      --output "$directory/$key.json"
  done
done
node --require tsx/cjs packages/backend/scripts/audit-season-elo.ts "$directory"
```

The audit stops on incomplete season counts, duplicate event IDs, conflicting same-day team appearances, or a mismatch between the independent calculations and the production formulas.
