"""
Rigorous statistical-significance test of estimator alternatives.

Pulls the same reconciled rows the prior agent used and computes:
  - mean
  - median
  - weighted median (recency-weighted: weights = [1..N])
  - trimmed mean (drop top + bottom)

For each row we use the player's 7 most-recent prior games (predictedAt > game.date).
For each pair of estimators we run a hierarchical (player-clustered) bootstrap
with 1000 resamples, computing 95% CIs on the MAE difference.
"""
import json
import os
import re
import sys
import math
import urllib.parse
import statistics
from collections import defaultdict
import numpy as np
import pg8000.dbapi

STATE_PATH = r"C:\Users\josep\OneDrive\Desktop\lfg\deploy\.azure-state.json"

with open(STATE_PATH, "rb") as fh:
    raw = fh.read()
if raw[:3] == b"\xef\xbb\xbf":
    raw = raw[3:]
state = json.loads(raw.decode("utf-8"))
db_url = state["databaseUrl"]

# Parse postgres URL by hand (pg8000 doesn't take a URL)
u = urllib.parse.urlparse(db_url)
db_user = urllib.parse.unquote(u.username)
db_pass = urllib.parse.unquote(u.password)
db_host = u.hostname
db_port = u.port or 5432
db_name = u.path.lstrip("/")
# strip query (sslmode=require)
print(f"Connecting to {db_host}/{db_name} as {db_user}", file=sys.stderr)

conn = pg8000.dbapi.connect(
    user=db_user,
    password=db_pass,
    host=db_host,
    port=db_port,
    database=db_name,
    ssl_context=True,
)
cur = conn.cursor()

STATS = ["points", "rebounds", "assists", "threes"]

# Pull all reconciled rows that have an actual_value (this is what the prior
# agent referred to as "reconciled" rows). Limit to the 4 stats studied.
cur.execute(
    """
    SELECT p.id, p.player_id, p.stat, p.actual_value, g.date
      FROM player_prop_predictions p
      JOIN games g ON g.id = p.game_id
     WHERE p.actual_value IS NOT NULL
       AND (p.dnp IS NULL OR p.dnp = false)
       AND p.stat IN ('points','rebounds','assists','threes')
    """
)
rec_rows = cur.fetchall()
print(f"Reconciled rows total: {len(rec_rows)}", file=sys.stderr)

# Build per-player game-log table once.
cur.execute(
    """
    SELECT l.player_id, l.points, l.rebounds, l.assists, l.threes_made, g.date
      FROM player_game_logs l
      JOIN games g ON g.id = l.game_id
    """
)
log_rows = cur.fetchall()
print(f"Game-log rows total: {len(log_rows)}", file=sys.stderr)
cur.close()
conn.close()

# Index logs by player and pre-sort by date asc.
logs_by_player = defaultdict(list)
for pid, pts, reb, ast, t3, date in log_rows:
    logs_by_player[pid].append((date, int(pts), int(reb), int(ast), int(t3)))
for pid in logs_by_player:
    logs_by_player[pid].sort(key=lambda r: r[0])

STAT_IDX = {"points": 1, "rebounds": 2, "assists": 3, "threes": 4}


def estimators(values_oldest_first):
    """Return (mean, median, weighted_median, trimmed_mean)."""
    arr = np.array(values_oldest_first, dtype=float)
    n = len(arr)
    mean_ = float(np.mean(arr))
    median_ = float(np.median(arr))

    # Recency weights 1..N (newest highest)
    weights = np.arange(1, n + 1, dtype=float)
    order = np.argsort(arr)
    sv = arr[order]
    sw = weights[order]
    cum = np.cumsum(sw)
    half = sw.sum() / 2.0
    idx = int(np.searchsorted(cum, half))
    if idx >= n:
        idx = n - 1
    wmedian_ = float(sv[idx])

    # 14% trim each side -> 1 of 7
    if n >= 5:
        k = max(1, int(round(n * 0.14)))
        trim = np.sort(arr)[k:n - k]
        trimmed_ = float(np.mean(trim)) if len(trim) > 0 else mean_
    else:
        trimmed_ = mean_

    return mean_, median_, wmedian_, trimmed_


