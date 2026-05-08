# Player-Prop Model Audit

Audit of the player-projection path in `matchupAnalyzer.ts` and support modules vs published
methodology (RotoGrinders, leans.ai, OddsIndex) and sharp-bettor practice.

**Priority** HIGH = markets reliably price · MED = secondary · LOW = niche.
**Effort** S = derive from existing tables · M = new aggregator + factor · L = new data ingest.

---

## 1. Points

### Currently considered

| Factor | Where |
|---|---|
| last-3 vs last-7 acceleration | `projectPlayerScoring` 4875 |
| Opponent ePts in primary shot zone | 4889 |
| Usage redistribution (volume + minutes channels) | 4916 (fed by `playerImpact.ts`) |
| Limited-minutes role cap | 4939 |
| Vs-this-opponent / home-away / heavy-vs-light-min splits | 4961, 4978, 5007 |
| Closeout / elimination | 5028 |
| Back-to-back penalty | 5046 |
| Implied team total vs recent scoring | 5056 |
| Blowout risk (ABS margin ≥15) | 5076 |
| Per-pair defender effect, exposure-aware | `applyDefenderEffectToProjections` 2429 |
| Teammate-out WOWY, exposure-aware | teammateOutEffects.ts |
| Scenario-matched baseline (defender + outs combo) | scenarioBaseline.ts |
| Travel: long road, altitude, day game, TZ-shift B2B, first home back | 2638-2727 |
| Referee crew foul-rate effect | 2735 |
| Returning-from-injury ramp (games 1-3 back) | 2760 |
| Opponent last-5 defRating delta | 2782 |
| Career mastery vs opponent (≥5 games) | 2807 |
| Hierarchical factor calibration (player→archetype→stat→label) | playerPropCalibration.ts |

### Considered but possibly mis-weighted

| Issue |
|---|
| Opponent zone defense uses team aggregate; **position-specific defense** (vs SF, vs C) is not isolated. |
| Defender effect assumes the defender guards the player ALL minutes (`expectedPossessions = mpg/48 × pace × 0.9`). Real assignment shares are 35-70%. |
| B2B blanket -4.5% — should vary by age and minutes load (>32yo + >34mpg take -7-10%; sub-28 regulars closer to -1%). |
| `playerShareOfTeamStat` is never multiplied (`void share` at line 5448) — captured implicitly via baseline only. |
| "Limited minutes" only fires on `roleMinutes < 28`; doesn't catch 30-mpg-projected vs 36-mpg-baseline mismatch. |
| Implied team total uses team_recentScoring (not opponent-adjusted possessions × eff). |

### Missing — high-leverage

| Variable | Why it matters | Data we have | Pri/Eff |
|---|---|---|---|
| **Projected minutes tonight** | RotoGrinders 20-25% weight — biggest non-baseline lever. Baseline IS recent PPG, so role swaps from rest/injury don't fire. | LineupSnapshot, PlayerGameLog.minutes. | HIGH/M |
| **Opponent positional defense (DvP)** | Universal — opp PPG-allowed-vs-SFs differs from vs-Cs. We use zone aggregates only. | PlayerGameLog + Player.position. | HIGH/M |
| **Foul × ref interaction** (per-player) | Tight crews × high-PF players lose 4-8 mpg. Ref factor is game-total only. | PlayerGameLog.personalFouls + RefereeFoulStats. | HIGH/S |
| **Q4-on-floor probability** | Lead-curve sharper than ABS-margin≥15 cutoff. Losing-side stars actually lose less Q4 than winners. | LineupSnapshot.period + scores. | HIGH/M |
| **Teammate-IN effects (WOWY both directions)** | When star RETURNS, beneficiaries' volume drops — mirror of teammate-out, currently one-direction. | teammate_out_effects has both buckets. | HIGH/S |
| **5-man lineup / on-off context** | "SGA usage with Caruso ON, Dort OFF". Table exists but is not joined at projection time. | LineupSnapshot. | HIGH/L |
| **FTr × ref × opp foul rate** | High-FTr scorers bump on tight crews + foul-prone opps. | ftAttempted, RefereeFoulStats. | HIGH/S |
| **Shot-quality regression (xFG% vs realized)** | Heater above career xFG% regresses. Heating-up factor is make-based, not xFG%-based. | Shots table. | MED/L |

### Missing — speculative

| Variable | Note | Pri/Eff |
|---|---|---|
| Opponent transition rate (run-and-gun gives easy buckets to slashers) | Possessions × early-clock FG. | MED/L |
| Coach scheme (drop coverage suppresses pull-up 3s, switch suppresses screens) | No data. | LOW/L |
| Q1 minutes / starter-vs-bench role within rotation | LineupSnapshot.period available. | MED/M |
| Days-of-rest non-linearity (4+ days = rust, not rejuvenation) | Only `==0` case fires. | LOW/S |

---

## 2. Rebounds

### Currently considered

| Factor | Where |
|---|---|
| Last-3 acceleration, pace (~1.2%/pt) | 5288, 5305 |
| Opponent OREB% / DREB% | 5334 |
| Opponent allowed RPG | 5421 |
| Vs-opp / home-away / heavy-vs-light-min splits | 5482-5555 |
| B2B, blowout, implied total, usage minutes-lift | shared |

**Note:** Defender effect short-circuits non-points/threes/assists — no defender factor on rebounds (correct).

### Missing — high-leverage

