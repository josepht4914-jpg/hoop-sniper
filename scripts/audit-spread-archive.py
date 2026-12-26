"""Offline 2025–26 replication against a pinned consensus archive. Python 3.11+, pyarrow.
Usage: python3 audit-spread-archive.py <monthly-ESPN-directory> <closing_lines_odds_api.parquet>
See docs/season-elo-audit.md for the scoreboards. Archive source:
https://raw.githubusercontent.com/sportsdataverse/hoopR-nba-data/7be25dae2ebe5f6027f5343a4ab3195caa61aee5/nba/betting_lines/closing_lines_odds_api.parquet
"""
from collections import Counter, defaultdict
from datetime import datetime
from math import copysign, floor, isfinite, sqrt
from pathlib import Path
from sys import argv
from zoneinfo import ZoneInfo
import json
import pyarrow.parquet as pq

EAST = ZoneInfo("America/New_York")
SLOPE = 0.049812715598611224


def regular_games(directory):
    games = []
    for month in ("202510", "202511", "202512", "202601", "202602", "202603", "202604"):
        events = json.loads((directory / (month + ".json")).read_text())["events"]
        for event in events:
            game = event["competitions"][0]
            if event["status"]["type"]["name"] == "STATUS_POSTPONED":
                continue
            if event["season"]["type"] != 2 or game["type"]["abbreviation"] in ("ALLSTAR", "CC"):
                continue
            assert event["season"]["year"] == 2026 and event["status"]["type"]["name"] == "STATUS_FINAL"
            tip = datetime.fromisoformat(event["date"])
            assert tip.tzinfo and tip.astimezone(EAST).strftime("%Y%m") == month
            sides = {side["homeAway"]: side for side in game["competitors"]}
            home, away = sides["home"], sides["away"]
            margin = int(home["score"]) - int(away["score"])
            assert margin
            games.append((tip, int(event["id"]), home["team"]["id"], away["team"]["id"],
                          margin, game.get("neutralSite", False)))
    assert len(games) == len({g[1] for g in games}) == 1230
    assert sorted(Counter(t for g in games for t in g[2:4]).values()) == [82] * 30
    return sorted(games)


def replay(games):
    ratings, last = defaultdict(lambda: 1505.0), {}
    brier = 0.0
    for tip, key, home, away, margin, neutral in games:
        day = tip.astimezone(EAST).date()

        def rest(team):
            if team not in last:
                return 0
            days = (day - last[team]).days
            assert days > 0
            return {1: -25, 2: 0, 3: 5}.get(days, 10)

        gap = ratings[home] - ratings[away] + (0 if neutral else 40) + rest(home) - rest(away)
        p = 1 / (1 + 10 ** (-gap / 400))
        predicted = floor(10 * gap * SLOPE + 0.5) / 10
        if home in last and away in last:
            yield tip, key, predicted, margin
        actual = int(margin > 0)
        brier += (p - actual) ** 2
        scale = (abs(margin) + 3) ** 0.8 / max(1, 7.5 + 0.006 * copysign(1, margin) * gap)
        delta = max(-50, min(50, 20 * scale * (actual - p)))
        ratings[home] += delta
        ratings[away] -= delta
        last[home] = last[away] = day
    assert abs(brier / len(games) - 0.20633649102640556) < 1e-10


def score(games, quotes, strict):
    count, months = Counter(), Counter()
    for tip, key, predicted, actual in games:
        quote = quotes.get(key)
        if (not quote or quote["match_method"] != "exact" or quote["n_books"] < 2 or
                quote["spread_source"] != "odds_api_consensus_close"):
            count["missing"] += 1
            continue
        posted = datetime.fromisoformat(quote["snapshot"])
        start = datetime.fromisoformat(quote["commence_time"])
        if posted >= start or (strict and posted >= tip):
            count["late"] += 1
            continue
        if (tip - posted).total_seconds() > 86400 or abs((tip - start).total_seconds()) > 3600:
            count["schedule mismatch"] += 1
            continue
        spread = quote["home_point"]
        if (not isfinite(spread) or spread != -quote["home_team_spread"] or
                not float(2 * spread).is_integer()):
            count["invalid or quarter line"] += 1
            continue
        months[tip.astimezone(EAST).strftime("%Y-%m")] += 1
        signal = predicted + spread
        cover = actual + spread
        result = ("pass" if signal == 0 else "push" if cover == 0 else
                  "win" if signal * cover > 0 else "loss")
        count[result] += 1
    n = count["win"] + count["loss"]
    assert n > 0
    p, z = count["win"] / n, 1.96
    center = p + z * z / (2 * n)
    width = z * sqrt((p * (1 - p) + z * z / (4 * n)) / n)
    denominator = 1 + z * z / n
    print("Both cutoffs" if strict else "Archive cutoff only (diagnostic, ineligible for live grading)")
    print(dict(count), "monthly coverage", dict(months))
    print(f'{p:.1%} of {n} decisions, approximate Wilson 95% interval '
          f'{(center-width)/denominator:.1%} to {(center+width)/denominator:.1%}')


if __name__ == "__main__":
    rows = list(replay(regular_games(Path(argv[1]))))
    assert len(rows) == 1214
    archive = pq.read_table(argv[2]).to_pylist()
    quotes = {entry["game_id"]: entry for entry in archive}
    assert len(quotes) == len(archive)
    score(rows, quotes, strict=True)
    score(rows, quotes, strict=False)
