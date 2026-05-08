# Fix Relevance — Why Each Approved Change Is Worth Implementing Now

This is a per-fix justification: what real flaw it addresses, expected
magnitude of effect on projections, and why it's worth shipping now
versus parking. Anything weak/speculative is in the "Deferred" section
at the end.

---

## Phase 1 — Bug fixes (5 changes)

### 1.1 — `scenarioBaseline.ts:189` `Date.now()` → `asOf.getTime()`
- **Flaw:** Function takes `asOf: Date` "for back-test integrity" then
  ignores it for recency weights.
- **Magnitude:** Live mode unaffected (asOf ≈ now). **Back-tests are
  silently invalid** — every reconciliation/calibration audit we've
  done over historical data weighted matched games at ~0 against
  today, not the simulated tip-time. Every back-test number we've
  trusted in audits is suspect until this lands.
- **Why now:** One-character fix. Validates every other AFTER
  calibration check we'll run today. Without this, we can't trust the
  before/after delta on the reconciled-games metrics.

### 1.2 — Null-`reconciledAt` rows → `continue` + warn (defensive)
- **Flaw:** `?? new Date(0)` collapses null timestamps to weight 1.0
  (full weight), letting stale rows pin scale.
- **Magnitude:** Today: zero impact (upstream filter already drops
  nulls). If a future caller bypasses the filter, this branch silently
  poisons calibration.
- **Why now:** Defense-in-depth. Trivial to ship with this batch; sits
  next to 1.1 in the same module mental model.

### 1.3 — `scenarioBaseline.ts:297` shrinkage uses `weightedSamples`
- **Flaw:** Blend weight `w = samples / (samples + 4)` uses raw count;
  the mean it's blending uses recency-weighted samples. Internal
  inconsistency — old games get over-weighted in the blend.
- **Magnitude:** ~16pp less scenario weight for old-heavy matched
  pools; ~0.3-0.6 PPG closer to baseline projection mid in those
  cases. Direction is correct (we should trust old scenarios less).
- **Why now:** Internal consistency fix; pairs with 1.1 since both are
  in same file.

### 1.5 — Smooth threes-attempts scaling on defender deltas
- **Flaw:** `shrunkThreesDelta` propagates identically across pts/3PM
  even when pair has near-zero 3PA. Rim protectors (Gafford) get
  phantom 3PT defense credit on switches.
- **Magnitude:** Affects ~5-8 player projections per slate (centers
  guarding shooters). Phantom 3PT delta of 0.2-0.4 3PM per fire.
- **Why now:** Cheap multiplicative scaler `min(1, threesAttempted/8)`,
  no schema change, gentler than a hard gate.

### 3.3 — RS/playoff Bayesian blend on player baselines
- **Flaw:** Player-baseline query mixes 4 RS games (28 PPG) with 3
  playoff games (22 PPG) → median 25, while team total is deflated
  -4.5 for playoffs. Baseline and total disagree on regime.
- **Magnitude:** **Highest single-fix expected impact.** During
  playoffs (now), every player projection is ~1-3 PPG biased high
  because RS pace bleeds in. Affects every prop on tonight's slate.
- **Why now:** We're in playoffs. The bias is largest exactly today.

---

## Phase 2 — Total compression + defender (3 changes)

### 2.1 — `MAX_DEVIATION = 14` (lift from 12)
- **Flaw:** Hard clamp forces totals into [214, 238]. User's 7
  reconciled games had actuals 182–253; model predicted 219–229.
- **Magnitude:** This IS the total compression. Going to 14 expands
  the predictable range to [212, 240]. Combined with the 0.85
  regression already in place, raw totals up to ~245 now land at 240
  (vs clamped 238 today).
- **Why now:** Single constant. Direct measurable accuracy lift on
  the reconciled games. Held to 14 (not 25) per Chesterton — the
  clamp is a backstop, not a strait-jacket.

### 2.3 — Defender per-meeting soft demotion (Nance-Jr fix)
- **Flaw:** `orderBy: samples` ranks by cumulative recency-weighted
  partial possessions. A 5-poss-per-meeting × 12 games defender
  outranks a 28-poss-per-meeting × 2 games primary.
- **Magnitude:** Affects ~3-5 player projections per slate where the
  primary defender pick is wrong by a coincidence-defender.
- **Why now:** Cheapest safe form (soft demotion + graceful fallback),
  not a hard gate that breaks for traded players.

### 2.6 — B2B 3.0% home / 5.5% away (vs flat 4.5%)
- **Flaw:** Flat penalty ignores documented 2-3% home / 5-7% away
  asymmetry. Home B2Bs over-penalized; away B2Bs under-penalized.
- **Magnitude:** ±0.6 PPG swing on a 25 PPG star on an away B2B.
  Affects 1-3 games per night.
- **Why now:** Trivial code change; literature priors are solid;
  preserves audit-calibrated 4.5% midpoint.

---

## Phase 3 — Methodology refactors (2 changes)

### 3.1 — Generalize `buildPlayerBaseline` per-stat with percentile cap
- **Flaw:** Points uses elaborate sample-weighted blend + drift cap;
  rebs/ast/threes use raw last-7 weighted-median with no season
  anchor and no drift cap. A 5 RPG player with hot 3-game last-7 of
  9 RPG gets baseline=9 with zero shrinkage.
