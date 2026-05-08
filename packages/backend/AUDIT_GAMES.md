# Game-Level Prediction Audit — Totals, Spread, Win Probability

Scope: `matchupAnalyzer.ts::computeProjection` (line 6112), the `playoffSeriesContext`, `gameH2HMonteCarlo`, `homeCourtResiduals` post-adjustments, and `calibration.ts::applyCorrections`.

Key structural finding: **schedule context (travel/altitude/day-game/road-trip leg/timezone shift) and referee crew effects already exist as ingested data and are wired into the per-player factor stack, but they DO NOT flow into the team-level `impliedTotal / impliedMargin / homeWinProb` formula.** Calibration coefficients only learn `paceVsLeague`, `b2b`, `offRating`, `defRating`, `starOutImpact`, `restDiff`, `h2hTotalDelta`, `formDiff` — eight features. This is the largest blind spot we have.

---

## (a) Game Total Points

### Currently considered
| Variable | Where |
|---|---|
| Pace (matchup avg, NBA.com possessions/48) | `computeProjection` ~6228 |
| Off/Def rating (per-100), three-scope blend (season/15/5) | ~6229–6231, `blendAdvancedSnapshot` |
| Recent game-total avg (fallback) | ~6256 |
| Star-out impact drain (×0.04 pts/ELO) | ~6233 |
| H2H bootstrap empirical total (Bayesian) | `gameH2HMonteCarlo.ts` |
| Pace vs league residual coef | `calibration.ts` paceTotalSlope |
| B2B residual coef | b2bTotalEffect |
| OffRating / DefRating residual coef | offRatingTotalSlope, defRatingTotalSlope |
| Rest diff residual coef | restDiffTotalSlope |
| H2H delta residual coef | h2hTotalSlope |
| Form diff residual coef | formDiffTotalSlope |

### Considered but possibly mis-weighted
| Variable | Issue | Priority |
|---|---|---|
| Star-out drain coef 0.04 pts/ELO | Hardcoded; never recalibrated. Empirically Wemby-out shifts totals ~3–5 pts; current fires ~1.5 pts on 40 ELO drain. | MED |
| ±12 pt deviation cap on advanced-stats total | Caps a real blowout-pace game (DEN/SAC, MIL/IND can run 245+) at the league-mean ±12 = 214–238 window. We have data showing Pacers-era teams pushed 250+. | MED |
| Calibration uses last 100 reconciled games only | Cross-season — early-season predictions inherit prior season's offset; intra-season scoring environment shifts (rule changes, foul-call POE) get swamped. | LOW |

### Missing — high-leverage
| Variable | Effort | Priority | Have data? | Notes |
|---|---|---|---|---|
| **Referee crew foul-call rate** | S | HIGH | YES — `RefereeFoulStats`, `loadRefereeCrewEffect` | Crew effect feeds players but never reaches `impliedTotal`. Tight crews +2–4 pts via FTAs (NBAstuffer, FiveThirtyEight, Action Net). |
| **Altitude (DEN/UTA visiting)** | S | HIGH | YES — `scheduleContext.ALTITUDE_VENUES` | Documented ~2–4% scoring depression for visitors at DEN/UTA. Currently baked into individual player factors only. |
| **Travel distance / red-eye / TZ-shift B2B** | S | HIGH | YES — `scheduleContext` (timezone, road-trip leg) | ESPN BPI explicitly adjusts for travel distance + rest interaction. Long road-trip leg is a known total suppressant. |
| **Four Factors residual (eFG, TOV%, OREB%, FT rate)** | M | HIGH | PARTIAL — `astPct/orebPct/drebPct` ingested; eFG/TOV/FT rate need confirmation | Off/def rating already encodes these but masks shooting variance. Cleaning the Glass treats four factors as primary inputs, not derived. |
| **3PT-rate × 3PT-allowed-rate interaction** | M | HIGH | PARTIAL — opponent-allowed rates exist per-zone | Two volume-3PT teams produce wider total distribution; teams that allow corner threes specifically (skill, ~17% YoY r) suppress/inflate totals beyond what raw def-rating captures (PowerRank, Strickland). |
| **Garbage-time / blowout deflation** | M | MED | YES — projectedAbsMargin available | When projected margin >15, true total tracks ~3–6 pts UNDER raw rating math (starters sit, pace dies). Currently no compression on lopsided projections. |
| **Schedule density (3-in-4, 4-in-6)** | S | MED | YES — derivable from `scheduleContext.daysOfRest` history | B2B alone misses cumulative legs; CTG and Inpredictable both quantify. |
| **Coach pace/style vs season norm** | L | MED | NO — would need coach changes table | Mid-season coach changes routinely shift pace by 3–5 possessions. |

### Missing — speculative
| Variable | Effort | Priority | Notes |
|---|---|---|---|
| Day-game flag | S | LOW | Already in scheduleContext; not used at game level. ~1 pt suppressant historically. |
| Nationally-televised flag | S | LOW | Star-team uplift ~+1 pt from longer minutes. |
| Final-week / tank-mode flag | M | LOW | Late-March bottom-5 teams play ~6 pts looser totals. |
| Playoff seeding leverage | M | LOW | Locked seed → resting; G1-of-series → tighter totals. Partly covered by playoffSeriesContext. |

---

## (b) Spread / Margin

