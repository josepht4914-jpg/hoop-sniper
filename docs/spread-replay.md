# Can the Elo margin pick a side against the spread?

The 2025–26 replay does **not establish a reliable advantage**. Only 137 of 1,214 games with a prior result for each team had a qualifying pregame line. Of those 137, 91 came from October and November.

| Line timing | Wins | Losses | Pushes | Passes | Wins per decision |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before both listed start times | 74 | 60 | 2 | 1 | 55.2% |
| Before archive start alone, timing sensitivity check only | 575 | 592 | 12 | 15 | 49.3% |

For the first row, an approximate 95% Wilson interval is 46.8% to 63.4%. It describes sampling uncertainty under independent trials and cannot correct the uneven coverage or dependence between games. The second row allows quotes at or after the scheduled ESPN tip and is unsuitable for pregame grading. A difference of seconds can change which games qualify. The percentages exclude pushes and passes and say nothing about returns at a given price.

## What counted

We used the [season replay](season-elo-audit.md) and the margin slope fitted on the preceding four seasons. Each projection uses the teams’ ratings and rest before the game. The replay rounds the projected home margin to a tenth of a point, adds the signed home handicap and picks the home team if positive, the visitors if negative, or passes at zero. The actual home margin plus that same handicap determines the result. Zero is a push on a pick.

The [pinned archive](https://github.com/sportsdataverse/hoopR-nba-data/blob/7be25dae2ebe5f6027f5343a4ab3195caa61aee5/nba/betting_lines/closing_lines_odds_api.parquet) uses a closing consensus across sportsbooks. See its [field definitions](https://github.com/llimllib/nba_data/blob/main/docs/DATA_DICTIONARY.md). We required an exact game match, at least two books, a snapshot within 24 hours before the game, start times within an hour of one another, and consistent signed whole or half-point lines. The strict replay rejected 1,076 late quotes and one quarter-point consensus.

The [live record](accuracy.md) starts with forecasts actually saved before tip, uses the first eligible quoted pair for the experimental spread, and grades published Best Bets separately. The archive cannot reconstruct those records. The replay writes nothing to the app.

## Reproduce

Follow the [scoreboard download instructions](season-elo-audit.md#reproduce) and keep the same shell with the directory variable set. Use Python 3.11 or newer with pyarrow installed. From the repository root, run

```bash
curl -fLsS https://raw.githubusercontent.com/sportsdataverse/hoopR-nba-data/7be25dae2ebe5f6027f5343a4ab3195caa61aee5/nba/betting_lines/closing_lines_odds_api.parquet -o "$directory/closing.parquet"
python3 scripts/audit-spread-archive.py "$directory" "$directory/closing.parquet"
```