# Build the working set: for each reconciled row, gather the 7 most-recent prior games.
records = []  # list of dicts with player_id, stat, actual, residuals per estimator
for pred_id, pid, stat, actual, gdate in rec_rows:
    logs = logs_by_player.get(pid, [])
    prior = [r for r in logs if r[0] < gdate]
    if len(prior) < 7:
        continue
    last7 = prior[-7:]  # oldest to newest
    si = STAT_IDX[stat]
    vals = [r[si] for r in last7]
    m, med, wm, tm = estimators(vals)
    a = float(actual)
    records.append({
        "player_id": pid,
        "stat": stat,
        "actual": a,
        "abs_mean": abs(m - a),
        "abs_median": abs(med - a),
        "abs_wmedian": abs(wm - a),
        "abs_trimmed": abs(tm - a),
    })

print(f"Reconciled rows with >=7 priors: {len(records)}", file=sys.stderr)
if not records:
    sys.exit("No qualifying rows.")

# Stat counts
from collections import Counter
print("Per-stat n:", Counter(r["stat"] for r in records), file=sys.stderr)

# Convert to numpy structures grouped by stat AND globally for clustering.
by_stat = defaultdict(list)
for r in records:
    by_stat[r["stat"]].append(r)


def mae_for(rows, key):
    if not rows:
        return float("nan")
    return float(np.mean([r[key] for r in rows]))


def player_clustered_bootstrap(rows, key_a, key_b, n_boot=1000, seed=42):
    """
    Hierarchical bootstrap: resample player CLUSTERS with replacement; each
    resampled player contributes ALL their rows. Returns (diff_mean, ci_low,
    ci_high, p_one_sided) where diff = MAE_a - MAE_b on each replicate.
    """
    rng = np.random.default_rng(seed)
    by_player = defaultdict(list)
    for r in rows:
        by_player[r["player_id"]].append(r)
    players = list(by_player.keys())
    P = len(players)
    diffs = np.empty(n_boot)
    for b in range(n_boot):
        idx = rng.integers(0, P, P)
        sample_a = []
        sample_b = []
        for j in idx:
            for r in by_player[players[j]]:
                sample_a.append(r[key_a])
                sample_b.append(r[key_b])
        diffs[b] = float(np.mean(sample_a) - np.mean(sample_b))
    obs = mae_for(rows, key_a) - mae_for(rows, key_b)
    lo = float(np.percentile(diffs, 2.5))
    hi = float(np.percentile(diffs, 97.5))
    # one-sided p: prob the loser actually has lower-or-equal MAE
    if obs >= 0:
        p = float(np.mean(diffs <= 0))
    else:
        p = float(np.mean(diffs >= 0))
    return obs, lo, hi, p, P


KEYS = {
    "mean": "abs_mean",
    "median": "abs_median",
    "wMedian": "abs_wmedian",
    "trimmedMean": "abs_trimmed",
}

print("\n=== OVERALL MAE ===")
for label, k in KEYS.items():
    print(f"  {label:12s} n={len(records)} MAE={mae_for(records, k):.4f}")

print("\n=== Section 1: Pairwise pooled (player-clustered) bootstrap ===")
pairs = [
    ("wMedian", "trimmedMean"),
    ("wMedian", "median"),
    ("wMedian", "mean"),
    ("trimmedMean", "median"),
    ("trimmedMean", "mean"),
    ("median", "mean"),
]

results_pooled = []
for a, b in pairs:
    obs, lo, hi, p, P = player_clustered_bootstrap(
        records, KEYS[a], KEYS[b], n_boot=1000, seed=7
    )
    winner = b if obs > 0 else a  # negative diff => key_a (=a) is lower => a wins
    sig = "SIG" if (lo > 0 or hi < 0) else "NOT SIG"
    print(
        f"  {a} - {b}: diff={obs:+.4f} (a-b)  CI=[{lo:+.4f}, {hi:+.4f}]  p={p:.3f}  P_clusters={P}  WINNER={winner}  {sig}"
    )
    results_pooled.append((a, b, obs, lo, hi, p, P, winner, sig))

