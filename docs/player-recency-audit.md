# How much should recent player games count?

Keep the current weighting for now. The public model’s recency formula improved mean absolute scoring error by about 0.04–0.05 points per appearance over a season average in each complete season. The partial season was essentially tied, with a small advantage for the season average. Using recent games alone produced larger errors in every period.

We replayed 53,394 eligible player appearances across 2,917 NBA regular-season games with the same four rules in each period. The table gives mean absolute error in points. Lower is better.

| Season | Appearances | Season average | Recent only | Uniform with prior | Weighted with prior |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2024–25 | 22,410 | 4.8581 | 5.2943 | 4.8608 | 4.8172 |
| 2025–26 | 23,028 | 4.7843 | 5.2177 | 4.7848 | 4.7363 |
| 2026–27 through Dec 25 | 7,956 | 4.6938 | 5.1422 | 4.7080 | 4.6986 |

## Method and limits

The script reads the NBA Stats LeagueGameLog player table. It starts each season from scratch and forecasts all of a day’s appearances before updating any player or league totals for that date. It checks game coverage and rejects duplicate player appearances. We score players who played positive minutes, had at least three earlier appearances, appeared in at least one of their team’s prior three games, and averaged at least eight minutes in the season or recent sample. Recent means the player’s appearances in those three team games.

The first two columns of estimates use plain averages. The other two project minutes capped at 42, then multiply by a per-minute rate with 72 minutes of prior evidence from other players. The uniform estimate gives every past game equal weight. The weighted estimate counts recent games once at full weight, then discounts older games to at most six games of minutes and twelve games of production rates. The script also reports rebound and assist errors and root mean squared errors.

This is a historical check of one component. It uses the team listed on each box score, a league-wide prior and NBA minutes. It cannot reconstruct pregame availability, actual published forecasts, data delays or later box score corrections. It omits position groups, rotation balancing, injuries, court, rest, pace and opponent adjustments. Players who sat out are outside the sample. These small differences do not establish a guaranteed advantage, line accuracy or the absence of overfitting.

## Reproduce

Run from the repository root with the existing Node dependencies. Keep the downloads outside the repository for offline reruns. The cutoff stays at December 25, 2026 even if the provider adds newer games.

```bash
set -eu
directory="$(mktemp -d)"
for season in 2024-25 2025-26 2026-27; do
  curl --fail --silent --show-error --retry 2 --max-time 45 \
    -H 'Accept: application/json' -H 'Referer: https://www.nba.com/' \
    "https://stats.nba.com/stats/leaguegamelog?Counter=1000&DateFrom=&DateTo=&Direction=DESC&LeagueID=00&PlayerOrTeam=P&Season=${season}&SeasonType=Regular+Season&Sorter=DATE" \
    --output "$directory/$season.json"
done
node --require tsx/cjs packages/backend/scripts/audit-player-recency.ts "$directory"
```