| Variable | Why | Data | Pri/Eff |
|---|---|---|---|
| **Opponent shot mix (3PA% / mid / paint)** | Long rebs off 3s favor guards; short ones favor centers. | Shots table. | HIGH/M |
| **Player OREB/DREB split × opp OREB/DREB** | OREB-heavy player vs DREB-locking opp = compound suppression. We use combined RPG only. | PlayerGameLog.offensiveReb/defensiveReb. | HIGH/S |
| **Opponent eFG% allowed** | More misses → more boards. Implicit, never used. | TeamAdvancedStats.efgPct. | HIGH/S |
| **Pace × OREB% combined** | Possessions × second-chance compounds. We apply independently. | Have both. | MED/S |
| **Frontcourt teammate WOWY (bigs)** | Drummond +5-7 RPG with Embiid out. teammate_out covers data; verify front-court coverage. | teammate_out_effects. | MED/S |

### Missing — speculative

Box-out scheme (LOW/L); foul trouble for opp's primary rebounder (MED/S).

---

## 3. Assists

### Currently considered

| Factor | Where |
|---|---|
| Last-3 acceleration, pace (~1.8%/pt) | shared |
| Team astPct (high-passing offense) | 5402 |
| Opponent allowed APG | 5421 |
| Defender effect (per-100 ast delta) | 2456 |
| Splits, B2B, blowout, implied total | shared |

### Missing — high-leverage

| Variable | Why | Data | Pri/Eff |
|---|---|---|---|
| **Teammate FG% trend on the floor** | Assists need a teammate to make the pass. Cold last-5 teammates → -10-15%. | Teammate PlayerGameLog. | HIGH/M |
| **Opp defensive switching frequency** | Switching suppresses P&R assists; drop coverage allows more. | Not in any table. | HIGH/L |
| **Opp steal / TOV-forced rate** | Pressure D forces TOs that kill assist opps. | TeamAdvancedStats.tovPct allowed. | HIGH/S |
| **Teammate 3PA volume on floor** | More 3PA → more potential assists. Lineup-level. | LineupSnapshot + Shots. | MED/M |
| **Potential-assist rate vs realized AST** | Gap reveals teammate-shot luck regression. | NBA Stats; not ingested. | MED/L |

### Missing — speculative

Coach pace+ATO trend (LOW/L).

---

## 4. Threes

### Currently considered

| Factor | Where |
|---|---|
| Last-3 acceleration, pace (~1.5%/pt) | shared |
| Opp ePts on 3PT zones × player threesShareOfDiet | 5367 |
| Opponent allowed 3PM | 5421 |
| Defender effect (per-100 threes delta) | 2456 |
| Splits, B2B, blowout, implied total, day-game, altitude (visitor) | shared |

### Considered but possibly mis-weighted

| Issue |
|---|
| `threesShareOfDiet` defaults to 0.5 when unknown — half the league has bad 3PA priors. Should use per-position prior. |
| Opponent 3PT zone ePts averages all 3PT zones together, doesn't condition on closeouts vs catch-and-shoot vs pull-up. |

### Missing — high-leverage

| Variable | Why | Data | Pri/Eff |
|---|---|---|---|
| **Catch-and-shoot vs pull-up 3PA split** | Pull-up shooters (Lillard) regress harder defended; C&S (Kennard) need teammate creation. | NBA Tracking — not ingested. | HIGH/L |
| **Corner-3 vs above-break-3 by player diet** | We average across 3PT zones; should fire separately by corner-3 share. | Shots table. | HIGH/S |
| **Wide-open-3 rate allowed** | Best leading indicator of 3PM volatility. | NBA Tracking — not ingested. | HIGH/L |
| **Teammate creation form** | Hot Doncic feeds open Klay. | Available. | MED/M |
| **3PT% regression to xFG%** | Heater regresses; Heating-up is make-based not xFG%-based. | Shots table. | MED/M |

### Missing — speculative

Coach scheme: 3PT action frequency (LOW/L); defensive 3-point gravity off non-shooters (LOW/L).

---

## 5. PRA

PRA = points + rebounds + assists, composed after factor-correction. Inherits all upstream gaps.

- **Component correlation absent.** MC is independent per component; high-PPG correlates with high-AST (usage compounds). Independence understates variance. **MED/M.**
- **No PRA-level calibration tier.** Corrections live at (player, stat, label); PRA hit-rate isn't a feedback loop. **MED/S.**

---

## Cross-cutting structural gaps

1. **No projected-minutes pipeline.** Largest lever in public models; role swaps from rest/injury news aren't captured. **HIGH/M.**
2. **LineupSnapshot unused at projection time.** 5-man unit context data-ready but not joined. **HIGH/L.**
3. **No position-vs-position defense (DvP).** Universal in public models, absent here. **HIGH/M.**
4. **No coach / scheme dimension.** Drop vs switch coverage, ATO frequency. **MED/L.**
5. **FTr × ref crew not modeled.** One join from RefereeFoulStats × player FTr. **HIGH/S.**
6. **Q4-minutes probability vs binary blowout.** Lead-curve sharper than ABS-margin≥15. **HIGH/M.**
7. **WOWY only OUT direction.** Star-RETURNS is symmetric, worth firing. **HIGH/S.**

---

## References

- [RotoGrinders — Key Inputs in NBA Projections](https://rotogrinders.com/lessons/key-inputs-in-an-nba-projections-system-1144825)
- [RotoGrinders — Projected Minutes: Most Critical Stat](https://rotogrinders.com/lessons/projected-minutes-the-most-critical-opportunity-stat-in-nba-dfs-3147006)
- [leans.ai — NBA Player Prop Strategy 2026](https://leans.ai/nba-player-prop-strategy/)
- [OddsIndex — NBA Player Props Guide](https://oddsindex.com/guides/nba-player-props-guide)
- [Fantasy Team Advice — NBA Usage by Lineup & On/Off](https://fantasyteamadvice.com/nba/usage-rate)