### Currently considered
| Variable | Where |
|---|---|
| ELO diff /28 (NBA-tuned) | `computeProjection` ~6161 |
| Flat HOME_COURT = 85 ELO ≈ +3 pts | ~6133 |
| Per-team home-court residual delta (cap ±3) | `homeCourtResiduals.ts` |
| Form-margin diff ×0.12 (cap ±2) | ~6172 |
| Net-rating diff ×0.18 (cap ±2.5) | ~6174 |
| Injury drain on ELO (status-weighted) | ~6139–6149 |
| Game-7 shrink ×0.55, conv ×0.85, momentum cap ±5 | `playoffSeriesContext.ts` |
| H2H bootstrap empirical margin (Bayesian, venue-conditional, injury-weighted) | `gameH2HMonteCarlo.ts` |
| Calibration: marginScale + 8 context slopes (pace, b2b, off, def, star, rest, h2h, form) | `calibration.ts` |
| Home-court residual on calibration side | homeMarginAdjust ±2.5 |

### Considered but possibly mis-weighted
| Variable | Issue | Priority |
|---|---|---|
| Form-margin clip ±2 | Genuine 8–10 game hot/cold streaks (LAL Mar-25, OKC Feb-24) move by 6+ pts; clip of 2 is too tight. | MED |
| Net-rating clip ±2.5 | Same reasoning — top-vs-bottom (BOS @ WAS) net-rating gap of 18 collapses to +2.5 instead of ~+4. | MED |
| `HOME_COURT = 85` ELO single constant | OK as prior, but not season-updated; modern HCA has trended ~2.0 not 2.5. | LOW |

### Missing — high-leverage
| Variable | Effort | Priority | Have data? | Notes |
|---|---|---|---|---|
| **Lineup-adjusted (RAPM-style) talent diff** | L | HIGH | NO — would require per-lineup tracking | Box-score-only ELO double-counts star presence. RAPTOR/RAPM separates on-court signal from box. |
| **Defender matchup vs opposing top scorer** | M | HIGH | YES — `PlayerDefenderMatchup` exists, `defenderEffects.ts` | Same pattern as referees: feeds player props, not team margin. Top defender lock on opp star = ±2 pts margin. |
| **Travel/TZ-shift asymmetry (margin, not just total)** | S | HIGH | YES — scheduleContext | Visiting team crossing 3 TZs east on B2B loses ~2.5 pts (Inpredictable). |
| **Playoff experience minutes-weighted** | M | MED | PARTIAL — `PlayerInjuryStint` + roster mins | 538 explicitly applies; we don't. Esp matters G1 of a series. |
| **Coaching matchup / out-of-timeout offense** | L | MED | NO | Pop, Spo are reliably +1 pt/game vs implied. |
| **Bench depth gap** | M | MED | YES — derivable from impactValue tail | Top-7 only; rest-of-bench gap shows up in long playoff series. |

### Missing — speculative
| Variable | Effort | Priority | Notes |
|---|---|---|---|
| Revenge-game flag | S | LOW | Documented ~+0.7 pt effect; tiny but free. |
| First meeting of season | S | LOW | Slight under (unfamiliarity). |
| Specific lineup match-up size advantage | L | LOW | Hard to encode generically. |

---

## (c) Home Win Probability

### Currently considered
| Variable | Where |
|---|---|
| Logistic of impliedMargin (divisor 5.8) | ~6184 |
| All margin inputs above (transitively) | — |
| winProbBlend toward 0.5 (cap 0.30) | calibration.ts |
| 8 context slopes on Brier residual | calibration.ts |
| homeWinProbAdjust (cap ±0.08) | calibration.ts |
| Game-7 win-prob shrink ±0.05 | playoffSeriesContext.ts |

### Considered but possibly mis-weighted
| Variable | Issue | Priority |
|---|---|---|
| Logistic divisor 5.8 (single constant) | Not regime-aware — playoff games and high-variance late-season games show wider distributions; divisor should expand. | MED |
| 0.02–0.98 floor/ceiling | Reasonable, but obscures situations where book is at 0.99 (BOS vs CHA, Wemby out). | LOW |

### Missing — high-leverage
| Variable | Effort | Priority | Have data? | Notes |
|---|---|---|---|---|
| **Variance regime (3PT-volume teams)** | M | HIGH | YES — derivable from advanced stats | Two-team 3PT-volume game has wider win-prob distribution; logit slope should flatten. Action Network, ShotQuality both adjust. |
| **Closing-line implied prob as Bayesian prior** | S | HIGH | PARTIAL — we capture `bookSpreadHome` | Sportsbook close is the single best predictor; blending 30% toward it tightens Brier ~10%. |
| **"Pure" road wins last 10** | S | MED | YES — derivable | Captures team road-toughness independent of opponent quality. |
| **Fatigue index (cumulative minutes last 7 days for top-3 players)** | M | MED | YES — PlayerGameLog | Direct margin/winprob lever in late-season + playoff. |

### Missing — speculative
| Variable | Effort | Priority | Notes |
|---|---|---|---|
| Streak-length flag (5+ wins) | S | LOW | Mild forward bias documented but small. |
| Public-money fade indicator | M | LOW | Requires line-movement ingest. |

---

## Top recommended additions (by ROI)

1. **Plumb refereeCrew + scheduleContext (travel/altitude/TZ/road-leg) into `computeProjection`**, not just per-player factors. Effort S, priority HIGH — data already ingested.
2. **Add closing-line Bayesian blend on win prob.** Effort S, HIGH — `bookSpreadHome` already captured.
3. **Garbage-time / blowout-deflation compressor on totals when |projectedMargin|>15.** Effort S, MED.
4. **Add fatigue-index (cumulative starter minutes 7d) and 3PT-volume variance regime.** Effort M each, MED–HIGH.
5. **Loosen form/net-rating clips from ±2/±2.5 to ±3.5/±4** — they currently squash legitimate signal.

Sources consulted: FiveThirtyEight CARMELO/RAPTOR methodology, ESPN BPI methodology, NBAstuffer referee-effect, Cleaning the Glass four-factors, Power Rank 3PT regression studies.