print("\n=== Section 2: Per-stat detail ===")
for stat in STATS:
    rows = by_stat[stat]
    if not rows:
        continue
    print(f"\n-- {stat} (n={len(rows)}) --")
    for label, k in KEYS.items():
        print(f"     {label:12s} MAE={mae_for(rows, k):.4f}")
    # focus on wMedian vs trimmedMean
    for a, b in [("trimmedMean", "wMedian")]:
        obs, lo, hi, p, P = player_clustered_bootstrap(
            rows, KEYS[a], KEYS[b], n_boot=1000, seed=11
        )
        sig = "SIG" if (lo > 0 or hi < 0) else "NOT SIG"
        winner = "trimmedMean" if obs < 0 else "wMedian"
        print(
            f"     {a} - {b}: diff={obs:+.4f}  CI=[{lo:+.4f},{hi:+.4f}]  p={p:.3f}  WINNER={winner}  {sig}"
        )

print("\n=== Section 2b: Drop worst-fit player robustness ===")
# For each stat, find the player with the highest mean error using the wMedian
# residual (or trimmedMean — pick the comparison estimator), drop them, re-run
# the test.
for stat in STATS:
    rows = by_stat[stat]
    if not rows:
        continue
    err_by_player = defaultdict(list)
    for r in rows:
        err_by_player[r["player_id"]].append(r["abs_wmedian"])
    worst = max(err_by_player.items(), key=lambda kv: np.mean(kv[1]))[0]
    rows2 = [r for r in rows if r["player_id"] != worst]
    obs, lo, hi, p, P = player_clustered_bootstrap(
        rows2, KEYS["trimmedMean"], KEYS["wMedian"], n_boot=1000, seed=21
    )
    sig = "SIG" if (lo > 0 or hi < 0) else "NOT SIG"
    winner = "trimmedMean" if obs < 0 else "wMedian"
    print(
        f"  {stat}: drop player {worst} (n_remaining={len(rows2)}) "
        f"diff(trimmedMean-wMedian)={obs:+.4f} CI=[{lo:+.4f},{hi:+.4f}] WINNER={winner} {sig}"
    )

print("\n=== Section 3: Power analysis ===")
# Use paired-t formula on the cluster-mean residuals to estimate detectable
# delta at alpha=0.05, two-sided, 80% power.
# Cluster-level analysis: compute, for each player cluster, the difference of
# per-cluster mean residual (trimmedMean - wMedian). Then SD across clusters.
clusters = defaultdict(list)
for r in records:
    clusters[r["player_id"]].append(r["abs_trimmed"] - r["abs_wmedian"])
diff_per_cluster = np.array([np.mean(v) for v in clusters.values()])
P = len(diff_per_cluster)
sd = float(np.std(diff_per_cluster, ddof=1))
mean_d = float(np.mean(diff_per_cluster))
# Min detectable effect at alpha=0.05 two-sided, power=0.80 with paired t
# MDE ~ (t_{a/2,P-1} + t_{1-power,P-1}) * sd / sqrt(P)
# Approx with z values: 1.96 + 0.84 = 2.80
mde = 2.80 * sd / math.sqrt(P)
print(f"  cluster-level diff (trimmedMean-wMedian): mean={mean_d:+.4f}  SD={sd:.4f}  P={P}")
print(f"  Minimum detectable MAE difference (player-clustered, 80% power, alpha=.05): |delta| >= {mde:.4f}")

# How many MORE rows to detect 0.05 MAE diff at 80% power?
target = 0.05
# Solve sd/sqrt(P_new) = target/2.80
P_needed = math.ceil((sd / (target / 2.80)) ** 2)
rows_per_cluster = len(records) / P
extra_rows = max(0, math.ceil(P_needed * rows_per_cluster) - len(records))
extra_clusters = max(0, P_needed - P)
print(
    f"  To detect 0.05 MAE diff at 80% power need ~{P_needed} player-clusters "
    f"(currently {P}); ~{extra_clusters} more clusters "
    f"or ~{extra_rows} more rows assuming current rows/cluster ratio "
    f"({rows_per_cluster:.2f}).",
)

# Also report power at observed differences
import scipy_lite
# scipy not available — skip noncentral t approximation; we have MDE + p-values

print("\n=== Section 4: Summary ===")
diff_overall = mae_for(records, "abs_trimmed") - mae_for(records, "abs_wmedian")
abs_diff = abs(diff_overall)
print(f"  overall MAE diff (trimmedMean - wMedian) = {diff_overall:+.4f}")
print(f"  MDE = {mde:.4f}  -> observed diff is "
      f"{'INSIDE' if abs_diff < mde else 'OUTSIDE'} the noise floor")

print("DONE")