- **Magnitude:** Affects every non-points projection. Magnitude
  largest for low-baseline + hot-streak combos: ~0.5-1.5 stat units
  of shrinkage applied where today there is none.
- **Why now:** This is the silent counterpart to today's
  `clampSane` fix on points. Shipping clampSane on points alone
  leaves rebs/ast/threes with the same regime-mismatch hole.

### 3.4 — Same blend on team scoring + remove -4.5 deflator
- **Flaw:** Team `recentGameTotalAvg` mixes RS+playoff. With 3.3
  fixing player-side, leaving team-side mixed creates new
  inconsistency. The -4.5 flat playoff deflator stacks on top.
- **Magnitude:** Avoids double-count between blend and -4.5. Net
  total projection change should be small (the calibrated -4.5 was
  doing roughly the same work the blend will do); the win is
  consistency and let-the-data-tune behavior.
- **Why now:** Required to compose with 3.3. Skipping 3.4 would
  silently undo half of 3.3.

---

## Phase 4 — New infrastructure (3 changes)

### 4.1 — Cold-start minutes scaler (KEEP `refMin ≥ 10` gate)
- **Flaw:** Fringe step-up players (Whitmore on KD-out Rockets) are
  invisible to TeammateOutEffect (no ridge samples) AND invisible to
  the existing redistribution (gates filter them out).
- **Magnitude:** ~3-5 cold-start beneficiaries per slate. +1-3 PPG
  swing on each when the scaler fires. KD-out Whitmore: ~+2.6 PPG.
- **Why now:** Plugs the most-cited gap from prior audits. Bounded
  scaler [0.7, 1.4] + |delta|>4 minutes gate keeps it conservative.
  Per Chesterton: keep the 10-mpg gate; add the scaler ALONGSIDE,
  don't relax the existing safety.

### 4.3 — `becameOutAt` + `priorStatus` columns (no bulk invalidate)
- **Flaw:** No audit trail for "did the model see this player as out
  when projection was generated." Calibration can't ask.
- **Magnitude:** Pure observability lift; no projection change.
- **Why now:** Schema migration cost paid once; every future audit
  benefits. Read-side cache invalidation already exists at
  `games.ts:324-328` per Chesterton, so we skip the herd-risky
  bulk-invalidate hook.

### 4.4 — Pre-tip referee scrape with hardening
- **Flaw:** Referee factor only fires retroactively in calibration,
  never on live picks. Half the infrastructure built and unused.
- **Magnitude:** ±0.3-0.6 PPG on high-FT scorers when high-foul crew
  is assigned. ±2-3 pts on game total. Maybe 1-2 high-impact games
  per slate.
- **Why now:** Existing `refereeEffects.ts` consumer is null-safe.
  With (a) `source` column, (b) throwing shape-check, (c) post-game
  overwrite — the brittleness hedge concern is addressed.

---

## Phase 5 — Calibration tightening (1 change)

### 5.1 — Sample-size-dependent linear cutoff (z=0.5, NOT Wilson z=1.0)
- **Flaw:** Hard 0.55→0.75 ramp ignores standard error; at MIN_FIRES=15,
  CI is ±0.13, wider than the 0.20pp ramp.
- **Magnitude:** At MIN_FIRES=15 with proposed z=0.5: ~10-15% fewer
  borderline factors fire with non-1.0 scale. Wilson z=1.0 (rejected)
  would have been 30-50%.
- **Why now:** After Phases 1-3 produce clean back-test data via 1.1
  (asOf bug fix), the gate's input distribution shifts. Better to
  retune the gate AFTER seeing post-fix data than before. Stage last.

---

## Deferred / explicitly skipped

These were considered and rejected per Chesterton's-fence analysis.
Listed here for paper trail; not implemented.

| ID | Why skipped |
|---|---|
| 2.2 | Sportsbook closing totals beat public NBA models. 30% blend is the cheapest reliable accuracy our model gets. |
| 2.4 | Existing weighted-mean is statistically correct. "Double-shrink" framing was a misread. |
| 2.5 | `expectedPossessions` already encodes `matchupPace`. Adding `paceFactor` would double-count pace. |
| 3.2 | The line-5021 tilt is the deliberate residual heating signal after May 2026 V4 audit suppressed the heating-up factor for points. Removing it kills heating signal entirely. |
| 3.5 | Current code has explicit "calibration loop will tune" hook. Switching loses calibration history; propagates unverified rebs/ast linearity. |
| 1.4 | 60-day decay already weights 240+ day games <6%. Solves an imagined problem. |
| 1.6 | 0.8 was empirically fit on n=147; sd/mid measured 0.84. Pure Poisson c=1.05 under-bands heavy shooters by 34% — reverts the audit fix. |
| 4.2 | Per-team TZ map already exists in `scheduleContext.ts:40-54`. The ET hardcoding for `calendarDaysDiffET` is correct for rest-day classification. |
| 5.2 | Margin is mean-zero, total is mean-226. A ratio estimator on totals just measures league-mean drift, which `totalOffset` already captures. Don't add. |
| Lower pace gate | The May 2026 audit raised it specifically to fix multi-slope noise-fitting. Lowering re-introduces the failure mode. |
