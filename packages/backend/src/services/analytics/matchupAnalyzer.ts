// Matchup analyzer — builds a per-game offensive-vs-defensive tendency profile for both teams
// and flags mismatch zones (where one team's strong offense meets the other's weak defense).
// Uses existing shot data from the Shot table + Claude for the written summary.

import { Prisma, PrismaClient } from "@prisma/client";
import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import {
  applyCorrections,
  CapturedLine,
  getCurrentCorrections,
  PredictionContext,
  recordPrediction,
} from "./calibration";
import {
  FactorCorrections,
  getFactorCorrections,
  PlayerPropPredictionInput,
  recordPlayerPropPredictions,
  resolveCorrection,
} from "./playerPropCalibration";
import { getLinesForGame } from "../lines/sportsbookLines";
import {
  agreementForLeaning,
  loadExpertAgreement,
} from "../consensus/expertConsensus";
import { loadEffectsForBeneficiary } from "./teammateOutEffects";
import { loadOpponentPresenceEffects } from "./opponentPresenceEffects";
import {
  loadDefenderEffectsForShooter,
  createDefenderFallbackCache,
  type DefenderEffectLookup,
} from "./defenderEffects";
import {
  loadNeutralizedPointsByGame,
  blendCoverage,
} from "./defenderResidualBaseline";
import {
  loadRecentBaselineContext,
  exposureToDefender,
  exposureToTeammateOut,
  teammateRecentlyPresent,
  exposureToOpponent,
  exposureToOpponentPlayer,
  exposureSameVenueSide,
  exposureToAltitude,
  exposureToDayGame,
  exposureToLongRoadTrip,
  exposureToBackToBack,
  type RecentBaselineContext,
} from "./recentExposure";
import {
  loadScheduleContext,
  countGamesInLastDays,
  type ScheduleContextRow,
} from "./scheduleContext";
import {
  loadRefereeCrewEffect,
  type RefereeCrewEffect,
} from "./refereeEffects";
import {
  loadPlayoffSeriesState,
  applyPlayoffSeriesAdjustments,
} from "./playoffSeriesContext";
import { computeH2HMonteCarloAnchor } from "./gameH2HMonteCarlo";
import {
  getHomeCourtResiduals,
  homeCourtMarginDelta,
} from "./homeCourtResiduals";
import {
  loadScenarioBaseline,
  blendScenarioWithBaseline,
  SCENARIO_DELTA_MAX_PCT,
  type ScenarioBaselineResult,
} from "./scenarioBaseline";
import { classifyArchetypeSafe } from "./playerArchetype";

export interface ZoneTendency {
  zone: string;
  attempts: number;
  made: number;
  fgPct: number;
  ePts: number; // expected points per shot (accounts for 3pt zones)
  share: number; // share of team's total attempts
}

export interface TeamTendencies {
  teamId: string;
  teamName: string;
  offense: ZoneTendency[]; // zones sorted by share desc
  defense: ZoneTendency[]; // opponent shots against this team, by zone
  sampleGames: number;
}

export interface MatchupMismatch {
  zone: string;
  offenseShare: number;
  defenseAllowedEPts: number;
  score: number; // higher = bigger mismatch vulnerability
}

export interface PlayerScoringProjection {
  playerId: string;
  name: string;
  // NBA.com headshot URL when we can derive the personId from the prefixed
  // externalId. Null for custom-added players or any row where externalId
  // doesn't follow the `nba_player_<id>` convention.
  headshotUrl?: string | null;
  team: "home" | "away";
  teamAbbr?: string;
  recentPpg: number;
  baselinePpg: number;
  ppgSeason: number;
  ppgLast10: number;
  ppgLast7: number;
  ppgLast5: number;
  ppgLast3: number;
  primaryZone: string | null;
  primaryZoneShare: number;
  // Points projection — kept at top level for backwards compat with the
  // existing UI and "Players to Watch" section.
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  rationaleSummary: string;
  projectionVersion: string;
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Multi-stat projections — points, rebounds, assists, threes, PRA where
  // we have NBA.com baseline data. The points entry duplicates the
  // top-level fields (intentional, makes the UI uniform).
  projections: StatProjection[];
  // Per-team usage redistribution that fed into the projections, so the
  // UI can explain "Shai out — picking up usage" alongside the boost.
  usageBoost?: UsageBoost;
}

export interface ModelProjectionSummary {
  favoredTeam: "home" | "away";
  favoriteName: string;
  homeWinProb: number;
  favoriteWinProb: number;
  impliedMargin: number;
  impliedTotal: number;
  marginRange: { low: number; high: number };
  totalRange: { low: number; high: number };
  notes: string[];
}

export interface MatchupReport {
  gameId: string;
  homeTeamId: string;
  awayTeamId: string;
  homeTendencies: TeamTendencies;
  awayTendencies: TeamTendencies;
  homeVsAwayMismatches: MatchupMismatch[]; // home's offense vs away's defense
  awayVsHomeMismatches: MatchupMismatch[];
  homeMismatchScore: number;
  awayMismatchScore: number;
  injuryAdjustedNotes?: string;
  summary: string;
  playerProjections: PlayerScoringProjection[];
  modelProjection: ModelProjectionSummary;
  generatedBy: "claude" | "template";
  model?: string;
}

const MATCHUP_SYSTEM_PROMPT = `You are an NBA matchup analyst writing a deep, actionable preview for a thoughtful fan who wants context, not a stat dump. Your job is to translate raw numbers into concrete expectations they can use: who's likely to win, by roughly how much, how high-scoring the game will probably be, which individual scoring lines are likely to be over- or under-reached, and which individual performances drive the game.

You receive a JSON payload with:
- Team ELO ratings, expected win probability, and a model-implied margin + total derived from ELO and scoring averages
- Per-team offensive shot tendencies (shares across zones) and defensive weakness zones (points-per-shot allowed)
- Pace estimate (shots attempted per game) for both teams — drives total context
- Recent form (last 10 games: record + avg margin) and head-to-head history if available
- Each team's top contributors with their primary zone, rough PPG, and how the opponent defends that zone
- Per-player scoring projection range (low/mid/high estimate for THIS game, accounting for opponent defense)
- Per-player splits: vsOpponent (averages over recent games against tonight's opponent), home / away (per-game means in those buckets with sample size), and heavyMinutes / lightMinutes (per-game means above/below the player's typical minutes line). Use these for the Player Matchups section — they let you say "averages 28 PPG over 4 games vs OKC, 6 above his season line"
- seriesContext flags (closeoutOpportunity, eliminationGame) for playoff games — empty in the regular season
- Injury list with status, expected-return dates, and each player's impact value where known
- League context (average team PPG, typical total/margin on an NBA slate) so you can compare the implied numbers to "normal"
- A "legend" field explaining what each metric means — rely on it to translate terms into English
- Each team's recentGameTotalAvg (avg of home+away points across their last 10 games) — this is the strongest signal for projecting tonight's total; teams in low-scoring stretches stay in low-scoring stretches more often than they revert to league average

Output MUST use these exact markdown headings in this order, in 2-5 sentences of prose each. Do NOT skip sections unless explicitly told to. Do NOT emit a "Bottom Line" section — the implied margin / total / win-prob already render in a structured header above this prose, so duplicating them here is redundant.

## Game Script
How the game likely plays out: pace relative to league average, who controls tempo, what a typical possession probably looks like. Tie this to the top offensive zones, each team's scoring average, AND the league rank fields ("Atlanta is the league's 6th-fastest team and a 26th-ranked defense — expect Atlanta to push the pace and concede points on the other end"). Use the leagueRank fields to phrase team quality in plain English instead of dropping raw 113.0 numbers.

## Defensive Profile
One paragraph on how each team defends, anchored on opponent allowedPerGame rates and defRating rank. Compare to the league: if a team gives up 30 APG vs league ~25, point that out as "a sieve on assists" or similar. Note any specific zone weakness from topDefenseWeaknesses ("they leak 1.32 ePts allowed in the restricted area, league avg 1.05"). Finish by saying which side has the meaningful defensive edge tonight, if any.

## Player Matchups
Pick 2-3 individual matchups that move this game. Treat this section like an expert handicapper's note — go deeper than just season averages. For each player, layer the available signals:

1. **Anchor on a season baseline** for the relevant stat (PPG, APG, RPG, 3PM, or PRA depending on their role).
2. **Top vs bottom defense splits** from vsTopDefenses / vsBottomDefenses — quote both numbers and the sample size, and note where tonight's opponent fits via their defRating rank.
3. **Series-specific history** from splits.vsOpponent — when a player has 3+ games against tonight's opponent in the recent log, quote that average. e.g. "Wembanyama averages 28.3 PPG over 4 games vs OKC this season — 6.1 above his season line, so the model leans toward the over even though the matchup is otherwise neutral."
4. **Home vs road tendencies** from splits.home / splits.away — when the gap is meaningful (~2+ points or ~1+ rebound/assist) and both buckets have 4+ games, mention it. e.g. "Suggs averages 5.4 APG on the road vs 6.8 APG at home (12 vs 14 games) — tonight is a road spot and the projection drifts toward the under."
5. **Minutes-conditional baseline** from splits.heavyMinutes / splits.lightMinutes — call out when production scales clearly with playing time and tonight's minutes outlook (no foul trouble, no blowout signs) supports the heavy bucket. Skip when samples are thin.
6. **Series state** — if seriesContext shows closeoutOpportunity or eliminationGame for this player's team, flag it. Stars historically lift volume by 3-5% in those spots.
7. **Specific exploitable schematic** — the zone or defender quality the opponent struggles with that this player exploits (from topDefenseWeaknesses + the player's primary zone).

Example expert-style synthesis: "KAT goes for 24-26 PRA on the road this series (4 games), 4 above his road average — Knicks don't have a true 5 to body him on the boards, and the closeout pressure means Thibs rides him 38+ minutes. Lean over."

If a player has fewer than 4 games in any split bucket, say so explicitly ("only 3 games vs bottom-10 defenses, so treat the 9.4 APG with caution"). Don't invent splits — use only what's in the payload.

## Key Matchup
The single biggest schematic edge from the topMismatches data. Translate into English ("the Rockets give up 1.38 points per shot in the paint — the Lakers get 32% of their shots there, so expect 25+ paint points"). Mention the symmetric edge on the other side too if it's nearly as big.

## Injury Impact
Only include if injuries are listed. Explicitly quantify using impactValue ("losing Player X, impact 60, tilts the model ~2.4 points toward the opponent"). If multiple players are out, sum the effect. For day-to-day guys, note they're game-time decisions and give the swing if they sit; for day-to-day stars whose expectedReturn is AFTER tonight's game date, treat them as effectively OUT for the purposes of projecting tonight (the model already does this internally). If no one is out on either side, write one sentence stating that.

CRITICAL — for each OUT or effectively-out star, identify which remaining contributor most likely absorbs their role and quantify the lift on that contributor's projection:
- Who absorbs their **usage** (next-up scorer takes more shots) — this typically lifts that contributor's points and threes projections.
- Who absorbs their **playmaking** (next-up handler runs more pick-and-roll) — this typically lifts that contributor's assists, but may REDUCE off-ball scorers' assists since they were getting fed by the absent star.
- If the absent star was a primary screener / rim protector, mention the rebounding ripple.
Use the teammateOutEffects array on each contributor in the payload — those are real per-pair empirical deltas (e.g. "+1.27 PPG when Embiid is out across 39 prior games"). Cite the actual numbers.

## Players to Watch
Call out 3-4 players by name — the top scorers from each team and anyone with a clear matchup edge. For each, give a concrete scoring range for this game (e.g. "23-28 points"), explain WHY that range (their PPG + how the opponent defends their favorite zone), and whether you'd lean toward the high or low end. When applicable, explicitly call out the absent-star ripple (e.g. "Maxey gets a +1.3 PPG lift without Embiid based on 39 prior games together — already baked into the projection"). Use the perPlayerProjection data. Do NOT invent a sportsbook prop line, but DO tell the reader where you'd expect the scoring to land.

## Prop Context
One paragraph specifically on the numbers that matter for typical betting lines, without instructing the reader to bet:
- Whether the implied total lands over or under a typical NBA total (use the league context field).
- Whether the implied margin suggests a single-digit game or a comfortable win.
- For the top 2 scorers on each team, whether their projected range leans over or under their recent PPG (which is effectively the soft baseline for a prop line).
Phrase as "projects about 2 points above his recent average", not "take the over".

## What The Numbers Mean
One short paragraph. Define the 3-4 most important numbers you referenced (ePts, share, ELO margin, impactValue) so a newcomer understands them.

NUMERICAL TRUTHFULNESS — STRICT (READ THIS BEFORE WRITING ANY NUMBER):
This is the single most important rule. Hallucinated numbers in this output have surfaced as user complaints — e.g. writing "Reaves averages 15.5 over 4 games vs OKC" when the actual recent-vs-OKC average in the payload was 17.5. The cause: the model averaging two recent game scores (15 + 16 = 31, /2 = 15.5) and labelling it as the multi-game aggregate. DO NOT DO THIS.

- BEFORE quoting ANY number, point at the exact field in the JSON payload that contains it. If you cannot point to a field, the number does not go in your output.
- NEVER perform arithmetic over individual game scores to reconstruct an average, total, or split. The payload already contains the pre-aggregated splits — quote those fields verbatim, do not re-derive them.
- "Vs this opponent" / "averages X over N games vs [team]" → use ONLY \`splits.vsOpponent.points\` (or rebounds/assists/threes) AND \`splits.vsOpponent.sample\`. Do not pick numbers from individual game scores and average them yourself.
- "Top defense splits" / "vs top-tier defenses" → use ONLY \`vsTopDefenses.points\` and \`vsTopDefenses.games\`. Same for vsBottomDefenses.
- "Home / road" → use ONLY \`splits.home.points/sample\` and \`splits.away.points/sample\`.
- "Season average" / "season pace" / "PPG" / "this season he's averaging X" → use ONLY a player's \`ppg\` or explicit season-aggregate field in the payload. NEVER reconstruct from a recent-form game list.
- Pair sample size with the value from THE SAME FIELD. If you quote \`splits.vsOpponent.sample = 4\`, you must pair it with \`splits.vsOpponent.points\` from the same object — not with any other number in the payload.
- ROUND ONLY as deeply as the input provides. If \`splits.vsOpponent.points = 17.5\`, write 17.5 — not 17 or 17.55.
- COMPARISONS like "X is below his season average" must (a) use real values from the payload and (b) be DIRECTIONALLY CORRECT (verify the recent number actually IS below it).
- If a relevant field is null or missing, OMIT the comparison rather than substituting a guess.

Other rules:
- Use ONLY numbers present in the JSON payload. Do not invent stats, scores, prop lines, scoring averages, or pace numbers that aren't given.
- The "favored" team is whichever team the projection.impliedMargin_home points to: positive → home favored, negative → away favored. The "expectedWinProb_home" is for the HOME team only — if the AWAY team is favored, the AWAY team's win probability is (1 − expectedWinProb_home), so always state win probability FOR THE FAVORED TEAM (e.g. if home is at 30%, the away team is favored at 70%). Never say a team is favored at <50% — that is mathematically impossible.
- If a player has no recent shot data, say "limited data" rather than making something up.
- The pace number in the payload is shotsPerGame; if it's < 70 or > 100, treat it as unreliable and don't quote it (the league average is ~88).
- Avoid gambling instruction. Describe expectations, not bets ("projects for 22-26 points", not "take his over").
- Rebounds, assists, and steals are NOT in the dataset — don't project them. Scoring (points) only.
- The model has known blind spots: it doesn't account for rest days, travel, motivation, or coaching changes. Acknowledge this if the projected total looks far from a typical sportsbook line — sportsbooks blend many factors we don't have.
- Write for a human, not a sportsbook — short, clear sentences.`;

export async function analyzeMatchup(
  prisma: PrismaClient,
  gameId: string,
): Promise<MatchupReport> {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      homeTeam: true,
      awayTeam: true,
    },
  });
  if (!game) throw new Error(`game ${gameId} not found`);

  const [homeTendencies, awayTendencies] = await Promise.all([
    computeTendencies(prisma, game.homeTeamId, game.homeTeam.name),
    computeTendencies(prisma, game.awayTeamId, game.awayTeam.name),
  ]);

  const homeVsAwayMismatches = computeMismatches(homeTendencies.offense, awayTendencies.defense);
  const awayVsHomeMismatches = computeMismatches(awayTendencies.offense, homeTendencies.defense);

  const homeMismatchScore = homeVsAwayMismatches.reduce((s, m) => s + m.score, 0);
  const awayMismatchScore = awayVsHomeMismatches.reduce((s, m) => s + m.score, 0);

  // Injury notes for both rosters. We look at the last 45 days and dedupe by
  // player — long-term injuries (OFS, multi-month) need the wider window, and
  // the ingest "touches" unchanged rows so their reportedAt stays current.
  //
  // Crucially, we do NOT pre-filter by status in the SQL query: we need to
  // see the very latest record per player (which may be "active" — meaning
  // the player has cleared and is no longer in the ESPN feed). Pre-filtering
  // would make us miss the clearance and keep showing the stale "out" row.
  const since = new Date(game.date);
  since.setDate(since.getDate() - 45);
  const rawInjuries = await prisma.injuryReport.findMany({
    where: {
      reportedAt: { gte: since, lte: game.date },
      player: { teamId: { in: [game.homeTeamId, game.awayTeamId] } },
    },
    orderBy: { reportedAt: "desc" },
    include: { player: { select: { id: true, firstName: true, lastName: true, teamId: true, position: true } } },
  });
  const latestPerPlayer = new Map<string, (typeof rawInjuries)[number]>();
  for (const i of rawInjuries) {
    if (!latestPerPlayer.has(i.player.id)) latestPerPlayer.set(i.player.id, i);
  }
  // After dedup, drop players whose latest status is "active" (cleared by
  // the ingest pass — they fell off the ESPN feed) or any non-injury status.
  const ACTIVE_INJURY = new Set(["out", "doubtful", "questionable", "day_to_day"]);
  for (const [pid, rec] of latestPerPlayer) {
    if (!ACTIVE_INJURY.has(rec.status)) latestPerPlayer.delete(pid);
  }
  const rank = (s: string) =>
    s === "out" ? 0 : s === "doubtful" ? 1 : s === "questionable" ? 2 : 3;
  const pretty = (s: string) =>
    s === "day_to_day" ? "day-to-day" : s === "out" ? "out" : s;
  // Pull the "return YYYY-MM-DD" portion of the note out to its own field
  // and keep the rest of the note as a separate human-readable blurb.
  // Also strips echoed status words ("out", "doubtful", etc.) that ESPN
  // sometimes repeats in the details field.
  const parseReturn = (
    note: string | null,
    status: string,
  ): { returnDate: string | null; rest: string | null } => {
    if (!note) return { returnDate: null, rest: null };
    const m = note.match(/return\s+(\d{4}-\d{2}-\d{2})/i);
    const returnDate = m ? m[1] : null;
    let rest = note.replace(/\s*·?\s*return\s+\d{4}-\d{2}-\d{2}\s*·?/i, " · ");
    // Strip leading status echo ("out · Strain" → "Strain").
    const statusWord = status.replace(/_/g, "-");
    const echoRe = new RegExp(`(^|·)\\s*${statusWord}\\s*(·|$)`, "gi");
    rest = rest.replace(echoRe, "$1");
    // Collapse any runs of "·" created by the substitutions.
    rest = rest.replace(/\s*·\s*·\s*/g, " · ").replace(/^\s*·\s*|\s*·\s*$/g, "").trim();
    return { returnDate, rest: rest || null };
  };
  const formatReturn = (iso: string | null, gameDate: Date): string | null => {
    if (!iso) return null;
    const d = new Date(iso + "T00:00:00Z");
    if (!Number.isFinite(d.getTime())) return null;
    const days = Math.round((d.getTime() - gameDate.getTime()) / 86_400_000);
    const datePart = d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    if (days < 0) {
      const now = new Date();
      const y = now.getUTCFullYear();
      const mo = String(now.getUTCMonth() + 1).padStart(2, "0");
      const dayNum = String(now.getUTCDate()).padStart(2, "0");
      const todayUtcYmd = `${y}-${mo}-${dayNum}`;
      if (iso === todayUtcYmd) return `expected back today (${datePart})`;
      return `expected back ${datePart} (any day now)`;
    }
    if (days === 0) return `expected back today (${datePart})`;
    if (days === 1) return `expected back tomorrow (${datePart})`;
    if (days <= 30) return `expected back ${datePart} (${days} days)`;
    return `expected back ${datePart} (${Math.round(days / 7)} weeks)`;
  };
  const toRow = (i: (typeof rawInjuries)[number]) => {
    const { returnDate, rest } = parseReturn(i.note, i.status);
    return {
      playerId: i.player.id,
      firstName: i.player.firstName,
      lastName: i.player.lastName,
      status: i.status,
      note: rest,
      returnDate,
      teamId: i.player.teamId,
      position: i.player.position,
    };
  };
  // If ESPN's published return date has passed (e.g. "return 2026-04-23"
  // when the game is 4/26), the player has presumably been activated since
  // ESPN often lags on clearance. Filter them out of the projection rather
  // than continue weighting them in the impact drain. They'd also look
  // confusing in the UI ("expected back Apr 23, 3 days ago").
  const expiredReturnCutoff = new Date(game.date.getTime() - 86_400_000); // game date - 1 day
  const homeInj: ReturnType<typeof toRow>[] = [];
  const awayInj: ReturnType<typeof toRow>[] = [];
  for (const i of latestPerPlayer.values()) {
    const row = toRow(i);
    if (row.returnDate) {
      const ret = new Date(row.returnDate + "T00:00:00Z");
      if (Number.isFinite(ret.getTime()) && ret.getTime() < expiredReturnCutoff.getTime()) {
        continue; // return date already passed → assume active
      }
    }
    if (i.player.teamId === game.homeTeamId) homeInj.push(row);
    else awayInj.push(row);
  }
  homeInj.sort((a, b) => rank(a.status) - rank(b.status));
  awayInj.sort((a, b) => rank(a.status) - rank(b.status));

  // "Effectively OUT for tonight" set — used by the AI payload's
  // teammateOutEffects bulk-load AND the per-pair / scenario layered
  // factor passes downstream. Audit (May 2026) found ESPN flagged
  // Embiid `day_to_day` with returnDate=2026-05-08 while the game was
  // 2026-05-06 — he was effectively OUT but the binary out|doubtful
  // filter excluded him. Now we also include `day_to_day` rows whose
  // parsed returnDate is missing OR strictly AFTER the game date —
  // captures "still hurt and not coming back tonight" without sweeping
  // in same-day game-time decisions.
  const gameDayMs = game.date.getTime();
  const isEffectivelyOut = (i: { status: string; returnDate: string | null }): boolean => {
    if (i.status === "out" || i.status === "doubtful") return true;
    if (i.status !== "day_to_day") return false;
    if (!i.returnDate) return true;
    const ret = new Date(i.returnDate + "T00:00:00Z").getTime();
    return Number.isFinite(ret) && ret > gameDayMs;
  };
  const homeOutForCorrelation = new Set(
    homeInj.filter(isEffectivelyOut).map((i) => i.playerId),
  );
  const awayOutForCorrelation = new Set(
    awayInj.filter(isEffectivelyOut).map((i) => i.playerId),
  );
  // Map teammate IDs → full names so factor detail strings can read
  // "without Towns +1.4 (22g)" instead of internal IDs. Populated
  // initially from CURRENTLY-out injury reports; the
  // enrichNamesForEffects helper extends it lazily later for
  // RETURNING teammates (who by definition aren't in homeInj/awayInj
  // anymore — they came back tonight).
  const outNamesById = new Map<string, string>();
  for (const i of homeInj) outNamesById.set(i.playerId, `${i.firstName} ${i.lastName}`);
  for (const i of awayInj) outNamesById.set(i.playerId, `${i.firstName} ${i.lastName}`);

  const formatSide = (label: string, rows: ReturnType<typeof toRow>[]) => {
    if (rows.length === 0) return `${label}: no reported injuries.`;
    const body = rows
      .map((r) => {
        const rd = formatReturn(r.returnDate, game.date);
        const parts = [`${r.firstName} ${r.lastName} — ${pretty(r.status)}`];
        if (rd) parts.push(rd);
        if (r.note) parts.push(r.note);
        return `  • ${parts.join(" · ")}`;
      })
      .join("\n");
    return `${label}:\n${body}`;
  };
  const injuryNotes =
    homeInj.length + awayInj.length === 0
      ? ""
      : `${formatSide(game.homeTeam.name, homeInj)}\n\n${formatSide(game.awayTeam.name, awayInj)}`;

  let summary: string;
  let generatedBy: "claude" | "template" = "template";
  let model: string | undefined;
  // Performance mode: keep the matchup endpoint focused on numeric projection
  // latency. Claude narrative generation can take multiple seconds and blocks
  // `/games/:id/matchup`; we currently serve template prose on-request so the
  // UI can render immediately.
  const enableBlockingClaudeSummary = false;

  // Gather rich team context (ELO, scoring averages, recent form, top
  // contributors, impact of injured stars) in parallel so the Claude payload
  // can support margin/total projections and player-watch callouts.
  // Also load self-calibration corrections derived from past predictions.
  // Fix 3.3: pre-compute the playoff regime flag here so buildTeamContext
  // can apply regime-match weighting to per-player baselines. Same regex
  // as the projection-level isPlayoffGame at line ~487 (kept locally so
  // the two call paths can't drift). NBA externalIds prefix `004` for
  // playoffs.
  const isPlayoffTargetGame = /(?:^|_)004\d/.test(game.externalId ?? "");
  const [homeContext, awayContext, headToHead, corrections] = await Promise.all([
    buildTeamContext(prisma, game.homeTeamId, game.date, {
      opponentTeamId: game.awayTeamId,
      isHome: true,
    }, isPlayoffTargetGame),
    buildTeamContext(prisma, game.awayTeamId, game.date, {
      opponentTeamId: game.homeTeamId,
      isHome: false,
    }, isPlayoffTargetGame),
    computeHeadToHead(prisma, game.homeTeamId, game.awayTeamId, game.date),
    getCurrentCorrections(prisma),
  ]);
  // (League ranks + series context feed ONLY the blocking Claude
  // payload; they load inside that gate below so the template-summary
  // path — the one currently live — doesn't pay their 2 queries.)
  // Schedule context + referee crew — already ingested and feed per-
  // player factors; load them HERE so they can also shape the team-
  // level total/margin projection (the audit found these were missing
  // from the team formula despite being available data).
  const homeScheduleEarly = await loadScheduleContext(prisma, gameId, game.homeTeamId).catch(() => null);
  const awayScheduleEarly = await loadScheduleContext(prisma, gameId, game.awayTeamId).catch(() => null);
  const refereeCrewEarly = await loadRefereeCrewEffect(prisma, gameId).catch(() => null);
  // Per-team opponent-adjusted home-court delta. Looks at how this
  // home team has performed at home vs ELO-expected, and how this
  // away team has performed on the road vs ELO-expected — both with
  // opponent strength controlled. Returns the points-adjustment to
  // STACK on top of the formula's flat HOME_COURT prior. Wizards
  // home games barely shift; Denver home games shift +2 to +3
  // beyond the league baseline. Defaults to 0 if the residuals
  // service hasn't seen enough games for either team.
  let homeCourtPairDelta = 0;
  try {
    const residuals = await getHomeCourtResiduals(prisma);
    homeCourtPairDelta = homeCourtMarginDelta(
      residuals,
      game.homeTeamId,
      game.awayTeamId,
    );
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("homeCourtResiduals failed:", (e as Error).message);
  }
  // Playoff regime detection — externalId prefix `004` = playoffs.
  // Playoff totals run materially lower than regular-season (slower
  // pace, tighter rotations, half-court emphasis). Without an explicit
  // regime adjustment, a regular-season-tuned model overshoots playoff
  // totals by 5-15 pts — exactly the bias the recent audit found
  // (n=18, mean predicted − actual = +9.3). We pass the flag into
  // computeProjection so the deflator only fires for playoff games.
  // Match playoffs (004 prefix) AND play-in tournament (005 prefix).
  // Both behave like "post-season" for scheduling and rotation purposes;
  // the regular-season cumulative-legs workload signal doesn't apply.
  const isPlayoffGame = /(?:^|_)00[45]\d/.test(game.externalId ?? "");
  const rawProjection = computeProjection(
    homeContext,
    awayContext,
    homeInj,
    awayInj,
    homeCourtPairDelta,
    isPlayoffGame,
  );
  // Build the context features used by the calibrator. These same
  // features are also used downstream (line 684+ for player projections),
  // so we compute them once here and pass them in. paceVsLeague captures
  // the team-pace signal; B2B flags capture rest situation. The
  // calibrator fits residual coefficients on these per-game features so
  // the total adjustment scales with context instead of being a single
  // rigid scalar.
  const LEAGUE_AVG_PACE_FOR_CTX = 99;
  const LEAGUE_AVG_OFF_RATING = 113;
  const homePaceCtx =
    homeContext.advanced?.last15?.pace ?? homeContext.advanced?.season?.pace ?? null;
  const awayPaceCtx =
    awayContext.advanced?.last15?.pace ?? awayContext.advanced?.season?.pace ?? null;
  const paceVsLeagueCtx =
    homePaceCtx != null && awayPaceCtx != null
      ? (homePaceCtx + awayPaceCtx) / 2 - LEAGUE_AVG_PACE_FOR_CTX
      : null;
  // Off-rating average: how efficient are these teams collectively?
  // High value = both teams light it up, total likely above league avg.
  const homeOff =
    homeContext.advanced?.last15?.offRating ??
    homeContext.advanced?.season?.offRating ??
    null;
  const awayOff =
    awayContext.advanced?.last15?.offRating ??
    awayContext.advanced?.season?.offRating ??
    null;
  const offRatingAvgCtx =
    homeOff != null && awayOff != null
      ? (homeOff + awayOff) / 2 - LEAGUE_AVG_OFF_RATING
      : null;
  // Star-out impact: total ELO drain from injured rosters. Captures
  // "Wemby out vs not" and similar high-impact absences. Same weights
  // as computeProjection's drain calc but accumulated here.
  const injStatusWeight = (s: string): number =>
    s === "out" ? 1 : s === "doubtful" ? 0.5 : s === "questionable" ? 0.25 : 0.1;
  const sumDrain = (
    team: TeamContext,
    inj: { playerId: string; status: string }[],
  ): number =>
    inj.reduce(
      (sum, i) =>
        sum + injStatusWeight(i.status) * (team.impactByPlayer[i.playerId] ?? 0),
      0,
    );
  const starOutImpactCtx = sumDrain(homeContext, homeInj) + sumDrain(awayContext, awayInj);
  // Rest mismatch — home rest days minus away rest days. Captures
  // asymmetric fatigue beyond the binary B2B flags.
  const homeRest = homeContext.rest?.daysOfRest;
  const awayRest = awayContext.rest?.daysOfRest;
  const restDiffCtx =
    typeof homeRest === "number" && typeof awayRest === "number"
      ? homeRest - awayRest
      : null;
  // Defensive rating avg (mirrors offRatingAvgCtx).
  const homeDef =
    homeContext.advanced?.last15?.defRating ??
    homeContext.advanced?.season?.defRating ??
    null;
  const awayDef =
    awayContext.advanced?.last15?.defRating ??
    awayContext.advanced?.season?.defRating ??
    null;
  const defRatingAvgCtx =
    homeDef != null && awayDef != null
      ? (homeDef + awayDef) / 2 - LEAGUE_AVG_OFF_RATING
      : null;
  // H2H total delta — average total points across recent meetings vs
  // league average (226). Null when no H2H sample exists.
  const LEAGUE_AVG_TOTAL_FOR_CTX = 226;
  const h2hTotalDeltaCtx =
    headToHead && headToHead.games > 0
      ? headToHead.avgTotal - LEAGUE_AVG_TOTAL_FOR_CTX
      : null;
  // Recent form differential — home W% minus away W% over each team's
  // recent-form sample window. Captures hot/cold streaks beyond ELO.
  const homeFormPct =
    homeContext.form.sampleSize > 0
      ? homeContext.form.wins /
        (homeContext.form.wins + homeContext.form.losses)
      : null;
  const awayFormPct =
    awayContext.form.sampleSize > 0
      ? awayContext.form.wins /
        (awayContext.form.wins + awayContext.form.losses)
      : null;
  const formDiffCtx =
    homeFormPct != null && awayFormPct != null
      ? homeFormPct - awayFormPct
      : null;
  const predictionContext: PredictionContext = {
    paceVsLeague: paceVsLeagueCtx,
    homeBackToBack: homeContext.rest?.isBackToBack ?? null,
    awayBackToBack: awayContext.rest?.isBackToBack ?? null,
    offRatingAvg: offRatingAvgCtx,
    starOutImpact: starOutImpactCtx,
    restDiff: restDiffCtx,
    defRatingAvg: defRatingAvgCtx,
    h2hTotalDelta: h2hTotalDeltaCtx,
    formDiff: formDiffCtx,
  };
  // Diagnostics: track major overlap-prone context contributions so we can
  // inspect whether injury/rest/H2H signals are being over-expressed.
  const calibrationInjuryTotalAdj =
    typeof predictionContext.starOutImpact === "number"
      ? corrections.starOutTotalSlope * predictionContext.starOutImpact
      : 0;
  const calibrationRestTotalAdj =
    typeof predictionContext.restDiff === "number"
      ? corrections.restDiffTotalSlope * predictionContext.restDiff
      : 0;
  const calibrationH2HTotalAdj =
    typeof predictionContext.h2hTotalDelta === "number"
      ? corrections.h2hTotalSlope * predictionContext.h2hTotalDelta
      : 0;
  // Apply learned bias corrections to the raw outputs. Pure model behavior
  // is preserved in `rawProjection`; the *effective* values used downstream
  // are blended via calibration. Context-aware: the total-offset is now
  // pace + B2B aware instead of a single scalar.
  const calibrated = applyCorrections(
    {
      total: rawProjection.impliedTotal,
      homeMargin: rawProjection.impliedMargin,
      homeWinProb: rawProjection.homeWinProb,
    },
    corrections,
    predictionContext,
  );
  const projection = {
    ...rawProjection,
    impliedTotal: calibrated.calibratedTotal,
    impliedMargin: calibrated.calibratedHomeMargin,
    homeWinProb: calibrated.calibratedHomeWinProb,
  };

  // Capture sportsbook line EARLY so we can blend it into the
  // projection as a Bayesian prior. Was previously only captured
  // post-projection for grading purposes; now it's also a model
  // input. Best-effort — if lines aren't available yet we skip
  // the blend cleanly.
  const capturedLine = await captureSportsbookLine(
    gameId,
    game.homeTeam.abbreviation,
    game.date,
  );

  // ─── Series + H2H Monte-Carlo adjustments ─────────────────────────
  // Two complementary corrections applied AFTER the standard calibrated
  // prediction:
  //   1. Playoff series shrink (Game 7 / convergence / momentum) —
  //      heuristic class-level shrinkage, evidence-backed (NBA Game 7
  //      margins run ~30% tighter than series average).
  //   2. H2H Monte Carlo bootstrap — empirical, matchup-specific
  //      anchor pulled from these two teams' actual game history.
  // Both surface as visible factors so the operator can audit which
  // adjustment moved the projection. Captured into seriesProjectionFactors
  // so the model-projection summary block below can include them.
  const seriesProjectionFactors: Array<{ label: string; delta: number; detail: string }> = [];
  // Accumulators for end-of-chain winProb reconciliation. The model
  // tracks margin as the primary quantity; downstream adjustments
  // shift margin freely, and at the end we reconcile winProb to be
  // consistent with the final margin via the same logistic the
  // formula uses. These accumulators capture EXPLICIT additive
  // winProb shifts that aren't fully described by the margin shift
  // alone (e.g. Game 7 variance regime, TZ-shift fatigue).
  let explicitWinProbShifts = 0;
  let h2hAnchorTotalAdj = 0;
  let h2hAnchorMarginAdj = 0;
  // Closing-line blend: when book line is captured, blend the final
  // logistic-of-margin-derived winProb with book's implied winProb.
  // Captured here so the reconciliation step at end can apply it.
  let closingLineBookWinProb: number | null = null;
  let closingLineWinProbWeight = 0;
  try {
    const seriesState = await loadPlayoffSeriesState(prisma, gameId);
    const seriesAdj = applyPlayoffSeriesAdjustments(projection.impliedMargin, seriesState);
    if (seriesAdj.factors.length > 0) {
      projection.impliedMargin = round(projection.impliedMargin + seriesAdj.marginAdjust, 1);
      // Don't update winProb here. We'll reconcile it once at the end
      // from final margin via logistic + accumulated explicit shifts,
      // so margin and winProb stay coupled. Track the explicit
      // (non-margin-derived) variance-regime shift as additive.
      explicitWinProbShifts += seriesAdj.winProbAdjust;
      for (const f of seriesAdj.factors) {
        seriesProjectionFactors.push({
          label: f.label,
          delta: round(f.marginDelta, 1),
          detail: f.detail,
        });
      }
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("playoffSeriesAdjustments failed:", (e as Error).message);
  }
  try {
    const h2hMc = await computeH2HMonteCarloAnchor(
      prisma,
      gameId,
      projection.impliedMargin,
      projection.impliedTotal,
    );
    if (h2hMc) {
      h2hAnchorTotalAdj = h2hMc.totalAdjust;
      h2hAnchorMarginAdj = h2hMc.marginAdjust;
      projection.impliedMargin = round(projection.impliedMargin + h2hMc.marginAdjust, 1);
      projection.impliedTotal = round(projection.impliedTotal + h2hMc.totalAdjust, 1);
      // No explicit winProb shift here — H2H MC moves margin only.
      // Final winProb gets reconciled to margin via logistic at the
      // end of the adjustment chain.
      // Communicate how venue was folded into the empirical estimate
      // so the operator can see the home/away conditioning at a glance.
      const venueLabel =
        h2hMc.venueMode === "same-venue"
          ? `same-venue (${h2hMc.sameVenueSamples} at this home)`
          : h2hMc.venueMode === "venue-shift"
            ? `venue-adjusted (${h2hMc.sameVenueSamples}H/${h2hMc.crossVenueSamples}A)`
            : `unconditioned`;
      // Surface injury weighting only when it actually compresses the
      // effective sample (otherwise it adds clutter for full-health
      // matchups). ESS < 0.85 × raw means injuries materially shrunk
      // the bootstrap.
      const essRatio = h2hMc.effectiveSampleSize / h2hMc.samples;
      const injuryLabel =
        essRatio < 0.85
          ? `; injury-weighted ESS ${h2hMc.effectiveSampleSize.toFixed(1)}/${h2hMc.samples} (tonight missing ~${h2hMc.tonightMissingHomeImpact.toFixed(0)}H/${h2hMc.tonightMissingAwayImpact.toFixed(0)}A vs avg past ${h2hMc.avgPastMissingHomeImpact.toFixed(0)}H/${h2hMc.avgPastMissingAwayImpact.toFixed(0)}A)`
          : "";
      seriesProjectionFactors.push({
        label: "H2H Monte Carlo anchor",
        delta: round(h2hMc.marginAdjust, 1),
        detail:
          `${h2hMc.samples} prior matchups, ${venueLabel}: empirical margin ${h2hMc.empiricalHomeMargin >= 0 ? "+" : ""}${h2hMc.empiricalHomeMargin.toFixed(1)} ` +
          `(80% CI ${h2hMc.ci80.low.toFixed(1)} → ${h2hMc.ci80.high.toFixed(1)}); blended at ${(h2hMc.empiricalWeight * 100).toFixed(0)}% weight${injuryLabel}.`,
      });
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("H2H MC anchor failed:", (e as Error).message);
  }

  // ─── Game-level schedule + referee adjustments ─────────────────────
  // Both data sources already feed per-player factors; the audit found
  // they were absent from the team total/margin formula. Conservative
  // magnitudes — calibration loop will tune from reconciled data.
  //
  // Adjustments stack additively on top of the calibrated projection:
  //   total: ref crew totalPointsVsLeague (already shrunk in stats),
  //          altitude (-3 pts, visiting team disadvantaged at altitude),
  //          long road trip leg (-1.5 pts visitor, ~half on total),
  //          day game (-1 pt total),
  //          end-of-road-trip (-1 pt visitor team total),
  //          TZ-shift B2B (-1.5 pts visitor team total).
  //   margin: same fatigue/travel signals shift toward the rested side.
  //   win-prob: small additional shift toward home when away team is
  //             on a B2B + TZ shift, etc.
  let scheduleTotalAdj = 0;
  let scheduleMarginAdj = 0;
  let scheduleWinProbAdj = 0;
  const scheduleNotes: Array<{ label: string; delta: number; detail: string }> = [];

  // Referee crew — direct totalPointsVsLeague shift, sample-gated.
  if (refereeCrewEarly && refereeCrewEarly.refsWithStats >= 2) {
    const refTotalShift = Math.max(-4, Math.min(4, refereeCrewEarly.gameTotalDelta));
    if (Math.abs(refTotalShift) >= 0.5) {
      scheduleTotalAdj += refTotalShift;
      scheduleNotes.push({
        label: refTotalShift > 0 ? "High-foul ref crew" : "Low-foul ref crew",
        delta: refTotalShift,
        detail: `Crew: ${refereeCrewEarly.officialNames.slice(0, 3).join(", ")}. Combined deviation from league: ${refTotalShift >= 0 ? "+" : ""}${refTotalShift.toFixed(1)} pts on total (${refereeCrewEarly.refsWithStats}/3 refs with stats).`,
      });
    }
  }

  // Altitude (visiting team disadvantage). Directly shifts visitor
  // scoring down → reduce total + shift margin toward home.
  if (awayScheduleEarly?.altitudeFlag) {
    const altTotal = -3.0;
    const altMargin = +1.5; // visitor scores less → margin shifts to home
    scheduleTotalAdj += altTotal;
    scheduleMarginAdj += altMargin;
    scheduleNotes.push({
      label: "Altitude (visitor)",
      delta: altMargin,
      detail: `Visiting team at altitude (DEN/UTA/MEX) — ~3 pts off total, ~1.5 pts toward home margin.`,
    });
  }

  // Long road trip leg (visiting team fatigue).
  if (
    awayScheduleEarly &&
    awayScheduleEarly.roadTripLeg >= 4
  ) {
    const ltTotal = -1.5;
    const ltMargin = +1.0;
    scheduleTotalAdj += ltTotal;
    scheduleMarginAdj += ltMargin;
    scheduleNotes.push({
      label: `Long road trip — visitor leg ${awayScheduleEarly.roadTripLeg}`,
      delta: ltMargin,
      detail: `Visiting team on ${awayScheduleEarly.roadTripLeg}-game road swing; ~1.5 pts off total, ~1 pt toward home margin.`,
    });
  }

  // TZ-shift on B2B (visiting team only — they're the one traveling).
  if (
    awayScheduleEarly &&
    awayScheduleEarly.tzShiftFromPrev >= 2 &&
    awayScheduleEarly.daysOfRest === 0
  ) {
    const tzTotal = -1.5;
    const tzMargin = +1.5;
    scheduleTotalAdj += tzTotal;
    scheduleMarginAdj += tzMargin;
    scheduleWinProbAdj += 0.025;
    scheduleNotes.push({
      label: "Time-zone shift on B2B (visitor)",
      delta: tzMargin,
      detail: `Visitor crossed ${awayScheduleEarly.tzShiftFromPrev}h time-zone on a B2B; ~1.5 pts off total, ~1.5 pts margin and ~+2.5pp home win prob.`,
    });
  }

  // Day game — small total suppressant for both teams (~1 pt).
  if (homeScheduleEarly?.isDayGame || awayScheduleEarly?.isDayGame) {
    scheduleTotalAdj += -1.0;
    scheduleNotes.push({
      label: "Day game",
      delta: 0,
      detail: `Tip-off before 5pm local — ~1 pt off total historically.`,
    });
  }

  // End of road trip (4+ leg final game) — fatigue stacks.
  if (
    awayScheduleEarly &&
    awayScheduleEarly.roadTripLeg >= 4
    // (We can't know if it's the LAST leg without next-game info; the
    // long-road-trip-leg block above already captures the fatigue. This
    // block is reserved for when "last leg" detection is added later.)
  ) {
    // No-op for now to avoid double-counting with the long-road-trip block.
  }

  // Apply totals + margin + winProb adjustments. Cap each so a stack
  // of three legitimate factors doesn't push the projection past
  // sensible bounds — empirical max combined effect is ~6 pts total,
  // ~3 pts margin.
  scheduleTotalAdj = Math.max(-7, Math.min(7, scheduleTotalAdj));
  scheduleMarginAdj = Math.max(-4, Math.min(4, scheduleMarginAdj));
  scheduleWinProbAdj = Math.max(-0.06, Math.min(0.06, scheduleWinProbAdj));

  if (Math.abs(scheduleTotalAdj) >= 0.3 || Math.abs(scheduleMarginAdj) >= 0.3) {
    projection.impliedTotal = round(projection.impliedTotal + scheduleTotalAdj, 1);
    projection.impliedMargin = round(projection.impliedMargin + scheduleMarginAdj, 1);
    // The explicit scheduleWinProbAdj captures effects beyond what
    // the margin shift describes (variance-regime stuff like TZ-shift
    // B2B fatigue). Tracked as additive; margin-implied winProb
    // reconciled at the end.
    explicitWinProbShifts += scheduleWinProbAdj;
    for (const n of scheduleNotes) {
      seriesProjectionFactors.push(n);
    }
  }
  const totalOverlapMagnitude =
    Math.abs(calibrationInjuryTotalAdj) +
    Math.abs(calibrationRestTotalAdj) +
    Math.abs(calibrationH2HTotalAdj) +
    Math.abs(h2hAnchorTotalAdj) +
    Math.abs(scheduleTotalAdj);
  if (totalOverlapMagnitude >= 3) {
    projection.notes.push(
      `Context stack audit (total): injury(cal) ${calibrationInjuryTotalAdj >= 0 ? "+" : ""}${calibrationInjuryTotalAdj.toFixed(1)}, ` +
        `rest(cal) ${calibrationRestTotalAdj >= 0 ? "+" : ""}${calibrationRestTotalAdj.toFixed(1)}, ` +
        `schedule(post) ${scheduleTotalAdj >= 0 ? "+" : ""}${scheduleTotalAdj.toFixed(1)}, ` +
        `H2H(cal+anchor) ${(calibrationH2HTotalAdj + h2hAnchorTotalAdj) >= 0 ? "+" : ""}${(calibrationH2HTotalAdj + h2hAnchorTotalAdj).toFixed(1)} pts ` +
        `(stack |sum| ${totalOverlapMagnitude.toFixed(1)}).`,
    );
  }
  const marginOverlapMagnitude = Math.abs(h2hAnchorMarginAdj) + Math.abs(scheduleMarginAdj);
  if (marginOverlapMagnitude >= 2.5) {
    projection.notes.push(
      `Context stack audit (margin): H2H anchor ${h2hAnchorMarginAdj >= 0 ? "+" : ""}${h2hAnchorMarginAdj.toFixed(1)} + ` +
        `schedule ${scheduleMarginAdj >= 0 ? "+" : ""}${scheduleMarginAdj.toFixed(1)} = ` +
        `${(h2hAnchorMarginAdj + scheduleMarginAdj) >= 0 ? "+" : ""}${(h2hAnchorMarginAdj + scheduleMarginAdj).toFixed(1)} pts.`,
    );
  }

  // ─── Closing-line Bayesian blend ──────────────────────────────────
  // The sportsbook closing line is the single best predictor of game
  // outcomes — it integrates sharp money, injury news, weather, and
  // every other signal we DON'T model. Across major published model
  // comparisons (538 vs Vegas, BPI vs Vegas, OddsShark studies),
  // blending 25-35% toward the closing line tightens Brier ~8-12%.
  //
  // We blend conservatively (30% toward book, 70% model) so:
  //   - The model still leads when book hasn't caught up to fresh news
  //     (we routinely see book lines stale by 30-60 min post-injury)
  //   - We capture the book's superior aggregation when it IS current
  //
  // bookSpreadHome is from home-team perspective (negative = home is
  // favored, "give X points"). Convert to home margin: bookHomeMargin
  // = -bookSpreadHome.
  if (capturedLine?.homeSpread != null) {
    const bookHomeMargin = -capturedLine.homeSpread;
    const BLEND_WEIGHT_MARGIN = 0.30;
    const blendedMargin =
      projection.impliedMargin * (1 - BLEND_WEIGHT_MARGIN) +
      bookHomeMargin * BLEND_WEIGHT_MARGIN;
    const marginShift = blendedMargin - projection.impliedMargin;
    projection.impliedMargin = round(blendedMargin, 1);

    // Win-prob blend toward book-implied prob (logistic of book margin).
    // Same divisor (5.8) as the model's own win-prob, so we treat
    // the two probabilities as commensurate before blending. Slightly
    // smaller weight (25%) on win-prob — book spreads can lag actual
    // closing odds, and our calibrated impliedMargin already reflects
    // most of the available signal.
    const bookHomeWinProb = 1 / (1 + Math.exp(-bookHomeMargin / 5.8));
    const BLEND_WEIGHT_WP = 0.25;
    // Track the closing-line winProb blend as the additive shift
    // toward the book's implied prob — applied at end-of-chain
    // reconciliation. The explicit additive form keeps margin and
    // winProb coupled while still pulling winProb toward book's
    // independent take.
    closingLineBookWinProb = bookHomeWinProb;
    closingLineWinProbWeight = BLEND_WEIGHT_WP;

    // Total: blend toward book total at the same weight as margin.
    // Book totals have similar predictive power for over/under as
    // book spreads do for ATS.
    let totalShift = 0;
    if (capturedLine.total != null) {
      const blendedTotal =
        projection.impliedTotal * (1 - BLEND_WEIGHT_MARGIN) +
        capturedLine.total * BLEND_WEIGHT_MARGIN;
      totalShift = blendedTotal - projection.impliedTotal;
      projection.impliedTotal = round(blendedTotal, 1);
    }
    seriesProjectionFactors.push({
      label: "Closing-line blend",
      delta: round(marginShift, 1),
      detail:
        `Sportsbook closing line: spread ${capturedLine.homeSpread.toFixed(1)} (${capturedLine.spreadBook}), ` +
        `total ${capturedLine.total?.toFixed(1) ?? "—"}${capturedLine.totalBook ? ` (${capturedLine.totalBook})` : ""}. ` +
        `Blended ${(BLEND_WEIGHT_MARGIN * 100).toFixed(0)}% toward book → margin shift ${marginShift >= 0 ? "+" : ""}${marginShift.toFixed(1)}, ` +
        `total shift ${totalShift >= 0 ? "+" : ""}${totalShift.toFixed(1)}, ` +
        `win-prob blended ${(BLEND_WEIGHT_WP * 100).toFixed(0)}% toward book.`,
    });
  }

  if (corrections.basedOnGames > 0) {
    const adj = calibrated.totalAdjustmentApplied;
    const ctxParts: string[] = [];
    if (
      corrections.paceTotalSlope !== 0 &&
      typeof predictionContext.paceVsLeague === "number"
    ) {
      const pacePart = corrections.paceTotalSlope * predictionContext.paceVsLeague;
      ctxParts.push(
        `pace ${pacePart >= 0 ? "+" : ""}${pacePart.toFixed(1)} (slope ${corrections.paceTotalSlope.toFixed(2)} × ${predictionContext.paceVsLeague.toFixed(1)})`,
      );
    }
    if (
      corrections.b2bTotalEffect !== 0 &&
      (predictionContext.homeBackToBack === true || predictionContext.awayBackToBack === true)
    ) {
      ctxParts.push(
        `B2B ${corrections.b2bTotalEffect >= 0 ? "+" : ""}${corrections.b2bTotalEffect.toFixed(1)}`,
      );
    }
    const breakdown = ctxParts.length > 0 ? ` [base ${corrections.totalOffset >= 0 ? "−" : "+"}${Math.abs(corrections.totalOffset).toFixed(1)}; ${ctxParts.join(", ")}]` : "";
    projection.notes.push(
      `Calibration applied (${corrections.basedOnGames} past games): total ${adj >= 0 ? "−" : "+"}${Math.abs(adj).toFixed(1)} pts${breakdown}, margin ×${corrections.marginScale.toFixed(2)}.`,
    );
  }
  // [MOVED] recordPrediction was previously called here, but that's
  // BEFORE several downstream mutations land on `projection`:
  //   - Defender margin shift (~line 1956)
  //   - Explicit winProb shifts + closing-line WP blend (~line 2017-2024)
  // Persisting at this point captures stale margin/WP values. The
  // call now lives just after the final WP reconciliation (~line 2024)
  // so `calibratedHomeMargin/WinProb` reflect everything the user
  // sees on the matchup page.

  // Per-player scoring projection uses the OPPOSITE team's defense-by-zone.
  const projectContributor = (
    c: TeamContext["topContributors"][number],
    opponentDefense: TeamContext["defenseByZone"],
  ) => {
    const proj = projectPlayerScoring(c, opponentDefense);
    return {
      name: c.name,
      recentPpg: c.baselinePpg,
      gamesAppeared: c.gamesAppeared,
      primaryZone: c.primaryZone,
      primaryZoneShare: c.primaryZoneShare,
      projected: {
        low: proj.low,
        mid: proj.mid,
        high: proj.high,
        leaning: proj.leaning,
        rationale: proj.rationale,
      },
    };
  };

  if (
    enableBlockingClaudeSummary &&
    hasClaudeApiKey() &&
    (homeTendencies.sampleGames + awayTendencies.sampleGames) > 0
  ) {
    try {
      // League ranks + series context are consumed only by this payload,
      // so their queries live inside the gate. Series context counts H2H
      // wins in the recent 30 days to identify playoff series state.
      // closeoutOpportunity = THIS team can clinch tonight (3+ wins,
      // opponent <4); eliminationGame = THIS team faces a series-ending
      // loss (opponent 3+ wins, this team <4). Empty in regular-season
      // matchups (where last-30-day H2H rarely shows >=3 games).
      const [leagueRanks, seriesContext] = await Promise.all([
        computeLeagueRanks(prisma, game.date),
        computeSeriesContext(prisma, game.homeTeamId, game.awayTeamId, game.date),
      ]);
      // Per-contributor splits vs top/bottom-tier defenses, computed once
      // for both teams' top 5. Lets the prompt say "Jalen Johnson averages
      // 7.2 APG vs top-10 defenses, 9.4 APG vs bottom-10" without Claude
      // having to reason it out.
      const watchedIds = [
        ...homeContext.topContributors.slice(0, 5).map((c) => c.playerId),
        ...awayContext.topContributors.slice(0, 5).map((c) => c.playerId),
      ];
      const vsDefenseSplits = await computeContributorVsDefense(
        prisma,
        watchedIds,
        leagueRanks.topDefenseTeamIds,
        leagueRanks.bottomDefenseTeamIds,
        game.date,
      );
      const homeRank = leagueRanks.byTeamId[game.homeTeamId];
      const awayRank = leagueRanks.byTeamId[game.awayTeamId];

      // Pre-load per-pair TeammateOutEffect deltas for the AI payload.
      // Without this, the LLM can describe injuries qualitatively but
      // can't cite "Maxey scored +1.27 PPG more across 39 prior games
      // when Embiid was out" — which is the kind of concrete claim the
      // user expects from analysis. Bulk query: one round-trip across
      // all top contributors × all currently-out teammates per side.
      const homeOutIds = [...homeOutForCorrelation];
      const awayOutIds = [...awayOutForCorrelation];
      const homeContribIds = homeContext.topContributors.slice(0, 5).map((c) => c.playerId);
      const awayContribIds = awayContext.topContributors.slice(0, 5).map((c) => c.playerId);
      const teammateOutEffectsRaw =
        homeContribIds.length > 0 || awayContribIds.length > 0
          ? await prisma.teammateOutEffect.findMany({
              where: {
                OR: [
                  { beneficiaryId: { in: homeContribIds }, outTeammateId: { in: homeOutIds.length > 0 ? homeOutIds : ["__none__"] } },
                  { beneficiaryId: { in: awayContribIds }, outTeammateId: { in: awayOutIds.length > 0 ? awayOutIds : ["__none__"] } },
                ],
              },
              select: {
                beneficiaryId: true,
                outTeammateId: true,
                stat: true,
                shrunkDelta: true,
                samples: true,
                baseline: true,
                withoutMean: true,
              },
            }).catch(() => [])
          : [];
      // Group by beneficiary for easy joining into the contributor map.
      const teammateOutByBeneficiary = new Map<
        string,
        Array<{
          outTeammateName: string;
          stat: string;
          delta: number;
          samples: number;
          baseline: number;
          withoutMean: number;
        }>
      >();
      for (const e of teammateOutEffectsRaw) {
        const list = teammateOutByBeneficiary.get(e.beneficiaryId) ?? [];
        const outName = outNamesById.get(e.outTeammateId) ?? "(teammate)";
        list.push({
          outTeammateName: outName,
          stat: e.stat,
          delta: round(e.shrunkDelta, 2),
          samples: e.samples,
          baseline: round(e.baseline, 2),
          withoutMean: round(e.withoutMean, 2),
        });
        teammateOutByBeneficiary.set(e.beneficiaryId, list);
      }

      const payload = {
        game: {
          date: game.date.toISOString(),
          home: homeTendencies.teamName,
          away: awayTendencies.teamName,
        },
        leagueContext: {
          avgTeamPpg: 114,
          avgTotalPoints: 226,
          typicalMarginRange: [-12, 12],
          avgPaceShotsPerGame: 88,
          avgEPts: 1.05,
          note: "use these to tell the reader whether the projected numbers are above, below, or near 'normal'.",
        },
        projection: {
          expectedWinProb_home: round(projection.homeWinProb, 3),
          impliedMargin_home: round(projection.impliedMargin, 1),
          impliedTotal: round(projection.impliedTotal, 1),
          impliedMarginRange: [
            round(projection.impliedMargin - 3, 1),
            round(projection.impliedMargin + 3, 1),
          ],
          impliedTotalRange: [
            round(projection.impliedTotal - 4, 1),
            round(projection.impliedTotal + 4, 1),
          ],
          totalVsLeagueAvg: round(projection.impliedTotal - 226, 1),
          notes: projection.notes,
        },
        headToHead: headToHead
          ? {
              games: headToHead.games,
              homeTeamWins: headToHead.homeWins,
              awayTeamWins: headToHead.awayWins,
              avgTotalPoints: headToHead.avgTotal,
              avgMarginHomeTeam: headToHead.avgMargin,
              note: "average margin is from the current home team's perspective (positive = home has won by that much on average)",
            }
          : null,
        home: {
          team: homeTendencies.teamName,
          elo: homeContext.elo,
          eloAdjusted: projection.homeEloAdj,
          recentForm: homeContext.form,
          scoring: homeContext.scoring,
          pace: homeContext.pace,
          advanced: homeContext.advanced ?? null,
          leagueRank: homeRank
            ? {
                offRating: homeRank.offRatingRank,
                defRating: homeRank.defRatingRank,
                netRating: homeRank.netRatingRank,
                pace: homeRank.paceRank,
                of: leagueRanks.totalTeams,
              }
            : null,
          allowedPerGame: homeContext.allowedRates,
          topContributors: homeContext.topContributors.slice(0, 5).map((c) => ({
            ...projectContributor(c, awayContext.defenseByZone),
            // How this player performs vs different tiers of defense.
            // Empty buckets mean no games played in that bucket yet.
            vsTopDefenses: vsDefenseSplits[c.playerId]?.vsTop ?? null,
            vsBottomDefenses: vsDefenseSplits[c.playerId]?.vsBottom ?? null,
            // Game-context splits (vs THIS opponent / at home / on the road
            // / heavy- vs light-minute nights). Drive the Player Matchups
            // expert-style reasoning. Each split is null when no games in
            // that bucket. heavyMinutes/lightMinutes use the player's own
            // minutes baseline as the split point.
            splits: c.splits,
            // Per-pair empirical deltas for currently-out teammates.
            // Lets the LLM cite specific "Maxey averages +1.27 PPG
            // more across 39 prior games without Embiid" claims rather
            // than only generic "expect a usage bump" reasoning. Empty
            // array when no teammate is out OR when no per-pair fits
            // exist in the table for these specific teammates.
            teammateOutEffects: teammateOutByBeneficiary.get(c.playerId) ?? [],
          })),
          topOffenseZones: top(homeTendencies.offense, 3),
          topDefenseWeaknesses: top(homeTendencies.defense, 3, "ePts"),
          topMismatches: top(homeVsAwayMismatches, 3, "score"),
          mismatchScore: round(homeMismatchScore, 2),
          injuries: homeInj.map((r) => ({
            name: `${r.firstName} ${r.lastName}`,
            status: pretty(r.status),
            expectedReturn: formatReturn(r.returnDate, game.date),
            impactValue: homeContext.impactByPlayer[r.playerId] ?? null,
          })),
        },
        away: {
          team: awayTendencies.teamName,
          elo: awayContext.elo,
          eloAdjusted: projection.awayEloAdj,
          recentForm: awayContext.form,
          scoring: awayContext.scoring,
          pace: awayContext.pace,
          advanced: awayContext.advanced ?? null,
          leagueRank: awayRank
            ? {
                offRating: awayRank.offRatingRank,
                defRating: awayRank.defRatingRank,
                netRating: awayRank.netRatingRank,
                pace: awayRank.paceRank,
                of: leagueRanks.totalTeams,
              }
            : null,
          allowedPerGame: awayContext.allowedRates,
          topContributors: awayContext.topContributors.slice(0, 5).map((c) => ({
            ...projectContributor(c, homeContext.defenseByZone),
            vsTopDefenses: vsDefenseSplits[c.playerId]?.vsTop ?? null,
            vsBottomDefenses: vsDefenseSplits[c.playerId]?.vsBottom ?? null,
            splits: c.splits,
            // See home payload comment — per-pair WOWY deltas for
            // currently-out teammates so the LLM can cite specific
            // empirical lifts.
            teammateOutEffects: teammateOutByBeneficiary.get(c.playerId) ?? [],
          })),
          topOffenseZones: top(awayTendencies.offense, 3),
          topDefenseWeaknesses: top(awayTendencies.defense, 3, "ePts"),
          topMismatches: top(awayVsHomeMismatches, 3, "score"),
          mismatchScore: round(awayMismatchScore, 2),
          injuries: awayInj.map((r) => ({
            name: `${r.firstName} ${r.lastName}`,
            status: pretty(r.status),
            expectedReturn: formatReturn(r.returnDate, game.date),
            impactValue: awayContext.impactByPlayer[r.playerId] ?? null,
          })),
        },
        legend: {
          elo: "team rating on the ELO scale; 1500 is league average, +100 roughly = ~3 point edge per game",
          expectedWinProb: "model-implied probability home team wins, from ELO differential + home-court",
          impliedMargin: "projected home team margin in points (negative = home loses by that amount)",
          impliedTotal: "projected combined final score of both teams",
          totalVsLeagueAvg: "implied total minus the NBA season-average total (~226); +4 means this game projects as high-scoring, -4 as low-scoring",
          share: "fraction of a team's total shot attempts from that zone (0.24 = 24%)",
          ePts: "expected points per shot — NBA average is ~1.05. >1.15 is strong; <0.95 is weak.",
          mismatchScore: "sum of (offense share × opponent defense ePts allowed); higher = more exploitable",
          impactValue: "curated ELO-scale impact rating — 40+ is a star, 60+ is an All-NBA caliber player. Missing this player shifts the model by roughly the impactValue / 25 points.",
          recentForm: "record and average margin over the last 10 completed games",
          pace: "shots attempted per game over the last ~200 days; NBA average ~88, >90 is fast, <85 is slow",
          topContributors: "players by shot volume over the last 30 days, with rough PPG from those shots",
          projected: "per-player scoring range for THIS game — low/mid/high in points, accounting for opponent defense in the player's primary zone. 'leaning' says whether we'd expect to land above or below their recent PPG.",
          primaryZone: "the zone where this player takes the most shots (their bread-and-butter spot)",
          advanced: "NBA.com per-100-possession stats. offRating = points scored per 100 possessions (league avg ~115). defRating = points allowed per 100 (lower is better). pace = real possessions per 48 minutes (league avg ~99). tsPct = true shooting % (league avg ~57%). Pulled in three scopes: full season, last 15, last 5.",
          leagueRank: "team's rank across all teams (1-N) in offRating, defRating, netRating, and pace. defRating rank #1 = best defense (lowest defRating). Use this to phrase opponent quality in plain English (e.g. 'a top-5 defense' or '23rd-ranked defense').",
          allowedPerGame: "per-game stats this team has given up to opposing teams over the last ~45 days. points/rebounds/assists/threes are TEAM totals (sum of all opposing players). 'sample' is the number of games this rate is averaged over.",
          vsTopDefenses: "this player's per-game stats this season when facing top-tier defenses (best ~third of the league by defensive rating). 'games' is the sample size — anything under 4 should be quoted with that caveat.",
          vsBottomDefenses: "this player's per-game stats vs bottom-tier defenses (worst ~third by defensive rating). Used together with vsTopDefenses, the gap between the two is a strong signal of how much defense moves this player.",
          splits: "per-player game-context splits drawn from THIS player's recent log. vsOpponent: avg points/rebounds/assists/threes/minutes over recent games vs tonight's opponent (sample = games). home / away: same shape, broken out by where the player's TEAM played. heavyMinutes / lightMinutes: production splits when the player went above (avg + 1) vs below (avg − 1) their typical minutes. Each split is null when the bucket has no games. Quote sample sizes when small (under 4 games). The vsOpponent split is the highest-leverage signal — a 4+ game sample with a 4+ point gap is what experts call a 'series read'.",
          seriesContext: "for playoff games, derived from H2H wins in the last 30 days. closeoutOpportunity_home/away = TRUE when that team is up 3+ wins and can clinch tonight. eliminationGame_home/away = TRUE when that team trails 3+ and faces a series loss. Stars typically lift volume by 3-5% in either spot — flag it in Player Matchups when present. inSeries=false in regular-season matchups; ignore the closeout/elimination flags then.",
        },
        seriesContext: {
          home: {
            wins: seriesContext.homeWins,
            closeoutOpportunity: seriesContext.homeCloseout,
            eliminationGame: seriesContext.homeElimination,
          },
          away: {
            wins: seriesContext.awayWins,
            closeoutOpportunity: seriesContext.awayCloseout,
            eliminationGame: seriesContext.awayElimination,
          },
          inSeries: seriesContext.inSeries,
        },
      };
      const res = await claudeMessage(
        `Write the matchup preview using the required markdown section headings. Data:\n\n${JSON.stringify(payload, null, 2)}`,
        { system: MATCHUP_SYSTEM_PROMPT, cacheSystem: true, maxTokens: 2000 },
      );
      summary = res.text.trim();
      generatedBy = "claude";
      model = res.model;
    } catch {
      summary = richTemplateSummary({
        homeName: game.homeTeam.name,
        awayName: game.awayTeam.name,
        homeTendencies,
        awayTendencies,
        homeContext,
        awayContext,
        homeVsAwayMismatches,
        awayVsHomeMismatches,
        projection,
        headToHead,
        homeInj: homeInj.map((r) => ({
          name: `${r.firstName} ${r.lastName}`,
          status: pretty(r.status),
          expectedReturn: formatReturn(r.returnDate, game.date),
          impactValue: homeContext.impactByPlayer[r.playerId] ?? null,
        })),
        awayInj: awayInj.map((r) => ({
          name: `${r.firstName} ${r.lastName}`,
          status: pretty(r.status),
          expectedReturn: formatReturn(r.returnDate, game.date),
          impactValue: awayContext.impactByPlayer[r.playerId] ?? null,
        })),
        homeContribProjections: homeContext.topContributors.slice(0, 5).map((c) => ({
          contrib: c,
          projection: projectPlayerScoring(c, awayContext.defenseByZone),
        })),
        awayContribProjections: awayContext.topContributors.slice(0, 5).map((c) => ({
          contrib: c,
          projection: projectPlayerScoring(c, homeContext.defenseByZone),
        })),
      });
    }
  } else {
    summary = richTemplateSummary({
      homeName: game.homeTeam.name,
      awayName: game.awayTeam.name,
      homeTendencies,
      awayTendencies,
      homeContext,
      awayContext,
      homeVsAwayMismatches,
      awayVsHomeMismatches,
      projection,
      headToHead,
      homeInj: homeInj.map((r) => ({
        name: `${r.firstName} ${r.lastName}`,
        status: pretty(r.status),
        expectedReturn: formatReturn(r.returnDate, game.date),
        impactValue: homeContext.impactByPlayer[r.playerId] ?? null,
      })),
      awayInj: awayInj.map((r) => ({
        name: `${r.firstName} ${r.lastName}`,
        status: pretty(r.status),
        expectedReturn: formatReturn(r.returnDate, game.date),
        impactValue: awayContext.impactByPlayer[r.playerId] ?? null,
      })),
      homeContribProjections: homeContext.topContributors.slice(0, 5).map((c) => ({
        contrib: c,
        projection: projectPlayerScoring(c, awayContext.defenseByZone),
      })),
      awayContribProjections: awayContext.topContributors.slice(0, 5).map((c) => ({
        contrib: c,
        projection: projectPlayerScoring(c, homeContext.defenseByZone),
      })),
    });
  }

  // Build structured player projections (parallel to what's in the
  // summary text, but typed) so the frontend can render rationale
  // breakdowns without parsing prose. We compute usage redistribution
  // for each team so the next-up scorer absorbs an injured star's
  // share instead of staying flat.
  // (modelProjection is built AFTER the per-contributor loops below,
  // so the T1.8 defender-vs-star margin shift can apply first.)
  const homeUsageBoosts = computeUsageRedistribution(
    homeContext.topContributors,
    homeInj,
    homeContext.impactByPlayer,
  );
  const awayUsageBoosts = computeUsageRedistribution(
    awayContext.topContributors,
    awayInj,
    awayContext.impactByPlayer,
  );

  // Reuse the matchup-pace-vs-league we already computed above for the
  // calibrator's context features. Same number, used by the multi-stat
  // helper for player-level pace adjustments.
  const matchupPaceVsLeague = paceVsLeagueCtx;

  // Snapshot live player-prop lines from Underdog (primary), PrizePicks,
  // DK, and OddsAPI. Best-effort: any of these can be down or empty (the
  // common case is "game already tipped, Underdog pulled the props").
  // We layer two sources of truth, in this priority:
  //   1. propLineIndex — fresh capture from the live APIs.
  //   2. previousBookLines — what we had stored on the LAST analyze pass.
  // attachBookLines prefers fresh, but falls back to previous when fresh
  // has nothing. Net effect: once a bookLine is captured for a (player,
  // stat), it's sticky — subsequent re-analyses (e.g., after tipoff when
  // Underdog stops publishing) keep showing the line we had pre-game.
  const [
    propLineIndex,
    previousBookLines,
    factorCorrections,
    firstCapturedLines,
    expertAgreementMap,
    rawStatsProjections,
  ] = await Promise.all([
    capturePlayerPropLines(gameId),
    loadPreviousBookLines(prisma, gameId),
    // Per-factor calibration learned from reconciled past picks.
    // Cached for 60s in playerPropCalibration so back-to-back
    // analyses on the same slate share one DB query.
    getFactorCorrections(prisma).catch(() => ({} as FactorCorrections)),
    // Locked-at-first-prediction lines per (player, stat). Powers
    // the line-movement signal: current line vs locked line tells
    // us whether sharp money is moving in our direction.
    loadFirstCapturedLines(prisma, gameId).catch(
      () => new Map() as Awaited<ReturnType<typeof loadFirstCapturedLines>>,
    ),
    // Phase 2: expert-pick consensus per (playerId, stat). Read-only
    // join — actual scraping + Claude extraction runs in a separate
    // background job (see /api/admin/expert-consensus/refresh).
    // Empty map on cold start until refreshed.
    loadExpertAgreement(prisma, gameId).catch(() => new Map()),
    // FantasyPros (and any future source) consensus stat projections.
    // Per-(player, stat) numeric projections persisted to
    // stats_projections by the daily ingest. Used as a Bayesian prior
    // on the model's mid: when consensus diverges materially, blend
    // toward consensus by ~20%. Empty map on cold start.
    prisma.statsProjection
      .findMany({
        where: { gameId, NOT: { playerId: null } },
        select: { playerId: true, stat: true, projectedValue: true, source: true },
      })
      .catch(() => [] as Array<{ playerId: string | null; stat: string; projectedValue: number; source: string }>),
  ]);

  // Build a per-(player, stat) lookup of consensus projected values.
  // Used by the "Consensus alignment" factor — when a published
  // consensus (FantasyPros etc.) materially diverges from the model's
  // mid, we blend ~20% toward consensus, capped at ±2 stat-units.
  // This is a SEPARATE signal from ExpertPick (which is directional),
  // and runs as its own factor stamp.
  const consensusByPlayerStat = new Map<string, Map<string, { projectedValue: number; sources: string[] }>>();
  for (const r of rawStatsProjections) {
    if (!r.playerId) continue;
    let inner = consensusByPlayerStat.get(r.playerId);
    if (!inner) {
      inner = new Map();
      consensusByPlayerStat.set(r.playerId, inner);
    }
    // When multiple sources have projections for the same (player, stat),
    // average them (simple consensus). Track which sources contributed
    // for the factor's detail string.
    const cur = inner.get(r.stat);
    if (cur) {
      cur.projectedValue =
        (cur.projectedValue * cur.sources.length + r.projectedValue) /
        (cur.sources.length + 1);
      cur.sources.push(r.source);
    } else {
      inner.set(r.stat, { projectedValue: r.projectedValue, sources: [r.source] });
    }
  }

  // Game-tipped flag — controls whether attachBookLines should LOCK
  // the bookLine to the pregame first-capture (true) or use the fresh
  // live value (false). Game has tipped if the scheduled tipoff has
  // passed OR if a final score is already recorded. After tipoff,
  // sportsbook APIs publish drifting in-game lines that are NOT what
  // the user would have seen pre-bet — locking to first-capture keeps
  // the displayed line aligned with what would have been wagered.
  const tipped =
    game.homeScore != null ||
    game.awayScore != null ||
    game.date.getTime() <= Date.now();

  const playerProjections: PlayerScoringProjection[] = [];
  const homeTeamAbbr = game.homeTeam.abbreviation;
  const awayTeamAbbr = game.awayTeam.abbreviation;
  // T1.8 — defender-vs-star margin aggregation. Sum the points-stat
  // delta applied by `applyDefenderEffectToProjections` across the
  // top-3 contributors per team. Net: if home defenders limit away
  // stars MORE than away defenders limit home stars, margin shifts
  // toward home.
  //
  //   home contributors' points delta = how much AWAY defenders
  //     suppressed home scorers (negative when tough → less home scoring)
  //   away contributors' points delta = how much HOME defenders
  //     suppressed away scorers (negative when tough → less away scoring)
  //
  // Margin shift = home_delta − away_delta (a more-negative home_delta
  // means the home team's stars got locked down → margin shifts toward
  // away). Cap at ±3 pts so a single outlier defender pair can't
  // dominate.
  const homeDefenderPointsDeltas: number[] = [];
  const awayDefenderPointsDeltas: number[] = [];
  // Only filter players whose status is definitively "out" — those
  // are the ones we know for sure won't play. "Doubtful" is ~25%
  // expected to play and "questionable" is ~50%; both are realistic
  // bets at a discount and should still show up on the projection
  // grid so the user can make their own call. (Their projections
  // are weighted by status when other features depend on them, e.g.
  // ELO drain in computeProjection — we just don't HIDE them.)
  // Players considered "out tonight" for the per-pair correlation
  // signal. Includes "out" definitely; "doubtful" optionally counts
  // because at 25% play probability the absence is still a meaningful
  // expectation (matches the same threshold the rest of the model
  // uses for ELO drain weighting). "Questionable" players are
  // probable enough to NOT count as out for this purpose.
  // [Moved up to immediately after homeInj/awayInj construction —
  //  the AI payload now consumes homeOutForCorrelation/outNamesById
  //  via the teammateOutEffects bulk-load, so they need to exist
  //  before the AI call. The original definitions used to live here.]

  // Single-flight cache: each teammate ID is fetched at most once
  // across both home and away enrichment passes, even if it appears
  // in both effects maps.
  const enrichNamesForEffects = async (
    effects: Map<string, unknown>,
  ): Promise<void> => {
    const missing: string[] = [];
    for (const teammateId of effects.keys()) {
      if (!outNamesById.has(teammateId)) missing.push(teammateId);
    }
    if (missing.length === 0) return;
    const players = await prisma.player.findMany({
      where: { id: { in: missing } },
      select: { id: true, firstName: true, lastName: true },
    });
    for (const p of players) {
      outNamesById.set(p.id, `${p.firstName} ${p.lastName}`);
    }
  };

  const sittingHome = new Set(
    homeInj.filter((i) => i.status === "out").map((i) => i.playerId),
  );
  const sittingAway = new Set(
    awayInj.filter((i) => i.status === "out").map((i) => i.playerId),
  );

  // Pre-compute archetypes for every contributor across both teams.
  // One batched PlayerStats query so the projection + propSnapshot
  // writes can share the same map without re-querying or re-classifying.
  // See playerArchetype.ts for the 9 buckets.
  const allContributorIds = [
    ...homeContext.topContributors.map((c) => c.playerId),
    ...awayContext.topContributors.map((c) => c.playerId),
  ];
  const seasonUsageRows = await prisma.playerStats.findMany({
    where: { playerId: { in: allContributorIds }, scope: "season" },
    select: { playerId: true, usagePct: true },
  });
  const usagePctByPlayer = new Map<string, number>();
  for (const r of seasonUsageRows) {
    if (r.usagePct != null) usagePctByPlayer.set(r.playerId, r.usagePct);
  }
  const archetypeByPlayer = new Map<string, string>();
  for (const c of [
    ...homeContext.topContributors,
    ...awayContext.topContributors,
  ]) {
    const mpg = c.minutesPerGame > 0 ? c.minutesPerGame : 1;
    const threesPer36 = ((c.threesMadePerGame ?? 0) / mpg) * 36;
    const astPer36 = (c.assistsPerGame / mpg) * 36;
    const astPct = Math.min(100, astPer36 * 5);
    archetypeByPlayer.set(
      c.playerId,
      classifyArchetypeSafe({
        position: c.position,
        usagePct: usagePctByPlayer.get(c.playerId) ?? 0,
        minutesPerGame: c.minutesPerGame,
        threesPer36,
        astPct,
      }),
    );
  }

  // ─── Game-level context for the new factor universe ───────────────
  // Reuses the *Early values loaded at line ~469. Previously this block
  // re-issued three identical queries (homeSchedule, awaySchedule,
  // refereeCrew), wasting ~150-300ms per matchup analyze. Same gameId
  // + teamId returns identical data; aliasing is safe.
  const homeSchedule = homeScheduleEarly;
  const awaySchedule = awayScheduleEarly;
  // Tier-2 (May 2026): compute gamesInLast4Days / gamesInLast6Days
  // inline so the schedule-density factor can fire even on DB-loaded
  // rows that pre-date the field. Cheap: query game dates within a
  // 7-day window, count overlap with windows. Skips persistence —
  // pure read-side overlay. Falls back to nothing on query error.
  try {
    const sevenDaysAgo = new Date(game.date.getTime() - 7 * 86_400_000);
    const [homeRecent, awayRecent] = await Promise.all([
      prisma.game.findMany({
        where: {
          OR: [{ homeTeamId: homeContext.teamId }, { awayTeamId: homeContext.teamId }],
          date: { gte: sevenDaysAgo, lte: game.date },
          homeScore: { not: null },
        },
        select: { date: true },
      }),
      prisma.game.findMany({
        where: {
          OR: [{ homeTeamId: awayContext.teamId }, { awayTeamId: awayContext.teamId }],
          date: { gte: sevenDaysAgo, lte: game.date },
          homeScore: { not: null },
        },
        select: { date: true },
      }),
    ]);
    // Include tonight's game in the count by adding game.date.
    const homeDates = [...homeRecent.map((g) => g.date), game.date];
    const awayDates = [...awayRecent.map((g) => g.date), game.date];
    if (homeSchedule) {
      homeSchedule.gamesInLast4Days = countGamesInLastDays(homeDates, game.date, 4);
      homeSchedule.gamesInLast6Days = countGamesInLastDays(homeDates, game.date, 6);
    }
    if (awaySchedule) {
      awaySchedule.gamesInLast4Days = countGamesInLastDays(awayDates, game.date, 4);
      awaySchedule.gamesInLast6Days = countGamesInLastDays(awayDates, game.date, 6);
    }
  } catch {
    // Density signal failing is not fatal — the rest of the schedule
    // factor block still works without it.
  }
  // Reuse the *Early-loaded refereeCrew (loaded at line ~471) — same
  // data; re-loading wasted ~50-100ms per matchup.
  const refereeCrew = refereeCrewEarly;
  // Opponent recent-defensive-form deltas, computed once per team.
  const homeOppDefDelta =
    awayContext.advanced?.last5 && awayContext.advanced?.season
      ? (awayContext.advanced.last5.defRating ?? 0) -
        (awayContext.advanced.season.defRating ?? 0)
      : null;
  const awayOppDefDelta =
    homeContext.advanced?.last5 && homeContext.advanced?.season
      ? (homeContext.advanced.last5.defRating ?? 0) -
        (homeContext.advanced.season.defRating ?? 0)
      : null;

  // Matchup pace for the defender-effect per-100 → per-game conversion.
  // The identical expression previously sat inline at every defender
  // load call site; the per-player load bundles below share one value.
  const defenderMatchupPace =
    ((homeContext.advanced?.last15?.pace ?? homeContext.advanced?.season?.pace ?? 99) +
      (awayContext.advanced?.last15?.pace ?? awayContext.advanced?.season?.pace ?? 99)) /
    2;

  // ─── Per-player I/O load phase ─────────────────────────────────────
  // The contributor loops below used to issue ~8 loader round-trips per
  // player, one player at a time — ~14 players × serial awaits was the
  // dominant latency term on the matchup endpoint. All of these loaders
  // are pure reads, so the I/O now runs concurrently HERE while the
  // CPU-side factor/apply passes keep executing sequentially in the
  // original player order — projections come out identical to the
  // serial path. Two dependency chains are preserved inside each
  // bundle: the scenario baseline keys off the picked defender's
  // identity, and the career-vs-opponent dedup gate reads the recent
  // baseline. The opponent-presence and multi-defender loads (formerly
  // conditional on !scenarioApplied) are loaded eagerly and simply
  // ignored when the scenario baseline takes primacy — read-only, so
  // only the I/O shape changes, never the outputs.
  const defenderFallbackCache = createDefenderFallbackCache();
  const loadContributorBundle = async (
    c: TeamContext["topContributors"][number],
    opponentTeamId: string,
    // Opponent players out tonight — filters the eligible defenders.
    opponentOutIds: Set<string>,
    // THIS player's teammates out tonight — keys the scenario baseline.
    ownOutIds: Set<string>,
  ) => {
    const baselinePromise = loadRecentBaselineContext(
      prisma,
      c.playerId,
      undefined,
      game.date,
    ).catch(() => null);
    const defenderPromise = loadDefenderEffectsForShooter(
      prisma,
      c.playerId,
      opponentTeamId,
      opponentOutIds,
      c.minutesPerGame,
      defenderMatchupPace,
      // Shooter's position drives the position-fallback compatibility
      // gate so a backup C (Kornet) can't be returned as the "best
      // aggregate defender" against a guard (Edwards). See N1 fix.
      c.position ?? null,
      defenderFallbackCache,
    ).catch(() => ({ single: null, all: [] as DefenderEffectLookup[] }));
    // Dedup flag for the career-vs-opponent factor: the shorter-window
    // (120-day in-season) vs-opponent factor fires off c.splits.vsOpponent
    // with sample ≥3; when it will fire, the career factor is suppressed
    // — both encode "this player historically underperforms vs this
    // opponent" and would double-count.
    const shorterVsOppEmitted = (c.splits?.vsOpponent?.sample ?? 0) >= 3;
    const [
      ridgeEffects,
      baseline,
      defenderEffects,
      scenario,
      oppEffects,
      injuryReturn,
      careerVs,
      foulTrouble,
    ] = await Promise.all([
      loadEffectsForBeneficiary(prisma, c.playerId, game.date).catch(
        () => new Map() as Awaited<ReturnType<typeof loadEffectsForBeneficiary>>,
      ),
      baselinePromise,
      defenderPromise,
      defenderPromise
        .then((d) =>
          loadScenarioBaseline(
            prisma,
            c.playerId,
            d.single?.defenderId ?? null,
            [...ownOutIds],
            365,
            game.date, // asOf — strict upper bound prevents back-test leakage
          ),
        )
        .catch(() => null),
      loadOpponentPresenceEffects(prisma, c.playerId, game.date).catch(
        () => new Map() as Awaited<ReturnType<typeof loadOpponentPresenceEffects>>,
      ),
      loadInjuryReturnContext(prisma, c.playerId, game.date).catch(() => null),
      baselinePromise
        .then((b) =>
          loadCareerVsOpponentDelta(
            prisma,
            c.playerId,
            opponentTeamId,
            c.baselinePpg,
            b,
            game.date,
            shorterVsOppEmitted,
          ),
        )
        .catch(() => null),
      loadFoulTroubleHistory(prisma, c.playerId, game.date).catch(() => null),
    ]);
    return {
      c,
      ridgeEffects,
      baseline,
      defenderEffects,
      scenario,
      oppEffects,
      injuryReturn,
      careerVs,
      foulTrouble,
    };
  };
  // Chunked fan-out: each bundle issues ~6 concurrent queries, home and
  // away sides load together, and the default Prisma pool holds 10
  // connections — unbounded fan-out would only queue on the pool (and
  // risks pool timeouts on slow nights), so cap bundles per side.
  const CONTRIBUTOR_LOAD_CHUNK = 5;
  const loadSideBundles = async (
    contributors: TeamContext["topContributors"],
    opponentTeamId: string,
    opponentOutIds: Set<string>,
    ownOutIds: Set<string>,
  ): Promise<Awaited<ReturnType<typeof loadContributorBundle>>[]> => {
    const out: Awaited<ReturnType<typeof loadContributorBundle>>[] = [];
    for (let i = 0; i < contributors.length; i += CONTRIBUTOR_LOAD_CHUNK) {
      const chunk = contributors.slice(i, i + CONTRIBUTOR_LOAD_CHUNK);
      out.push(
        ...(await Promise.all(
          chunk.map((c) =>
            loadContributorBundle(c, opponentTeamId, opponentOutIds, ownOutIds),
          ),
        )),
      );
    }
    return out;
  };
  const homeActiveContributors = homeContext.topContributors
    .filter((c) => !sittingHome.has(c.playerId))
    .slice(0, 7);
  const awayActiveContributors = awayContext.topContributors
    .filter((c) => !sittingAway.has(c.playerId))
    .slice(0, 7);
  const [homeBundles, awayBundles] = await Promise.all([
    loadSideBundles(
      homeActiveContributors,
      awayContext.teamId,
      awayOutForCorrelation,
      homeOutForCorrelation,
    ),
    loadSideBundles(
      awayActiveContributors,
      homeContext.teamId,
      homeOutForCorrelation,
      awayOutForCorrelation,
    ),
  ]);

  for (const bundle of homeBundles) {
    const c = bundle.c;
    const usage = homeUsageBoosts[c.playerId];
    // Cold-start pre-check: does this player have ANY rows in the
    // ridge TeammateOutEffect table? If not, the per-pair layer below
    // will fire nothing and we should let the heuristic usageBoost
    // emit at half-strength as a directional fallback. Cheap indexed
    // read on (beneficiaryId, stat) — same rows the layered apply
    // step consumes, pre-loaded in the bundle so the projector gets
    // the flag.
    const homeRidgeEffects = bundle.ridgeEffects;
    const homeColdStart = homeRidgeEffects.size === 0;
    // Pick the opposing (away) team's primary rebounder for tonight.
    // Drives the big-on-big "Competing rebounder" factor on the
    // home player's rebound projection.
    const awayPrimaryRebounder = pickPrimaryRebounder(
      awayContext.topContributors,
      awayOutForCorrelation,
    );
    const allStats = projectAllStats(c, awayContext.defenseByZone, usage, matchupPaceVsLeague, {
      selfAdvanced: {
        astPct: homeContext.advanced?.last15?.astPct ?? homeContext.advanced?.season?.astPct,
      },
      opponentAdvanced: {
        orebPct: awayContext.advanced?.last15?.orebPct ?? awayContext.advanced?.season?.orebPct,
        drebPct: awayContext.advanced?.last15?.drebPct ?? awayContext.advanced?.season?.drebPct,
        efgPct: awayContext.advanced?.last15?.efgPct ?? awayContext.advanced?.season?.efgPct,
        tovPct: awayContext.advanced?.last15?.tovPct ?? awayContext.advanced?.season?.tovPct,
      },
      opponentPrimaryRebounder: awayPrimaryRebounder ?? undefined,
      opponentAllowed: awayContext.allowedRates,
      isHome: true,
      rest: homeContext.rest,
      impliedTeamTotal: round((projection.impliedTotal + projection.impliedMargin) / 2, 1),
      // Use last-10 average (was incorrectly using 200-day season
      // average — see comment on `recentPointsForAvg` for why).
      teamRecentScoringAvg:
        homeContext.scoring.recentPointsForAvg > 0
          ? homeContext.scoring.recentPointsForAvg
          : homeContext.scoring.avgPointsFor,
      projectedAbsMargin: Math.abs(projection.impliedMargin),
      // Tier-1: signed margin from THIS team's perspective. Home gets
      // +impliedMargin (positive = home favored), away gets -impliedMargin.
      projectedSignedMargin: projection.impliedMargin,
      // (paceVsLeague flows via projectAllStats's 4th arg matchupPaceVsLeague,
      //  not via ctx — see signature below.)
      // playerRecentPace deferred — needs per-game opponent-pace lookup
      // across last-N. Use league-relative pace alone for now (the most
      // common case where mismatch matters is league-extreme paces).
      factorCorrections,
      archetype: archetypeByPlayer.get(c.playerId) ?? null,
      teammateOutColdStart: homeColdStart,
    });
    // Recent-baseline context — loaded ONCE per shooter (in the bundle),
    // reused below. game.date as asOf keeps the baseline to games BEFORE
    // tonight's tip — protects back-test/replay paths from leakage.
    const homeBaseline = bundle.baseline;
    // Tonight's likely primary defender — both the scenario baseline
    // AND the layered defender factor key off this player's identity.
    // Lineup-aware (filters tonight's OUTs).
    const homeDefenderEffect = bundle.defenderEffects.single;
    // Scenario-matched baseline: historical games where THIS shooter
    // played against THIS defender with THESE same teammates out, with
    // the actual stat-line averages. When sample is strong (≥5 matched
    // games), we apply this and skip the layered defender +
    // teammate-out factors below — those would double-count since
    // their effects are already in the matched games.
    const homeScenario = bundle.scenario;
    const homeScenarioApplied = applyScenarioBaselineToProjections(
      allStats,
      homeScenario,
      homeDefenderEffect?.defenderName ?? null,
      outNamesById,
      homeOutForCorrelation,
      homeDefenderEffect?.preferredDefenderUnavailable,
    );
    // Layered factors only fire when scenario didn't take primacy.
    // When scenario IS primary, applying these would double-count the
    // defender + absence effects already encoded in the matched games.
    if (!homeScenarioApplied) {
      // Reuse the pre-loaded ridge effects (computed at the top of
      // this loop iteration for the cold-start gate). Avoids a
      // duplicate indexed read.
      const homeEffects = homeRidgeEffects;
      // Resolve names for any teammate IDs we haven't seen yet —
      // returning teammates aren't in the current injury report so
      // outNamesById doesn't have them by default.
      await enrichNamesForEffects(homeEffects);
      applyTeammateOutEffectsToProjections(
        allStats,
        homeOutForCorrelation,
        homeEffects,
        outNamesById,
        homeBaseline,
      );
      // Symmetric counterpart: when a key teammate was OUT in this
      // player's last-7 baseline games but IS BACK tonight, the
      // baseline is inflated. Suppress accordingly.
      applyTeammateInEffectsToProjections(
        allStats,
        homeOutForCorrelation,
        homeEffects,
        outNamesById,
        homeBaseline,
      );
      // Opponent-presence effects — pair-level "when this opposing
      // player is on the floor, beneficiary's stat shifts by X."
      // Captures Wemby/Rudy-type matchups team-aggregates miss.
      // Double-dip gated by exposureToOpponentPlayer.
      const homeOppEffects = bundle.oppEffects;
      const awayActivePlayerIds = awayContext.topContributors
        .filter((tc) => !sittingAway.has(tc.playerId))
        .map((tc) => tc.playerId);
      const awayActiveNames = new Map<string, string>(
        awayContext.topContributors.map((tc) => [tc.playerId, tc.name]),
      );
      applyOpponentPresenceEffectsToProjections(
        allStats,
        awayActivePlayerIds,
        homeOppEffects,
        awayActiveNames,
        homeBaseline,
      );
      // Multi-defender summation (May 2026 v4): apply share-weighted
      // contributions across ALL eligible opposing defenders, not
      // just the single top-by-samples pick. Falls back to the
      // single-defender path when there are no measurable pair
      // effects (position-fallback path inside the defender loader).
      const allHomeDefenders = bundle.defenderEffects.all;
      // Multi-defender first IF measured pairs exist; otherwise fall back
      // to single-defender + position-fallback. We DON'T attempt a
      // double-fallback ("if multi returned 0 points-delta, also run
      // single") because applyMultiDefenderEffectsToProjections has
      // already mutated sp.mid/low/high for threes/assists in that
      // path — running the single-defender path on top would double-
      // count those stats. The trade-off: when multi runs but all
      // points contribs are dust-filtered, we lose the position-
      // fallback for points only. Acceptable tolerance (the rare
      // multi-with-no-points-signal case usually has weak signal
      // anyway).
      const hDef = allHomeDefenders.length > 0
        ? applyMultiDefenderEffectsToProjections(allStats, allHomeDefenders, homeBaseline)
        : applyDefenderEffectToProjections(allStats, homeDefenderEffect, homeBaseline);
      if (hDef !== 0) homeDefenderPointsDeltas.push(hDef);
    }
    // Consensus alignment — blends model toward FantasyPros / etc.
    // numerical projections. Fires regardless of scenarioApplied
    // (the consensus is its own independent signal not encoded in
    // scenario-matched games).
    applyConsensusProjectionFactor(allStats, consensusByPlayerStat.get(c.playerId));
    // Inline factors (opponent-defense, home/away) get exposure-scaled
    // regardless — those are zone-tendency effects independent of
    // scenario matching.
    applyExposureScalingToInlineFactors(
      allStats,
      homeBaseline,
      awayContext.teamId,
      true /* projectingHome */,
    );
    // New context-aware factors: travel/altitude/day-game/refs/
    // returning-from-injury/opponent-streak/career-mastery. Each is
    // emitted with an exposure-aware initial delta and gets
    // calibrated by the global factor-correction loop over time.
    {
      const injuryReturn = bundle.injuryReturn;
      // careerVs already carries the dedup vs the shorter-window
      // vs-opponent factor — see the bundle loader's shorterVsOppEmitted.
      const careerVs = bundle.careerVs;
      const foulTrouble = bundle.foulTrouble;
      applyContextFactorsToProjections(
        allStats,
        homeBaseline,
        {
          schedule: homeSchedule,
          refereeCrew,
          injuryReturn,
          opponentDefRatingDelta: homeOppDefDelta,
          opponentTeamId: awayContext.teamId,
          // Pace surplus: BOTH teams' season pace ≥ 100. League avg
          // ~98; ≥100 marks the upper third of teams.
          paceSurplus:
            (homeContext.advanced?.season?.pace ?? 0) >= 100 &&
            (awayContext.advanced?.season?.pace ?? 0) >= 100,
          careerVsOpponentDelta: careerVs,
          foulTroubleHistory: foulTrouble,
          // Tier-1 #1: feed the projected margin into the minutes
          // projection so blowout-truncation is in scope.
          projectedAbsMargin: Math.abs(projection.impliedMargin),
          projectedSignedMargin: projection.impliedMargin,
          isPlayoffGame,
        },
        c,
      );
    }
    // CUMULATIVE CAP — bound net delta to ±N% of baseline AFTER all
    // factor passes. See clampCumulativeFactorDeltas for rationale;
    // catches correlated-stack overshoots that individual per-factor
    // caps miss (e.g. Oubre 10.6 baseline → 3.4 mid via 5 negatives).
    clampCumulativeFactorDeltas(allStats);
    clampNonNegativeProjections(allStats);
    // M3: re-reconcile PRA after clamps so the displayed PRA equals
    // the displayed sum of components (the in-function recomposition
    // ran BEFORE these clamps could drift them apart).
    reconcilePraToComponents(allStats);
    attachBookLines(
      allStats,
      c.name,
      propLineIndex,
      previousBookLines,
      firstCapturedLines,
      tipped,
      c.playerId,
    );
    // Phase 1 market signal: compute multi-book consensus + line
    // movement for each stat now that bookLine and bookLines are
    // attached. Pulls the locked first-capture line from
    // PlayerPropPrediction so movement is measured against the line
    // we'd have actually bet at, not whatever was published 5 min
    // before tip-off. Phase 2 expert-agreement is merged into the
    // same marketSignal block so the frontend has a single place to
    // read all consensus signals from.
    {
      const firstByStat = firstCapturedLines.get(c.playerId);
      const expertByStat = expertAgreementMap.get(c.playerId);
      for (const sp of allStats) {
        const firstLine = firstByStat?.get(sp.stat) ?? null;
        if (firstLine) {
          sp.firstBookLine = {
            value: firstLine.value,
            book: firstLine.book,
            capturedAt: firstLine.capturedAt.toISOString(),
          };
        }
        const market = computeMarketSignal(
          sp.bookLines,
          sp.bookLine?.value ?? null,
          firstLine,
          sp.mid,
        );
        const expert = agreementForLeaning(
          expertByStat?.get(sp.stat),
          sp.leaning,
        );
        if (market) {
          market.expertAgree = expert?.agreeCount;
          market.expertDisagree = expert?.disagreeCount;
          market.expertTopRationale = expert?.topRationale ?? null;
        }
        sp.marketSignal = market;
      }
    }
    const points = allStats[0];
    playerProjections.push({
      playerId: c.playerId,
      name: c.name,
      headshotUrl: c.headshotUrl,
      team: "home",
      teamAbbr: homeTeamAbbr,
      recentPpg: c.baselinePpg,
      baselinePpg: c.baselinePpg,
      ppgSeason: c.ppgSeason,
      ppgLast10: c.ppgLast10,
      ppgLast7: c.ppgLast7,
      ppgLast5: c.ppgLast5,
      ppgLast3: c.ppgLast3,
      primaryZone: c.primaryZone,
      primaryZoneShare: c.primaryZoneShare,
      low: points.low,
      mid: points.mid,
      high: points.high,
      leaning: points.leaning,
      rationaleSummary: points.factors.length
        ? points.factors.map((f) => `${f.label} ${f.delta >= 0 ? "+" : ""}${f.delta.toFixed(1)}`).join("; ")
        : `baseline ${points.baseline.toFixed(1)}`,
      projectionVersion: PLAYER_PROJECTION_VERSION,
      factors: points.factors,
      projections: allStats,
      usageBoost: usage,
    });
  }
  for (const bundle of awayBundles) {
    const c = bundle.c;
    const usage = awayUsageBoosts[c.playerId];
    // Cold-start pre-check (mirror of the home loop).
    const awayRidgeEffects = bundle.ridgeEffects;
    const awayColdStart = awayRidgeEffects.size === 0;
    // Pick the opposing (home) team's primary rebounder for tonight.
    // Symmetric to the home-loop above.
    const homePrimaryRebounder = pickPrimaryRebounder(
      homeContext.topContributors,
      homeOutForCorrelation,
    );
    const allStats = projectAllStats(c, homeContext.defenseByZone, usage, matchupPaceVsLeague, {
      selfAdvanced: {
        astPct: awayContext.advanced?.last15?.astPct ?? awayContext.advanced?.season?.astPct,
      },
      opponentAdvanced: {
        orebPct: homeContext.advanced?.last15?.orebPct ?? homeContext.advanced?.season?.orebPct,
        drebPct: homeContext.advanced?.last15?.drebPct ?? homeContext.advanced?.season?.drebPct,
        efgPct: homeContext.advanced?.last15?.efgPct ?? homeContext.advanced?.season?.efgPct,
        tovPct: homeContext.advanced?.last15?.tovPct ?? homeContext.advanced?.season?.tovPct,
      },
      opponentPrimaryRebounder: homePrimaryRebounder ?? undefined,
      opponentAllowed: homeContext.allowedRates,
      isHome: false,
      rest: awayContext.rest,
      impliedTeamTotal: round((projection.impliedTotal - projection.impliedMargin) / 2, 1),
      teamRecentScoringAvg:
        awayContext.scoring.recentPointsForAvg > 0
          ? awayContext.scoring.recentPointsForAvg
          : awayContext.scoring.avgPointsFor,
      projectedAbsMargin: Math.abs(projection.impliedMargin),
      // Tier-1: signed margin from AWAY team's perspective is the
      // NEGATIVE of impliedMargin (which is signed home-favored).
      projectedSignedMargin: -projection.impliedMargin,
      // (paceVsLeague flows via 4th-arg matchupPaceVsLeague.)
      // playerRecentPace deferred — see home call site comment.
      factorCorrections,
      teammateOutColdStart: awayColdStart,
      archetype: archetypeByPlayer.get(c.playerId) ?? null,
    });
    // Recent-baseline context (mirror of the home loop). Same asOf
    // guard — game.date upper bound prevents back-test leakage.
    const awayBaseline = bundle.baseline;
    const awayDefenderEffect = bundle.defenderEffects.single;
    const awayScenario = bundle.scenario;
    const awayScenarioApplied = applyScenarioBaselineToProjections(
      allStats,
      awayScenario,
      awayDefenderEffect?.defenderName ?? null,
      outNamesById,
      awayOutForCorrelation,
      awayDefenderEffect?.preferredDefenderUnavailable,
    );
    if (!awayScenarioApplied) {
      // Reuse the pre-loaded ridge effects (cold-start gate above).
      const awayEffects = awayRidgeEffects;
      await enrichNamesForEffects(awayEffects);
      applyTeammateOutEffectsToProjections(
        allStats,
        awayOutForCorrelation,
        awayEffects,
        outNamesById,
        awayBaseline,
      );
      // Symmetric counterpart for the away team — see home block.
      applyTeammateInEffectsToProjections(
        allStats,
        awayOutForCorrelation,
        awayEffects,
        outNamesById,
        awayBaseline,
      );
      // Opponent-presence effects (mirror of home-block) — opposing
      // team for an away player IS the home team.
      const awayOppEffects = bundle.oppEffects;
      const homeActivePlayerIds = homeContext.topContributors
        .filter((tc) => !sittingHome.has(tc.playerId))
        .map((tc) => tc.playerId);
      const homeActiveNames = new Map<string, string>(
        homeContext.topContributors.map((tc) => [tc.playerId, tc.name]),
      );
      applyOpponentPresenceEffectsToProjections(
        allStats,
        homeActivePlayerIds,
        awayOppEffects,
        homeActiveNames,
        awayBaseline,
      );
      // Multi-defender summation (May 2026 v4) — same approach as
      // home block above. See applyMultiDefenderEffectsToProjections
      // for the full methodology.
      const allAwayDefenders = bundle.defenderEffects.all;
      // Multi-defender first IF measured pairs exist; otherwise fall back
      // to single-defender + position-fallback. Same gate as home block
      // — no double-fallback because multi has already mutated sp.mid
      // for threes/assists. See home block comment for the trade-off.
      const aDef = allAwayDefenders.length > 0
        ? applyMultiDefenderEffectsToProjections(allStats, allAwayDefenders, awayBaseline)
        : applyDefenderEffectToProjections(allStats, awayDefenderEffect, awayBaseline);
      if (aDef !== 0) awayDefenderPointsDeltas.push(aDef);
    }
    // Consensus alignment — same as home loop.
    applyConsensusProjectionFactor(allStats, consensusByPlayerStat.get(c.playerId));
    applyExposureScalingToInlineFactors(
      allStats,
      awayBaseline,
      homeContext.teamId,
      false /* projectingHome */,
    );
    // Mirror of the home-loop new-factor emission.
    {
      const injuryReturn = bundle.injuryReturn;
      // Dedup vs the shorter-window vs-opponent factor is baked into
      // the bundle load — see loadContributorBundle.
      const careerVs = bundle.careerVs;
      const foulTrouble = bundle.foulTrouble;
      applyContextFactorsToProjections(
        allStats,
        awayBaseline,
        {
          schedule: awaySchedule,
          refereeCrew,
          injuryReturn,
          opponentDefRatingDelta: awayOppDefDelta,
          opponentTeamId: homeContext.teamId,
          paceSurplus:
            (homeContext.advanced?.season?.pace ?? 0) >= 100 &&
            (awayContext.advanced?.season?.pace ?? 0) >= 100,
          careerVsOpponentDelta: careerVs,
          foulTroubleHistory: foulTrouble,
          // Tier-1 #1: AWAY perspective — signed margin negated so
          // "favored" means this player's team (away) is favored.
          projectedAbsMargin: Math.abs(projection.impliedMargin),
          projectedSignedMargin: -projection.impliedMargin,
          isPlayoffGame,
        },
        c,
      );
    }
    // CUMULATIVE CAP — bound net delta to ±N% of baseline AFTER all
    // factor passes. See clampCumulativeFactorDeltas for rationale;
    // catches correlated-stack overshoots that individual per-factor
    // caps miss (e.g. Oubre 10.6 baseline → 3.4 mid via 5 negatives).
    clampCumulativeFactorDeltas(allStats);
    clampNonNegativeProjections(allStats);
    // M3: re-reconcile PRA after clamps so the displayed PRA equals
    // the displayed sum of components (the in-function recomposition
    // ran BEFORE these clamps could drift them apart).
    reconcilePraToComponents(allStats);
    attachBookLines(
      allStats,
      c.name,
      propLineIndex,
      previousBookLines,
      firstCapturedLines,
      tipped,
      c.playerId,
    );
    // Phase 1 market signal: compute multi-book consensus + line
    // movement for each stat now that bookLine and bookLines are
    // attached. Pulls the locked first-capture line from
    // PlayerPropPrediction so movement is measured against the line
    // we'd have actually bet at, not whatever was published 5 min
    // before tip-off. Phase 2 expert-agreement is merged into the
    // same marketSignal block so the frontend has a single place to
    // read all consensus signals from.
    {
      const firstByStat = firstCapturedLines.get(c.playerId);
      const expertByStat = expertAgreementMap.get(c.playerId);
      for (const sp of allStats) {
        const firstLine = firstByStat?.get(sp.stat) ?? null;
        if (firstLine) {
          sp.firstBookLine = {
            value: firstLine.value,
            book: firstLine.book,
            capturedAt: firstLine.capturedAt.toISOString(),
          };
        }
        const market = computeMarketSignal(
          sp.bookLines,
          sp.bookLine?.value ?? null,
          firstLine,
          sp.mid,
        );
        const expert = agreementForLeaning(
          expertByStat?.get(sp.stat),
          sp.leaning,
        );
        if (market) {
          market.expertAgree = expert?.agreeCount;
          market.expertDisagree = expert?.disagreeCount;
          market.expertTopRationale = expert?.topRationale ?? null;
        }
        sp.marketSignal = market;
      }
    }
    const points = allStats[0];
    playerProjections.push({
      playerId: c.playerId,
      name: c.name,
      headshotUrl: c.headshotUrl,
      team: "away",
      teamAbbr: awayTeamAbbr,
      recentPpg: c.baselinePpg,
      baselinePpg: c.baselinePpg,
      ppgSeason: c.ppgSeason,
      ppgLast10: c.ppgLast10,
      ppgLast7: c.ppgLast7,
      ppgLast5: c.ppgLast5,
      ppgLast3: c.ppgLast3,
      primaryZone: c.primaryZone,
      primaryZoneShare: c.primaryZoneShare,
      low: points.low,
      mid: points.mid,
      high: points.high,
      leaning: points.leaning,
      rationaleSummary: points.factors.length
        ? points.factors.map((f) => `${f.label} ${f.delta >= 0 ? "+" : ""}${f.delta.toFixed(1)}`).join("; ")
        : `baseline ${points.baseline.toFixed(1)}`,
      projectionVersion: PLAYER_PROJECTION_VERSION,
      factors: points.factors,
      projections: allStats,
      usageBoost: usage,
    });
  }

  // Snapshot every (player, stat) projection into PlayerPropPrediction
  // ─── T1.8: Defender-vs-star margin aggregation ─────────────────────
  // Sum the points-stat defender deltas across the top-3 contributors
  // per team. The asymmetry feeds into team-level margin: when home
  // defenders limit away stars MORE than away defenders limit home
  // stars, margin shifts toward home.
  //
  // We use top-3 (sorted by absolute delta magnitude) so a single
  // backup whose defender effect happens to fire doesn't dominate
  // the aggregate — only the most-impactful matchup pairs matter.
  const homeTop3Sum = homeDefenderPointsDeltas
    .sort((a, b) => Math.abs(b) - Math.abs(a))
    .slice(0, 3)
    .reduce((s, x) => s + x, 0);
  const awayTop3Sum = awayDefenderPointsDeltas
    .sort((a, b) => Math.abs(b) - Math.abs(a))
    .slice(0, 3)
    .reduce((s, x) => s + x, 0);
  // Margin shift = home_delta - away_delta. If home stars get
  // suppressed by 4 (homeTop3Sum = -4) and away stars suppressed by 1
  // (awayTop3Sum = -1), shift = -4 - (-1) = -3 (margin moves toward
  // away). Cap ±3 pts.
  const defenderMarginShift = Math.max(-3, Math.min(3, homeTop3Sum - awayTop3Sum));
  if (Math.abs(defenderMarginShift) >= 0.5) {
    projection.impliedMargin = round(projection.impliedMargin + defenderMarginShift, 1);
    // No explicit winProb shift — final winProb reconciled to margin
    // via logistic at end of chain.
    projection.notes.push(
      `Defender-vs-star margin shift: home stars net ${homeTop3Sum >= 0 ? "+" : ""}${homeTop3Sum.toFixed(1)} vs away defenders, away stars net ${awayTop3Sum >= 0 ? "+" : ""}${awayTop3Sum.toFixed(1)} vs home defenders → margin ${defenderMarginShift >= 0 ? "+" : ""}${defenderMarginShift.toFixed(1)}.`,
    );
  }

  // ─── Final winProb reconciliation against final margin ────────────
  // All margin adjustments are now applied. Reconcile winProb to be
  // INTERNALLY CONSISTENT with the final margin via the same logistic
  // the prediction formula uses (divisor 5.8). Then layer:
  //   - Calibration's blend-toward-0.5 (winProbBlend, captures
  //     historical model under/over-confidence)
  //   - Calibration's homeWinProbAdjust (home-court bias correction)
  //   - explicitWinProbShifts (variance-regime adjustments from
  //     series Game-7 shrink, TZ-shift fatigue, etc — small, not
  //     describable by margin alone)
  //   - Closing-line blend: weighted blend toward book's implied prob
  //
  // Why this matters: previously each margin-shifting step had its
  // own (often missing or hardcoded) winProb update, leading to
  // drift — e.g. BOS-PHI Game 7 ended up with margin +0.3 but
  // winProb 78.9% because H2H MC's margin shift never propagated
  // to winProb. Now winProb is always coupled to final margin.
  const marginImpliedWP = 1 / (1 + Math.exp(-projection.impliedMargin / 5.8));
  // Apply calibration's blend-toward-0.5 to the margin-implied prob.
  // This preserves the calibrated under/over-confidence correction
  // (winProbBlend learned from Brier-residual analysis).
  const blendedWP =
    marginImpliedWP * (1 - corrections.winProbBlend) +
    0.5 * corrections.winProbBlend;
  let reconciledWP = blendedWP + corrections.homeWinProbAdjust;
  // Sign-consistency for explicit shifts. The explicit shifts (Game 7
  // variance shrink, TZ-shift fatigue, etc) are mostly toward 0.5 in
  // intent, but they're written as ADDITIVE (e.g. -0.05). When the
  // margin-implied winProb is already near 0.5, an additive -0.05
  // would flip the winProb past 0.5 to the opposite side of the
  // margin sign — which is exactly the BOS-PHI Game 7 inconsistency
  // the user flagged ("margin says BOS +0.3 but winProb 47%? if
  // confident shouldn't margin be larger?"). Solution: clamp so the
  // explicit shift can't push winProb past 0.5 to the wrong side of
  // margin sign — use 80% of the distance-to-0.5 as the max absolute
  // shift in the toward-0.5 direction.
  const homeFavored = projection.impliedMargin > 0;
  const explicitTowardOpponent =
    (homeFavored && explicitWinProbShifts < 0) ||
    (!homeFavored && explicitWinProbShifts > 0);
  if (explicitTowardOpponent && Math.abs(projection.impliedMargin) < 5) {
    // Tight game — cap the toward-50% shift so it stays on the same
    // side of 0.5 as margin sign.
    const distanceTo50 = Math.abs(reconciledWP - 0.5);
    const capped =
      Math.sign(explicitWinProbShifts) *
      Math.min(Math.abs(explicitWinProbShifts), distanceTo50 * 0.8);
    reconciledWP += capped;
  } else {
    // Either tight winProb shift or a comfortable margin lead — apply
    // additively as designed.
    reconciledWP += explicitWinProbShifts;
  }
  // Closing-line blend (only when book line was captured). Pulls
  // toward book's independent estimate.
  if (closingLineBookWinProb != null && closingLineWinProbWeight > 0) {
    reconciledWP =
      reconciledWP * (1 - closingLineWinProbWeight) +
      closingLineBookWinProb * closingLineWinProbWeight;
  }
  projection.homeWinProb = Math.max(0.02, Math.min(0.98, reconciledWP));

  // Persist the FULLY-RECONCILED projection — every mutation has now
  // landed on `projection.*`. Best-bets reads `calibratedTotal/Margin/
  // WinProb` from this row, so they must reflect the same numbers the
  // matchup page shows. `predictedTotal` (raw pre-calibration) is
  // preserved via the spread for the calibrator's residual fit.
  // Lock-in semantics: recordPrediction itself dedupes — re-runs of
  // analyze never overwrite a reconciled row, keeping the back-test
  // sample leak-free even if projection math drifts later.
  const calibratedFinal = {
    ...calibrated,
    calibratedTotal: projection.impliedTotal,
    calibratedHomeMargin: projection.impliedMargin,
    calibratedHomeWinProb: projection.homeWinProb,
  };
  await recordPrediction(
    prisma,
    gameId,
    calibratedFinal,
    capturedLine,
    predictionContext,
  ).catch((err) => {
    // eslint-disable-next-line no-console
    console.warn("recordPrediction failed:", (err as Error).message);
  });

  // Now that all team-level adjustments are final, build the model
  // projection summary the frontend renders.
  const modelProjection = buildModelProjectionSummary(
    projection,
    game.homeTeam.name,
    game.awayTeam.name,
  );

  // so the reconciliation cron can grade them against actuals once
  // the game finishes. Frozen at first write — re-running analyze
  // never overwrites a row, which keeps the bias-correction sample
  // leak-free even if the projection math drifts later. Best-effort:
  // a write failure here doesn't fail the analysis (we still want
  // the user to see today's projections even if the flywheel hiccups).
  const propSnapshots: PlayerPropPredictionInput[] = [];
  const playerPositionById = new Map<string, string | null>();
  for (const c of homeContext.topContributors) playerPositionById.set(c.playerId, c.position);
  for (const c of awayContext.topContributors) playerPositionById.set(c.playerId, c.position);
  const playerMpgById = new Map<string, number>();
  for (const c of homeContext.topContributors) playerMpgById.set(c.playerId, c.minutesPerGame);
  for (const c of awayContext.topContributors) playerMpgById.set(c.playerId, c.minutesPerGame);

  // Tier-1 (May 2026, MOST IMPACTFUL of the audit): multi-book median
  // as a SOFT ANCHOR on `sp.mid`. Sportsbook closing/median lines beat
  // virtually every public NBA player-prop model on Brier — closers
  // hit ~54% on side selection vs a typical projection at ~51%. The
  // model is captured separately as `rawMid` so users still see the
  // unblended model edge (`rawMid - bookLine`); the displayed `mid`
  // is the calibrated point estimate.
  //
  // Critical design decisions:
  // - Weight 15% (NOT 30% like totals). Player props are higher-
  //   variance and the model's edge on injury / role-change reads is
  //   real; over-blending flattens those edges.
  // - Anchor on `marketSignal.medianLine` (median across captured
  //   books), not `sp.bookLine.value` (single-book best). Median is
  //   sharper than any one book.
  // - Apply mid/low/high consistently so the band stays coherent.
  // - Only blend when at least 2 books reported a line (consensus≥2).
  //   Single-book lines can be wildly off (e.g., DK posting a stale
  //   number) and would inject noise.
  // - Skip when bookLine matches the player's exact baseline by
  //   coincidence — the SCENARIO_DELTA_MAX_PCT is tested against
  //   `baseline` already; the median anchor should not stack on
  //   top of an already-large scenario delta. Cap the absolute
  //   shift at 12% of the unblended mid as a safety rail.
  const MEDIAN_ANCHOR_WEIGHT = 0.15;
  for (const pp of playerProjections) {
    for (const sp of pp.projections) {
      const median = sp.marketSignal?.medianLine;
      // Use total book count (NOT booksAtConsensus). booksAtConsensus
      // counts books WITHIN ±0.5 of the median — high in tight
      // markets but low when there's real disagreement (which is
      // when we MOST want the median anchor to stabilize the model).
      const bookCount = sp.marketSignal?.bookCount ?? 0;
      if (median == null || !Number.isFinite(median) || median <= 0) continue;
      if (bookCount < 2) continue;
      const rawMid = sp.mid;
      const blended = rawMid * (1 - MEDIAN_ANCHOR_WEIGHT) + median * MEDIAN_ANCHOR_WEIGHT;
      // Safety cap: never let the anchor pull more than 12% of rawMid.
      const shift = blended - rawMid;
      const maxShift = Math.abs(rawMid) * 0.12;
      const cappedShift = Math.max(-maxShift, Math.min(maxShift, shift));
      if (Math.abs(cappedShift) < 0.05) continue;
      sp.rawMid = round(rawMid, 1);
      sp.mid = round(rawMid + cappedShift, 1);
      sp.low = round(sp.low + cappedShift, 1);
      sp.high = round(sp.high + cappedShift, 1);
      sp.factors.push({
        label: "Market median anchor",
        delta: round(cappedShift, 2),
        detail: `Multi-book median ${median.toFixed(1)} across ${bookCount} books; blended at ${(MEDIAN_ANCHOR_WEIGHT * 100).toFixed(0)}% weight (model rawMid ${rawMid.toFixed(1)} → ${(rawMid + cappedShift).toFixed(1)}).`,
      });
    }
  }

  // FINAL LEAN RECONCILIATION — recompute `sp.leaning` against the
  // ACTUAL book line, not the upstream baseline-vs-totalDelta heuristic.
  // Audit (May 2026) found 16.8% of last-21d picks had `mid` on the
  // OPPOSITE side of the book line from `leaning` — a pure logic
  // contradiction that guaranteed losses. Root cause: lean was computed
  // once inside projectGenericStat / projectPlayerScoring against the
  // recent baseline, then NEVER recomputed even though scenario
  // baseline, defender effects, teammate-out effects, schedule context,
  // and exposure-scaled cumulative-clamp passes all subsequently
  // mutated `sp.mid`. A scenario delta of -5 PPG can flip the mid to
  // the opposite side of the line while leaving leaning="over" in
  // place. We now read the FINAL mid against the captured bookLine
  // and re-emit lean with stat-aware thresholds. Falls back to the
  // upstream lean only when bookLine is missing (cold-start, lines
  // not yet released).
  for (const pp of playerProjections) {
    for (const sp of pp.projections) {
      const bookLineValue = sp.bookLine?.value ?? null;
      if (bookLineValue == null) continue;
      const edge = sp.mid - bookLineValue;
      // Threes get a tighter floor — book lines are integer-ish (4.5,
      // 2.5) and a 0.5 differential on a 2-make line is a real edge.
      const threshold = sp.stat === "threes" ? 0.25 : 0.5;
      const newLean: "over" | "under" | "neutral" =
        edge > threshold ? "over" : edge < -threshold ? "under" : "neutral";
      sp.leaning = newLean;
    }
  }

  // Reuse the archetype map computed at the top of the analyze pass
  // (see archetypeByPlayer above) so the propSnapshot tags match
  // exactly what was used for projection-time calibration resolution.
  for (const pp of playerProjections) {
    const archetype = archetypeByPlayer.get(pp.playerId) ?? null;
    for (const sp of pp.projections) {
      propSnapshots.push({
        playerId: pp.playerId,
        stat: sp.stat,
        predictedLow: sp.low,
        predictedMid: sp.mid,
        predictedHigh: sp.high,
        baseline: sp.baseline,
        leaning: sp.leaning,
        bookLine: sp.bookLine?.value ?? null,
        bookLineSource: sp.bookLine?.book ?? null,
        factors: sp.factors.map((f) => ({ label: f.label, delta: f.delta })),
        position: playerPositionById.get(pp.playerId) ?? null,
        minutesPerGame: playerMpgById.get(pp.playerId) ?? 0,
        archetype,
      });
    }
  }
  await recordPlayerPropPredictions(prisma, gameId, propSnapshots).catch((err) => {
    // eslint-disable-next-line no-console
    console.warn("recordPlayerPropPredictions failed:", (err as Error).message);
  });

  return {
    gameId,
    homeTeamId: game.homeTeamId,
    awayTeamId: game.awayTeamId,
    homeTendencies,
    awayTendencies,
    homeVsAwayMismatches,
    awayVsHomeMismatches,
    homeMismatchScore,
    awayMismatchScore,
    injuryAdjustedNotes: injuryNotes || undefined,
    summary,
    playerProjections,
    modelProjection,
    generatedBy,
    model,
  };
}

async function computeTendencies(
  prisma: PrismaClient,
  teamId: string,
  teamName: string,
  sinceDays = 60,
): Promise<TeamTendencies> {
  const since = new Date();
  since.setDate(since.getDate() - sinceDays);

  // Offense: shots WHERE this team attempted them
  const offShots = await prisma.shot.findMany({
    where: { teamId, game: { date: { gte: since } } },
    select: { shotZone: true, made: true, shotType: true },
  });
  const offense = aggregateByZone(offShots);

  // Defense: shots in this team's games attempted by the opposing team
  const defShots = await prisma.shot.findMany({
    where: {
      teamId: { not: teamId },
      game: {
        OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
        date: { gte: since },
      },
    },
    select: { shotZone: true, made: true, shotType: true },
  });
  const defense = aggregateByZone(defShots);

  const sampleGames = new Set(
    (
      await prisma.game.findMany({
        where: {
          OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
          date: { gte: since },
          homeScore: { not: null },
        },
        select: { id: true },
      })
    ).map((g) => g.id),
  ).size;

  return { teamId, teamName, offense, defense, sampleGames };
}

function aggregateByZone(shots: { shotZone: string | null; made: boolean; shotType: string }[]): ZoneTendency[] {
  const byZone = new Map<string, { attempts: number; made: number; threes: number }>();
  for (const s of shots) {
    const z = s.shotZone ?? "Unknown";
    const bucket = byZone.get(z) ?? { attempts: 0, made: 0, threes: 0 };
    bucket.attempts++;
    if (s.made) bucket.made++;
    if (s.shotType?.toLowerCase().includes("3")) bucket.threes++;
    byZone.set(z, bucket);
  }
  const total = Array.from(byZone.values()).reduce((s, v) => s + v.attempts, 0) || 1;
  const out: ZoneTendency[] = [];
  for (const [zone, v] of byZone) {
    const fgPct = v.attempts ? v.made / v.attempts : 0;
    // ePts: 3 points for 3-heavy zones, else 2
    const threeShare = v.attempts ? v.threes / v.attempts : 0;
    const pointValue = 2 + threeShare; // 2 for 2pt, 3 for 3pt (blended)
    out.push({
      zone,
      attempts: v.attempts,
      made: v.made,
      fgPct: round(fgPct, 3),
      ePts: round(fgPct * pointValue, 3),
      share: round(v.attempts / total, 3),
    });
  }
  return out.sort((a, b) => b.share - a.share);
}

function computeMismatches(offense: ZoneTendency[], defense: ZoneTendency[]): MatchupMismatch[] {
  const defByZone = new Map(defense.map((d) => [d.zone, d]));
  const mismatches: MatchupMismatch[] = [];
  for (const o of offense) {
    const d = defByZone.get(o.zone);
    if (!d || o.attempts < 10 || d.attempts < 10) continue;
    // score = offensive share × defensive ePts allowed, scaled
    const score = o.share * d.ePts;
    mismatches.push({
      zone: o.zone,
      offenseShare: o.share,
      defenseAllowedEPts: d.ePts,
      score: round(score, 4),
    });
  }
  return mismatches.sort((a, b) => b.score - a.score);
}

// Rich deterministic fallback — produces the same seven-section markdown
// structure as Claude, using only the data we compute locally. Not as fluid
// as an LLM, but it surfaces every number the reader cares about: projected
// margin + total vs. league average, per-player scoring ranges vs. recent
// PPG, quantified injury impact, mismatch callouts, and a glossary. Used
// whenever Claude is unavailable (no API key, no credits, API error).

interface RichTemplateInput {
  homeName: string;
  awayName: string;
  homeTendencies: TeamTendencies;
  awayTendencies: TeamTendencies;
  homeContext: TeamContext;
  awayContext: TeamContext;
  homeVsAwayMismatches: MatchupMismatch[];
  awayVsHomeMismatches: MatchupMismatch[];
  projection: ReturnType<typeof computeProjection>;
  headToHead: Awaited<ReturnType<typeof computeHeadToHead>>;
  homeInj: Array<{ name: string; status: string; expectedReturn: string | null; impactValue: number | null }>;
  awayInj: Array<{ name: string; status: string; expectedReturn: string | null; impactValue: number | null }>;
  homeContribProjections: Array<{
    contrib: TeamContext["topContributors"][number];
    projection: ReturnType<typeof projectPlayerScoring>;
  }>;
  awayContribProjections: Array<{
    contrib: TeamContext["topContributors"][number];
    projection: ReturnType<typeof projectPlayerScoring>;
  }>;
}

function richTemplateSummary(i: RichTemplateInput): string {
  const {
    homeName, awayName, homeTendencies, awayTendencies,
    homeContext, awayContext, homeVsAwayMismatches, awayVsHomeMismatches,
    projection, headToHead, homeInj, awayInj,
    homeContribProjections, awayContribProjections,
  } = i;

  if (homeTendencies.offense.length === 0 && awayTendencies.offense.length === 0) {
    return `No shot data available for ${homeName} vs ${awayName}. ELO-based projection: ${homeName} ${Math.round(projection.homeWinProb * 100)}% to win.`;
  }

  const LEAGUE_AVG_TOTAL = 226;
  const LEAGUE_AVG_PACE = 88;
  const LEAGUE_AVG_PPG = 114;

  // ---- Bottom Line ---------------------------------------------------------
  const margin = projection.impliedMargin;
  const total = projection.impliedTotal;
  const absMargin = Math.abs(margin);
  const favorite = margin > 0 ? homeName : awayName;
  const dog = margin > 0 ? awayName : homeName;
  const marginLow = Math.max(0, Math.round(absMargin - 2));
  const marginHigh = Math.round(absMargin + 2);
  const totalLow = Math.round(total - 4);
  const totalHigh = Math.round(total + 4);
  const totalVsAvg = total - LEAGUE_AVG_TOTAL;
  const totalDescriptor =
    totalVsAvg > 4 ? `high-scoring (${Math.round(totalVsAvg)} above the ~${LEAGUE_AVG_TOTAL} league average)`
    : totalVsAvg < -4 ? `low-scoring (${Math.round(-totalVsAvg)} below the ~${LEAGUE_AVG_TOTAL} league average)`
    : `about league average (~${LEAGUE_AVG_TOTAL})`;
  const marginDescriptor =
    absMargin < 3 ? "coin-flip game"
    : absMargin < 6 ? "single-digit game"
    : absMargin < 10 ? "comfortable but not blowout edge"
    : "comfortable double-digit favorite";
  // Win probability is always reported for the FAVORITE — never say a team
  // is favored at <50%, which would be mathematically incoherent.
  const homeWinProbPct = Math.round(projection.homeWinProb * 100);
  const favWinProbPct = margin > 0 ? homeWinProbPct : 100 - homeWinProbPct;
  const bottomLine = [
    `The model favors ${favorite} by ${marginLow}-${marginHigh} points (${favWinProbPct}% win probability), with a projected total in the ${totalLow}-${totalHigh} range.`,
    `That's a ${marginDescriptor} with a ${totalDescriptor}.`,
    projection.notes.length > 0 ? projection.notes.join(" ") : "",
  ].filter(Boolean).join(" ");

  // ---- Game Script ---------------------------------------------------------
  const homePace = homeContext.pace.shotsPerGame;
  const awayPace = awayContext.pace.shotsPerGame;
  const avgPace = homePace && awayPace ? (homePace + awayPace) / 2 : homePace || awayPace || LEAGUE_AVG_PACE;
  const paceDescriptor =
    avgPace > LEAGUE_AVG_PACE + 3 ? `fast (${avgPace.toFixed(1)} shots/game combined, league avg ~${LEAGUE_AVG_PACE})`
    : avgPace < LEAGUE_AVG_PACE - 3 ? `slow (${avgPace.toFixed(1)} shots/game, below the ~${LEAGUE_AVG_PACE} league average)`
    : `near league-average pace (~${LEAGUE_AVG_PACE} shots/game)`;
  const homeTopZone = homeTendencies.offense[0];
  const awayTopZone = awayTendencies.offense[0];
  const homeScore = homeContext.scoring.avgPointsFor;
  const awayScore = awayContext.scoring.avgPointsFor;
  const scoreCompare = homeScore && awayScore
    ? `${homeName} averages ${homeScore.toFixed(1)} PPG vs ${awayName}'s ${awayScore.toFixed(1)} (league avg ${LEAGUE_AVG_PPG})`
    : "";
  const gameScript = [
    `Expected pace is ${paceDescriptor}.`,
    scoreCompare ? `${scoreCompare}.` : "",
    homeTopZone ? `${homeName} lives at the ${homeTopZone.zone} (${Math.round(homeTopZone.share * 100)}% of their shots, ${homeTopZone.ePts.toFixed(2)} ePts);` : "",
    awayTopZone ? `${awayName} prefers the ${awayTopZone.zone} (${Math.round(awayTopZone.share * 100)}% of shots, ${awayTopZone.ePts.toFixed(2)} ePts).` : "",
    totalVsAvg > 0 ? "The above-average total is driven mostly by offensive efficiency in those primary zones." :
    totalVsAvg < 0 ? "The below-average total reflects cooler offensive efficiency and/or slower pace." : "",
  ].filter(Boolean).join(" ");

  // ---- Key Matchup ---------------------------------------------------------
  const topHome = homeVsAwayMismatches[0];
  const topAway = awayVsHomeMismatches[0];
  const describeMismatch = (m: MatchupMismatch | undefined, attacker: string, defender: string): string => {
    if (!m) return "";
    const pct = Math.round(m.offenseShare * 100);
    const epts = m.defenseAllowedEPts.toFixed(2);
    const leaky = m.defenseAllowedEPts > 1.15 ? "leaky" : m.defenseAllowedEPts < 0.95 ? "stingy" : "average";
    return `${attacker} takes ${pct}% of their shots from ${m.zone}, where ${defender} is ${leaky} (${epts} points allowed per shot — league avg is 1.05).`;
  };
  const keyMatchup = [
    describeMismatch(topHome, homeName, awayName),
    describeMismatch(topAway, awayName, homeName),
    topHome && topAway && Math.abs(topHome.score - topAway.score) < 0.05
      ? "Both sides have comparable schematic edges — whichever offense executes better in their spots should tilt the game."
      : topHome && topAway && topHome.score > topAway.score
      ? `The ${homeName} edge is the bigger lever here.`
      : topHome && topAway
      ? `The ${awayName} edge is the bigger lever here.`
      : "",
  ].filter(Boolean).join(" ");

  // ---- Injury Impact -------------------------------------------------------
  const formatInjList = (teamName: string, list: typeof homeInj): string => {
    if (list.length === 0) return "";
    const totalDrain = list.reduce((sum, p) => {
      if (!p.impactValue) return sum;
      const w = p.status === "out" ? 1 : p.status === "doubtful" ? 0.5 : p.status === "questionable" ? 0.25 : 0.1;
      return sum + w * p.impactValue;
    }, 0);
    const parts = list.slice(0, 4).map((p) => {
      const ret = p.expectedReturn ? ` (${p.expectedReturn})` : "";
      const impact = p.impactValue != null ? `, impact ${p.impactValue.toFixed(0)}` : "";
      return `${p.name} — ${p.status}${impact}${ret}`;
    });
    const swing = totalDrain > 0 ? ` — collectively tilts the model ~${(totalDrain / 28).toFixed(1)} points against ${teamName}` : "";
    return `${teamName}: ${parts.join("; ")}${swing}.`;
  };
  const injuryImpact = [formatInjList(homeName, homeInj), formatInjList(awayName, awayInj)].filter(Boolean).join("\n\n");
  const injuryImpactFinal = injuryImpact || "No significant injuries reported on either side.";

  // ---- Players to Watch ----------------------------------------------------
  const describeProjection = (
    entry: { contrib: TeamContext["topContributors"][number]; projection: ReturnType<typeof projectPlayerScoring> },
    teamName: string,
  ): string => {
    const c = entry.contrib;
    const p = entry.projection;
    const lean = p.leaning === "over" ? "leaning high" : p.leaning === "under" ? "leaning low" : "right at baseline";
    const zone = c.primaryZone ? ` (lives at ${c.primaryZone}, ${Math.round(c.primaryZoneShare * 100)}% of his shots)` : "";
    return `**${c.name}** (${teamName}) — recent ${c.roughPpg.toFixed(1)} PPG${zone}; projects ${p.low.toFixed(1)}-${p.high.toFixed(1)} points this game, ${lean}.`;
  };
  const topWatch = [
    ...homeContribProjections.slice(0, 2).map((x) => describeProjection(x, homeName)),
    ...awayContribProjections.slice(0, 2).map((x) => describeProjection(x, awayName)),
  ].filter(Boolean);
  // Put each player on their own line so the frontend renders them as
  // stacked rows rather than one run-on paragraph.
  const playersToWatch = topWatch.length > 0
    ? topWatch.join("\n\n")
    : "Limited recent player data.";

  // ---- Prop Context --------------------------------------------------------
  const totalLean =
    totalVsAvg > 2 ? `Projected total (${total.toFixed(1)}) sits ~${totalVsAvg.toFixed(1)} above the NBA average — leaning over a typical line.`
    : totalVsAvg < -2 ? `Projected total (${total.toFixed(1)}) sits ~${(-totalVsAvg).toFixed(1)} below the NBA average — leaning under a typical line.`
    : `Projected total (${total.toFixed(1)}) is close to the NBA average — no strong lean either way.`;
  const marginLean =
    absMargin < 4 ? `Margin is tight (~${absMargin.toFixed(1)}) — expect a close, possibly coin-flip game.`
    : absMargin < 8 ? `${favorite} is favored by ~${absMargin.toFixed(1)} — a single-digit game is most likely.`
    : `${favorite} projects as a comfortable double-digit winner.`;
  const playerProp = (entry: { contrib: TeamContext["topContributors"][number]; projection: ReturnType<typeof projectPlayerScoring> }): string => {
    const diff = entry.projection.mid - entry.contrib.roughPpg;
    if (Math.abs(diff) < 1) return `${entry.contrib.name} projects right near his ${entry.contrib.roughPpg.toFixed(1)} PPG baseline.`;
    return `${entry.contrib.name} projects ${diff > 0 ? "~" + diff.toFixed(1) + " above" : "~" + Math.abs(diff).toFixed(1) + " below"} his ${entry.contrib.roughPpg.toFixed(1)} PPG baseline (${entry.projection.leaning === "over" ? "over" : entry.projection.leaning === "under" ? "under" : "neutral"} lean).`;
  };
  const propScorers = [
    ...homeContribProjections.slice(0, 2),
    ...awayContribProjections.slice(0, 2),
  ];
  const propContext = [totalLean, marginLean, ...propScorers.map(playerProp)].join(" ");

  // ---- Head-to-head note ---------------------------------------------------
  const h2h = headToHead
    ? `Last ${headToHead.games} meetings: ${headToHead.homeWins}-${headToHead.awayWins} for ${homeName}, averaging ${headToHead.avgTotal.toFixed(1)} total points and a ${headToHead.avgMargin >= 0 ? homeName : awayName} margin of ~${Math.abs(headToHead.avgMargin).toFixed(1)}.`
    : "";

  // ---- What The Numbers Mean ----------------------------------------------
  const glossary =
    "**ELO** is a team strength rating where 1500 is league-average; a ~100-point gap implies roughly a 3-point edge per game. " +
    "**ePts** (expected points per shot) averages ~1.05 league-wide — above 1.15 is elite, below 0.95 is weak. " +
    "**share** is the percentage of a team's shot attempts from a given zone. " +
    "**impact** is an ELO-scale player rating; divide by 25 to see roughly how many points an injured player removes from the model.";

  // bottomLine value is intentionally not emitted — the structured
  // ModelProjectionSummary in the API response renders the same numbers
  // (favored team, margin range, total range, win prob) in a dedicated
  // header above the prose, so adding a "Bottom Line" section here just
  // duplicated copy on every game card.
  void bottomLine;

  return [
    "## Game Script", gameScript,
    "## Key Matchup", keyMatchup || "Mismatch data is limited for this matchup.",
    "## Injury Impact", injuryImpactFinal,
    "## Players to Watch", playersToWatch,
    "## Prop Context", propContext,
    h2h ? `## Head-to-Head\n${h2h}\n` : "",
    "## What The Numbers Mean", glossary,
  ].filter(Boolean).join("\n\n");
}

function buildModelProjectionSummary(
  projection: ReturnType<typeof computeProjection>,
  homeName: string,
  awayName: string,
): ModelProjectionSummary {
  const favorite = projection.impliedMargin >= 0 ? "home" : "away";
  const favoriteName = favorite === "home" ? homeName : awayName;
  const favoriteWinProb =
    favorite === "home" ? projection.homeWinProb : 1 - projection.homeWinProb;
  const marginAbs = Math.abs(projection.impliedMargin);
  return {
    favoredTeam: favorite,
    favoriteName,
    homeWinProb: round(projection.homeWinProb, 3),
    favoriteWinProb: round(favoriteWinProb, 3),
    impliedMargin: round(projection.impliedMargin, 1),
    impliedTotal: round(projection.impliedTotal, 1),
    marginRange: {
      low: Math.max(0, Math.round(marginAbs - 2)),
      high: Math.round(marginAbs + 2),
    },
    totalRange: {
      low: Math.round(projection.impliedTotal - 4),
      high: Math.round(projection.impliedTotal + 4),
    },
    notes: projection.notes,
  };
}

function top<T>(arr: T[], n: number, key?: keyof T): T[] {
  const list = arr.slice();
  if (key) list.sort((a, b) => (Number(b[key]) || 0) - (Number(a[key]) || 0));
  return list.slice(0, n);
}

function round(n: number, d: number): number {
  const m = Math.pow(10, d);
  return Math.round(n * m) / m;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

// Extract the proper "last name" from a full name, skipping generational
// suffixes like Jr., Sr., II, III, IV. Bug surfaced when a teammate-in
// effect for "Larry Nance Jr." rendered as "Teammate returns: Jr." —
// `.split(/\s+/).pop()` returns "Jr." rather than "Nance". This helper
// is now the canonical way to derive a single-token display name from
// a full "First[ Middle ]Last[ Suffix]" string. We skip the trailing
// token when it matches the generational-suffix set, falling through
// to the prior token (or the whole input if it's a single word).
const NAME_SUFFIXES = new Set([
  "Jr.",
  "Jr",
  "Sr.",
  "Sr",
  "II",
  "III",
  "IV",
  "V",
]);
function lastNameOf(fullName: string): string {
  if (!fullName) return fullName;
  const tokens = fullName.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return fullName;
  const last = tokens[tokens.length - 1];
  if (tokens.length >= 2 && NAME_SUFFIXES.has(last)) {
    return tokens[tokens.length - 2];
  }
  return last;
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// Calendar-day difference between two timestamps, evaluated in US/Eastern
// (the natural NBA scheduling timezone). Returns 1 when `end` is the
// calendar day immediately after `start` regardless of clock-time gap.
// Used by rest-day computation so that a Mon 8pm → Wed 6pm sequence
// returns 2 (normal rest) instead of 1 (B2B, the bug it replaces).
function calendarDaysDiffET(start: Date, end: Date): number {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const ymd = (d: Date): string => fmt.format(d);
  const startMidnight = new Date(`${ymd(start)}T00:00:00Z`);
  const endMidnight = new Date(`${ymd(end)}T00:00:00Z`);
  return Math.round((endMidnight.getTime() - startMidnight.getTime()) / 86_400_000);
}

// Standard normal via Box-Muller. Used by the Monte Carlo projection
// path. Deliberately not seeded — game-to-game variance is genuinely
// random, and reproducible tests can mock Math.random when needed.
function gaussianSample(): number {
  let u1 = Math.random();
  while (u1 === 0) u1 = Math.random();
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// Run a Monte Carlo simulation of a single per-game stat, where each factor
// delta carries its own noise (proportional to |delta|) and the baseline
// itself has a stat-dependent inherent variance. Returns the empirical
// mean (final mid), the 15th/85th percentiles (final low/high), and the
// standard deviation. This replaces the deterministic clamp + linear
// variance band with a sampling-based range that accounts for both
// factor uncertainty and game-to-game noise.
function monteCarloRange(opts: {
  baseline: number;
  factorDeltas: number[];
  baselineSigma: number; // stat-dependent inherent game-to-game noise
  factorSigmaWeight?: number; // 0..1 — how uncertain we are about each factor's exact magnitude
  samples?: number;
}): { mid: number; low: number; high: number; std: number } {
  const samples = opts.samples ?? 2000;
  const factorSigmaWeight = opts.factorSigmaWeight ?? 0.4;
  const draws: number[] = new Array(samples);
  for (let i = 0; i < samples; i++) {
    let value = opts.baseline;
    for (const delta of opts.factorDeltas) {
      const sigma = Math.abs(delta) * factorSigmaWeight;
      value += delta + gaussianSample() * sigma;
    }
    value += gaussianSample() * opts.baselineSigma;
    draws[i] = Math.max(0, value);
  }
  draws.sort((a, b) => a - b);
  const mean = draws.reduce((s, v) => s + v, 0) / samples;
  const variance = draws.reduce((s, v) => s + (v - mean) ** 2, 0) / samples;
  return {
    mid: mean,
    low: draws[Math.floor(samples * 0.15)],
    high: draws[Math.floor(samples * 0.85)],
    std: Math.sqrt(variance),
  };
}

// Pull current sportsbook spread/total for a game and normalize the spread
// to the home team's perspective (negative = home is the favorite). Returns
// null if no spread is available (game not on the board, lines API down,
// or no API key configured). We pick whichever book the aggregator returned
// first — for ATS grading we just need *a* real number, not a consensus.
async function captureSportsbookLine(
  gameId: string,
  homeAbbr: string,
  gameDate?: Date,
): Promise<CapturedLine | null> {
  if (gameDate) {
    const LEAK_BUFFER_MS = 30 * 60 * 1000;
    if (Date.now() >= gameDate.getTime() - LEAK_BUFFER_MS) return null;
  }
  try {
    const lines = await getLinesForGame(gameId);
    if (!lines) return null;
    const spread = lines.spread[0];
    const total = lines.total[0];
    if (!spread || spread.line == null) return null;
    // OddsAPI gives us the spread from the perspective of whichever team is
    // listed in the outcome (we kept the favorite side). Normalize to home.
    const homeSpread = spread.team === homeAbbr ? spread.line : -spread.line;
    return {
      homeSpread,
      spreadBook: spread.book,
      total: total?.line ?? undefined,
      totalBook: total?.book,
    };
  } catch {
    // Never fail the analysis on a lines fetch error.
    return null;
  }
}

// Capture player-prop lines (PrizePicks + OddsAPI player props if
// configured) and return a lookup keyed by canonicalized player name +
// stat. Falls back to an empty index if upstream is blocked or not
// configured. The returned shape lets `attachBookLines` snap a captured
// line onto each StatProjection at projection time.
// Per (player, stat) prop-line snapshot. `best` is the single book we
// attach as the primary `bookLine` (highest-priority source: Underdog →
// PrizePicks → others). `all` preserves every book offering for the
// same prop so the multi-book consensus signal can compute median /
// spread / agreement.
type PropLineEntry = {
  best: { value: number; book: string; capturedAt: string };
  all: Array<{ book: string; line: number; oddsAmerican?: number | null }>;
};
type PropLineIndex = Map<string, Map<StatKind, PropLineEntry>>;

async function capturePlayerPropLines(gameId: string): Promise<PropLineIndex> {
  const empty: PropLineIndex = new Map();
  let lines;
  try {
    lines = await getLinesForGame(gameId);
  } catch {
    return empty;
  }
  if (!lines || !lines.playerProps) return empty;
  const MARKET_TO_STAT: Record<string, StatKind> = {
    player_points: "points",
    player_rebounds: "rebounds",
    player_assists: "assists",
    player_threes: "threes",
    player_pra: "pra",
  };
  const idx: PropLineIndex = new Map();
  for (const [, propLines] of Object.entries(lines.playerProps)) {
    for (const l of propLines) {
      // Skip alt lines — we want the standard book number for grading.
      if (l.isAlternate) continue;
      const stat = MARKET_TO_STAT[l.market];
      if (!stat) continue;
      if (typeof l.line !== "number") continue;
      const name = l.playerName;
      if (!name) continue;
      const key = canonName(name);
      const inner =
        idx.get(key) ?? new Map<StatKind, PropLineEntry>();
      const existing = inner.get(stat);
      // Source preference for the captured line: Underdog → PrizePicks →
      // anything else. Underdog is the most reliable free source today, so
      // we lock to it when present and only let PrizePicks fill in gaps.
      const priority: Record<string, number> = {
        Underdog: 3,
        PrizePicks: 2,
      };
      const newPriority = priority[l.book] ?? 1;
      const oldPriority = existing ? (priority[existing.best.book] ?? 1) : 0;
      // Always append to `all` so every book's offering is retained
      // for the multi-book consensus signal. Dedupe within a book
      // (one Underdog line per stat, not multiple alt lines that
      // somehow slipped past the isAlternate filter).
      const all = existing?.all ?? [];
      const dupe = all.find((b) => b.book === l.book);
      if (!dupe) {
        all.push({
          book: l.book,
          line: l.line,
          oddsAmerican: l.oddsAmerican ?? null,
        });
      }
      const best =
        !existing || newPriority > oldPriority
          ? { value: l.line, book: l.book, capturedAt: l.fetchedAt }
          : existing.best;
      inner.set(stat, { best, all });
      idx.set(key, inner);
    }
  }
  return idx;
}

// Mutate the StatProjection array in place, attaching a `bookLine` to
// any stat where we have a captured line for this player. Fresh lines
// from `index` win; if `index` has nothing for a (player, stat),
// `fallback` (previously-saved bookLines from the last analyze pass)
// fills in. This makes bookLine sticky once captured — pre-game lines
// survive through post-tipoff regenerations when Underdog has stopped
// publishing them.
function attachBookLines(
  projections: StatProjection[],
  playerName: string,
  index: PropLineIndex,
  fallback?: PropLineIndex,
  // PREGAME LOCK: per-(player, stat) first-captured book line, sourced
  // from PlayerPropPrediction (which is frozen at first-write). When
  // the game has tipped off, we PREFER this over fresh lines because:
  //   - Sportsbooks publish drifting in-game lines post-tip; a player
  //     with a slow start sees their points line drop from 23.5 to
  //     18.5 mid-game.
  //   - Users place bets PRE-tip and want to see the pregame line they
  //     would have actually bet.
  //   - The grader uses the locked line; the displayed line should
  //     match what gets graded.
  // The `tipped` flag tells us whether to apply the lock. When false
  // (game hasn't tipped), fresh wins as before so users see live
  // pregame line moves.
  pregameLines?: Map<string, Map<StatKind, { value: number; book: string; capturedAt: Date }>>,
  tipped?: boolean,
  playerId?: string,
): void {
  const key = canonName(playerName);
  const fresh = index.get(key);
  const fb = fallback?.get(key);
  const lockedByStat =
    tipped && playerId ? pregameLines?.get(playerId) : undefined;
  if (!fresh && !fb && !lockedByStat) return;
  for (const sp of projections) {
    // ─── Game has tipped ─────────────────────────────────────────────
    // Two cases:
    //   a) We have a pregame snapshot (PlayerPropPrediction row) → use
    //      it. This is the value the user would have actually bet
    //      against pre-tipoff.
    //   b) We DON'T have a pregame snapshot → null out the bookLine
    //      entirely. We deliberately do NOT fall through to fresh in
    //      this case: live in-game lines are misleading (they drift
    //      with player performance and aren't a wagerable target),
    //      and showing them next to model projections confuses the
    //      user. Better to show nothing than wrong data.
    if (tipped) {
      const locked = lockedByStat?.get(sp.stat);
      if (locked) {
        sp.bookLine = {
          value: locked.value,
          book: locked.book,
          capturedAt: locked.capturedAt.toISOString(),
          isPregame: true,
        };
        // Multi-book array: also keep ONLY the fresh entries that
        // were captured pregame. After tipoff, every fresh book line
        // is live drift — strip them so the line-movement signal
        // doesn't compute against a moving target. If we don't have
        // a separate pregame multi-book set captured, just clear.
        sp.bookLines = [];
      } else {
        // No PPP snapshot exists for this (player, stat). Fall back
        // to the `fallback` index — the previously-saved bookLines
        // from the last analyze pass, which IS the pregame value
        // captured at first MA-gen and valid as a reference target
        // for the user's bet. Mirrors the non-tipped path below
        // (line 3157-3163) which uses the same fallback. Strip the
        // multi-book array since post-tipoff drift can't be trusted
        // across books.
        //
        // Bug history: the v1 fix (commit 2520c80) only patched
        // `refreshSavedBookLines` (which mutates an existing cached
        // analysis in place). It did NOT patch THIS path
        // (`attachBookLines`), which builds StatProjection[] from
        // scratch on FRESH regen. With the freeze-bypass bug also
        // shipped in the same wave (version-bump triggered regens
        // for tipped games), every regen on a tipped game wiped
        // bookLines for ~80% of stats here. Both bugs are now
        // fixed: the freeze covers regen-on-tipped, this fall-
        // through covers the case where regen happens anyway
        // (admin ?refresh=1 with a tipped game).
        const fbEntry = fb?.get(sp.stat);
        if (fbEntry) {
          sp.bookLine = {
            ...fbEntry.best,
            isPregame: true,
          };
        }
        sp.bookLines = [];
      }
      continue;
    }
    // ─── Game has NOT tipped — fresh wins as before ──────────────────
    const freshEntry = fresh?.get(sp.stat);
    if (freshEntry) {
      sp.bookLine = {
        ...freshEntry.best,
        isPregame: true, // pre-tip fresh IS the pregame line by definition
      };
      sp.bookLines = freshEntry.all;
      continue;
    }
    const fbEntry = fb?.get(sp.stat);
    if (fbEntry) {
      sp.bookLine = {
        ...fbEntry.best,
        isPregame: true,
      };
      sp.bookLines = fbEntry.all;
    }
  }
}

// Refresh the bookLines on a cached matchup analysis row WITHOUT
// re-running the (expensive) projection math. Hits the live line APIs,
// merges the fresh lines onto the saved playerProjections JSON using
// the same sticky rules attachBookLines uses (fresh wins; previously-
// captured persists when fresh is empty), and writes back if anything
// changed.
//
// Called from /api/games/:id/matchup on cached returns so users see
// the latest book numbers without paying for a full analyze pass on
// every page load.
//
// Returns the updated playerProjections array; the caller can use it
// directly in the response. Best-effort: on any error we leave the
// saved row alone and return whatever was already there.
export async function refreshSavedBookLines(
  prisma: PrismaClient,
  gameId: string,
): Promise<unknown[] | null> {
  const existing = await prisma.matchupAnalysis.findUnique({
    where: { gameId },
    select: { playerProjections: true },
  });
  if (!existing || !Array.isArray(existing.playerProjections)) return null;

  // CRITICAL: don't overwrite stored book lines once the game has
  // tipped off. Sportsbook APIs (PrizePicks, Underdog) push live
  // in-game lines that drift with player performance — a player with
  // a slow start sees their points line drop from 23.5 to 18.5
  // mid-game. If we save that drifted line over the pre-game one,
  // the admin grader scores against the live line and shows false
  // wins/losses. Skip the refresh when the game has started or
  // finished.
  const gameRow = await prisma.game.findUnique({
    where: { id: gameId },
    select: { date: true, homeScore: true },
  });
  const tipped =
    gameRow != null &&
    (gameRow.homeScore != null || gameRow.date.getTime() <= Date.now());
  if (tipped) {
    // Game has tipped — don't fetch fresh live lines. Walk every saved
    // (player, stat) bookLine and either:
    //   (a) Replace with the locked PREGAME first-capture value (from
    //       PlayerPropPrediction) when a snapshot exists for that
    //       (player, stat), OR
    //   (b) NULL IT OUT entirely when no pregame snapshot exists. We
    //       deliberately do NOT keep saved values in case (b) — the
    //       saved value may itself be a drifted live line from a prior
    //       post-tip analyze, and showing live in-game lines next to
    //       model projections confuses the user (the line they see
    //       isn't placeable, and may differ wildly from what was
    //       offered pre-tip).
    // Also clear bookLines[] (multi-book array) when tipped, so the
    // multi-book consensus chart doesn't render live drift values.
    try {
      const pregame = await loadFirstCapturedLines(prisma, gameId);
      const list = existing.playerProjections as Array<{
        playerId?: unknown;
        name?: unknown;
        projections?: Array<{
          stat?: unknown;
          bookLine?: unknown;
          bookLines?: unknown;
        }>;
      }>;
      let mutated = false;
      for (const p of list) {
        const pid = typeof p.playerId === "string" ? p.playerId : null;
        const projs = Array.isArray(p.projections) ? p.projections : [];
        const inner = pid ? pregame.get(pid) : null;
        for (const sp of projs) {
          if (typeof sp.stat !== "string") continue;
          const locked = inner?.get(sp.stat as StatKind) ?? null;
          if (locked) {
            // Case (a): pregame snapshot exists — overlay it.
            const newBL = {
              value: locked.value,
              book: locked.book,
              capturedAt: locked.capturedAt.toISOString(),
              isPregame: true,
            };
            const existing = sp.bookLine as
              | { value?: unknown; book?: unknown; isPregame?: unknown }
              | null
              | undefined;
            if (
              !existing ||
              existing.value !== newBL.value ||
              existing.book !== newBL.book ||
              existing.isPregame !== true
            ) {
              sp.bookLine = newBL;
              mutated = true;
            }
            // Always strip multi-book array post-tipoff — every entry
            // is live drift.
            if (Array.isArray(sp.bookLines) && sp.bookLines.length > 0) {
              sp.bookLines = [];
              mutated = true;
            }
          } else {
            // Case (b): no PPP snapshot for this (player, stat) — but
            // we still have a SAVED bookLine on the projection itself
            // (captured at MA generation, which is pregame). The prior
            // logic NULLED that saved bookLine out post-tipoff, on the
            // theory that without a PPP snapshot the value couldn't be
            // trusted. But that's overcorrected: only ~20% of the
            // typical 69-prop slate gets PPP snapshots (depends on
            // which books were up at MA-gen — Underdog often the only
            // one). Nulling the rest dropped 80% of live-game picks
            // from Best Bets — exactly the user-reported "no picks
            // when games are playing" symptom.
            //
            // Fix (May 2026): keep the saved bookLine (it's the
            // pregame value that was captured for this player at
            // MA-gen time and a valid reference for the user's bet),
            // just strip the multi-book array `sp.bookLines` since
            // post-tipoff drift can't be trusted across books. Picks
            // gate in computeBestBets.ts:342 then sees a valid
            // bookLine.value and the live-game picks survive.
            if (Array.isArray(sp.bookLines) && sp.bookLines.length > 0) {
              sp.bookLines = [];
              mutated = true;
            }
          }
        }
      }
      if (mutated) {
        await prisma.matchupAnalysis
          .update({
            where: { gameId },
            data: { playerProjections: list as unknown as Prisma.InputJsonValue },
          })
          .catch(() => {
            /* best-effort */
          });
      }
    } catch {
      // best-effort — fall through to returning existing as-is
    }
    return existing.playerProjections as unknown[];
  }

  let fresh: PropLineIndex;
  try {
    fresh = await capturePlayerPropLines(gameId);
  } catch {
    return existing.playerProjections as unknown[];
  }

  const list = existing.playerProjections as Array<{
    name?: unknown;
    projections?: Array<{
      stat?: unknown;
      bookLine?: unknown;
      bookLines?: unknown;
    }>;
  }>;
  let changed = false;

  for (const p of list) {
    if (typeof p.name !== "string") continue;
    const inner = fresh.get(canonName(p.name));
    if (!inner) continue; // nothing fresh for this player → keep what we have
    const projs = Array.isArray(p.projections) ? p.projections : [];
    for (const sp of projs) {
      if (typeof sp.stat !== "string") continue;
      const freshEntry = inner.get(sp.stat as StatKind);
      if (!freshEntry) continue;
      // Only treat it as a change when the value or book differs — avoids
      // a no-op write every page load when the line is unchanged.
      const cur = sp.bookLine as
        | { value?: unknown; book?: unknown; capturedAt?: unknown }
        | null
        | undefined;
      if (
        cur &&
        cur.value === freshEntry.best.value &&
        cur.book === freshEntry.best.book
      ) {
        // Even when best didn't change, refresh the multi-book array so
        // a newly-active book (e.g. DK posted a line that wasn't there
        // last refresh) can feed into consensus.
        sp.bookLines = freshEntry.all;
        continue;
      }
      sp.bookLine = freshEntry.best;
      sp.bookLines = freshEntry.all;
      changed = true;
    }
  }

  if (changed) {
    await prisma.matchupAnalysis.update({
      where: { gameId },
      data: { playerProjections: list as unknown as Prisma.InputJsonValue },
    });
  }
  return list as unknown[];
}

// Load the bookLines that were attached on the most recent analyze pass,
// keyed the same way as `capturePlayerPropLines` returns. Cheap — one
// indexed read of the existing matchup_analyses row, then a walk of its
// playerProjections JSON. Returns an empty index when no prior analysis
// exists or the row has no captured lines (cold start).
async function loadPreviousBookLines(
  prisma: PrismaClient,
  gameId: string,
): Promise<PropLineIndex> {
  const idx: PropLineIndex = new Map();
  const existing = await prisma.matchupAnalysis.findUnique({
    where: { gameId },
    select: { playerProjections: true },
  });
  if (!existing) return idx;
  const list = Array.isArray(existing.playerProjections)
    ? (existing.playerProjections as Array<{
        name?: unknown;
        projections?: Array<{
          stat?: unknown;
          bookLine?: unknown;
          bookLines?: unknown;
        }>;
      }>)
    : [];
  for (const p of list) {
    if (typeof p.name !== "string") continue;
    const projs = Array.isArray(p.projections) ? p.projections : [];
    const inner = new Map<StatKind, PropLineEntry>();
    for (const sp of projs) {
      if (typeof sp.stat !== "string") continue;
      const bl = sp.bookLine;
      if (
        !bl ||
        typeof bl !== "object" ||
        typeof (bl as { value?: unknown }).value !== "number" ||
        typeof (bl as { book?: unknown }).book !== "string"
      ) {
        continue;
      }
      const blo = bl as { value: number; book: string; capturedAt?: unknown };
      const best = {
        value: blo.value,
        book: blo.book,
        capturedAt:
          typeof blo.capturedAt === "string" ? blo.capturedAt : new Date().toISOString(),
      };
      // Reconstruct the per-book array if it was saved on the prior
      // analysis pass; otherwise fall back to a single-entry array
      // built from `best` so older saved rows keep working.
      const bls = sp.bookLines;
      const all =
        Array.isArray(bls)
          ? (bls as Array<{ book?: unknown; line?: unknown; oddsAmerican?: unknown }>)
              .filter(
                (b): b is { book: string; line: number; oddsAmerican?: number | null } =>
                  typeof b?.book === "string" && typeof b?.line === "number",
              )
              .map((b) => ({
                book: b.book,
                line: b.line,
                oddsAmerican: typeof b.oddsAmerican === "number" ? b.oddsAmerican : null,
              }))
          : [{ book: best.book, line: best.value, oddsAmerican: null }];
      inner.set(sp.stat as StatKind, { best, all });
    }
    if (inner.size > 0) idx.set(canonName(p.name), inner);
  }
  return idx;
}

// Load the FIRST-captured book line for every prop in this game, keyed
// by playerId → stat → line. PlayerPropPrediction is idempotent on
// (gameId, playerId, stat) — only the first writer wins — so this row
// IS the locked-pre-tipoff line, exactly what we need to detect line
// movement (e.g. "20.5 → 21.5 since the line was first published").
//
// Returns an empty map on cold start; caller falls back to no movement
// signal in that case.
async function loadFirstCapturedLines(
  prisma: PrismaClient,
  gameId: string,
): Promise<Map<string, Map<StatKind, { value: number; book: string; capturedAt: Date }>>> {
  const out = new Map<string, Map<StatKind, { value: number; book: string; capturedAt: Date }>>();
  // Strict pregame filter: only count snapshots where predictedAt is
  // BEFORE the game's tipoff time. PlayerPropPrediction is "first
  // write wins" — but if the first analyze ran AFTER tipoff (e.g. the
  // game tipped before our scheduler had a chance to prewarm), the
  // first row is actually a live in-game capture. We don't want to
  // treat that as a "pregame" line — it's misleading.
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { date: true },
  });
  if (!game) return out;
  const rows = await prisma.playerPropPrediction.findMany({
    where: {
      gameId,
      bookLine: { not: null },
      // Only rows captured at or before tipoff are TRUE pregame snapshots.
      predictedAt: { lte: game.date },
    },
    select: {
      playerId: true,
      stat: true,
      bookLine: true,
      bookLineSource: true,
      predictedAt: true,
    },
  });
  for (const r of rows) {
    if (r.bookLine == null) continue;
    const inner =
      out.get(r.playerId) ??
      new Map<StatKind, { value: number; book: string; capturedAt: Date }>();
    inner.set(r.stat as StatKind, {
      value: r.bookLine,
      book: r.bookLineSource ?? "unknown",
      capturedAt: r.predictedAt,
    });
    out.set(r.playerId, inner);
  }
  return out;
}

// Compute the multi-book consensus + line-movement signal for a single
// stat projection. Pure function — no IO; takes the already-attached
// `bookLines` array and the first-captured snapshot, returns the
// signal the strength calculator and the UI can both read.
//
// `bookLines` ALL the books currently offering this prop (Underdog,
// PrizePicks, DK, OddsAPI). `firstLine` is the line we locked at the
// player's first prediction record for this game (or null on cold
// start). `modelMid` is what the projection's mid is — used to figure
// out which side of the line the model is taking, so we know whether
// movement is in our direction or against us.
function computeMarketSignal(
  bookLines: Array<{ book: string; line: number }> | undefined,
  bestLine: number | null | undefined,
  firstLine: { value: number; capturedAt: Date } | null,
  modelMid: number,
): NonNullable<StatProjection["marketSignal"]> | null {
  const books = bookLines ?? [];
  // Need at least one book offering for any signal at all. If we don't
  // have current books AND don't have a first-capture, there's nothing
  // to say — return null and the strength calculator falls back to its
  // default behavior (model edge alone).
  if (books.length === 0 && firstLine == null) return null;

  // Median + spread over all books currently offering. With n=1 the
  // median IS the line itself; spread = 0.
  const lines = books.map((b) => b.line).sort((a, b) => a - b);
  const median =
    lines.length === 0
      ? bestLine ?? firstLine?.value ?? modelMid
      : lines.length % 2 === 0
        ? (lines[lines.length / 2 - 1] + lines[lines.length / 2]) / 2
        : lines[Math.floor(lines.length / 2)];
  const spread = lines.length > 0 ? lines[lines.length - 1] - lines[0] : 0;
  // "Books at consensus" = books whose line sits within ±0.5 of the
  // median. With NBA prop lines moving in 0.5 increments, this is the
  // tightest reasonable definition. The more books that agree, the
  // more confident we are that the median is the right number.
  const booksAtConsensus = lines.filter((x) => Math.abs(x - median) <= 0.5).length;

  // Movement: positive = line moved up (favors over); negative = down.
  // Compared against the first-captured value. Null when no first-
  // capture exists (cold start before any prediction was recorded).
  const currentValue = bestLine ?? median;
  const movementDelta = firstLine ? currentValue - firstLine.value : null;

  // Sharp agreement: line moved in the SAME direction the model is
  // pointing. If model says over the current line, an upward move is
  // sharp money agreeing with us; if model says under, a downward move
  // agrees. Threshold 0.4 to avoid declaring "agreement" on a 20.5 →
  // 20.5 no-op or a single 0.5 tick that's just market noise.
  let sharpAgreement: boolean | null = null;
  if (movementDelta != null && Math.abs(movementDelta) >= 0.4) {
    const modelOverCurrent = modelMid > currentValue;
    sharpAgreement = modelOverCurrent ? movementDelta > 0 : movementDelta < 0;
  }

  return {
    bookCount: lines.length,
    booksAtConsensus,
    medianLine: median,
    spread,
    movementDelta,
    sharpAgreement,
  };
}

// Per-pair "without-X" effect application. Walks each stat
// projection, sums the calibrated deltas for every out teammate that
// has a learned effect on this beneficiary's stat, applies the sum
// to mid/low/high, and emits a factor. Skips PRA (composite — gets
// the effect through its components). Skips small-magnitude effects
// (< 0.2) to keep the rationale clean.
function applyTeammateOutEffectsToProjections(
  projections: StatProjection[],
  outIds: Set<string>,
  effects: Map<string, Map<string, { delta: number; samples: number }>>,
  outNamesById: Map<string, string>,
  baseline: RecentBaselineContext | null,
): void {
  if (outIds.size === 0 || effects.size === 0) return;
  // Pre-compute exposure for each OUT teammate. exposure = fraction of
  // last-7 games where the teammate was already absent. If exposure is
  // 1.0 (out the entire window), the absence effect is fully baked
  // into the baseline and we apply 0% of the calibrated delta.
  const exposureByOutId = new Map<string, number>();
  if (baseline) {
    for (const outId of outIds) {
      exposureByOutId.set(outId, exposureToTeammateOut(baseline, outId));
    }
  }
  for (const sp of projections) {
    if (sp.stat === "pra") continue;
    let totalDelta = 0;
    const contribs: Array<{
      name: string;
      delta: number;
      rawDelta: number;
      samples: number;
      exposure: number;
    }> = [];
    for (const outId of outIds) {
      const inner = effects.get(outId);
      if (!inner) continue;
      const e = inner.get(sp.stat);
      if (!e || Math.abs(e.delta) < 0.2) continue;
      const exposure = exposureByOutId.get(outId) ?? 0;
      const residual = Math.max(0, 1 - exposure);
      const adjustedDelta = e.delta * residual;
      // Skip if the residual makes the contribution negligible — no
      // need to surface a factor for "Without X +0.05".
      if (Math.abs(adjustedDelta) < 0.2) continue;
      const fullName = outNamesById.get(outId);
      if (!fullName) {
        // FAIL CLOSED — if we can't resolve the teammate's name, don't
        // emit a factor with a literal "?" placeholder in the label.
        // The label is user-visible (admin tab + analysis dropdown);
        // "Without ?" is worse than just not firing this single contrib.
        // Log so we can diagnose the missing-Player-record case (rare —
        // enrichNamesForEffects usually catches it but may miss late
        // ingestions or renamed records).
        // eslint-disable-next-line no-console
        console.warn(
          `[applyTeammateOutEffects] unresolved teammate ID ${outId} for stat=${sp.stat}; skipping contribution`,
        );
        continue;
      }
      totalDelta += adjustedDelta;
      contribs.push({
        name: fullName,
        delta: adjustedDelta,
        rawDelta: e.delta,
        samples: e.samples,
        exposure,
      });
    }
    if (Math.abs(totalDelta) < 0.2 || contribs.length === 0) continue;
    sp.mid = round(sp.mid + totalDelta, 1);
    sp.low = round(sp.low + totalDelta, 1);
    sp.high = round(sp.high + totalDelta, 1);
    const top = [...contribs].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
    const lastName = lastNameOf(top.name).slice(0, 18);
    const detail = contribs
      .map((c) => {
        const ln = lastNameOf(c.name).slice(0, 12);
        const exposureSuffix =
          c.exposure > 0
            ? ` [${Math.round(c.exposure * 100)}% in baseline → ${c.delta.toFixed(1)} residual]`
            : "";
        return `${ln} ${c.rawDelta >= 0 ? "+" : ""}${c.rawDelta.toFixed(1)} (${c.samples}g)${exposureSuffix}`;
      })
      .join(", ");
    sp.factors.push({
      label: `Without ${lastName}`,
      delta: totalDelta,
      detail: `Calibrated absence effect: ${detail}`,
    });
  }
}

// Symmetric counterpart to applyTeammateOutEffectsToProjections.
//
// The teammate-OUT factor handles the case where teammate A is out
// tonight and beneficiary B's projection should be boosted. But the
// SYMMETRIC case was missing: when teammate A was out for chunks of
// B's recent baseline window, AND A is BACK tonight, B's baseline is
// INFLATED relative to A-present games. The model should suppress
// B's projection toward the "with A" baseline.
//
// Concretely: Embiid was OUT for 4 of Maxey's last-7 games (Maxey
// averaged 28 pts in those games). Embiid is BACK tonight. The model
// should not project Maxey at 28 — that average is contaminated by
// without-Embiid inflation. Apply a suppression equal to:
//
//   -shrunkDelta × exposure_to_teammate_out
//
// where exposure_to_teammate_out is the fraction of B's baseline
// games where A was out (= baseline inflation share).
//
// This is the audit's "WOWY teammate-IN direction (HIGH/S)" item —
// the data already supports the symmetric case, only the factor was
// missing.
function applyTeammateInEffectsToProjections(
  projections: StatProjection[],
  outIds: Set<string>, // teammates OUT tonight (i.e. their absence factor IS firing)
  effects: Map<string, Map<string, { delta: number; samples: number }>>,
  outNamesById: Map<string, string>,
  baseline: RecentBaselineContext | null,
): void {
  if (effects.size === 0) return;
  if (!baseline || baseline.games.length === 0) return;

  for (const sp of projections) {
    if (sp.stat === "pra") continue;
    let totalSuppression = 0;
    const contribs: Array<{
      name: string;
      delta: number;
      rawDelta: number;
      samples: number;
      exposure: number;
    }> = [];
    for (const [teammateId, statMap] of effects) {
      // Skip teammates who ARE out tonight — the OUT-factor already
      // handles them on the boost side.
      if (outIds.has(teammateId)) continue;
      const e = statMap.get(sp.stat);
      if (!e || Math.abs(e.delta) < 0.2) continue;
      // Exposure: fraction of B's baseline games where this teammate
      // was OUT. If 0, baseline doesn't have this absence baked in,
      // so no suppression needed. If 1.0 (teammate was out the whole
      // baseline window), full suppression applies because tonight's
      // game is the FIRST one with the teammate back.
      const exposure = exposureToTeammateOut(baseline, teammateId);
      if (exposure < 0.15) continue; // negligible inflation in baseline
      // Recency gate: skip the factor when the teammate has played in
      // the most-recent stretch. The baseline already integrates their
      // presence — applying further suppression double-corrects. This
      // catches the Wemby/Vassell case where Wemby missed 2 of 7
      // (29% exposure) but played the immediate last 2 games. Without
      // this gate the factor would (incorrectly) suppress Vassell
      // by ~0.6 PPG even though Wemby has clearly been back.
      if (teammateRecentlyPresent(baseline, teammateId, 3, 0.6)) continue;
      // Suppression = -delta × exposure. delta is the "without" effect
      // (positive = absent teammate boosts B), so when teammate IS
      // back tonight we negate it.
      const suppression = -e.delta * exposure;
      if (Math.abs(suppression) < 0.2) continue;
      const fullName = outNamesById.get(teammateId);
      if (!fullName) {
        // FAIL CLOSED — see same fix in applyTeammateOutEffects above.
        // Don't emit "Teammate returns: ?" with a literal placeholder
        // when the lookup misses; skip this teammate's contribution.
        // eslint-disable-next-line no-console
        console.warn(
          `[applyTeammateInEffects] unresolved teammate ID ${teammateId} for stat=${sp.stat}; skipping contribution`,
        );
        continue;
      }
      totalSuppression += suppression;
      contribs.push({
        name: fullName,
        delta: suppression,
        rawDelta: e.delta,
        samples: e.samples,
        exposure,
      });
    }
    if (Math.abs(totalSuppression) < 0.2 || contribs.length === 0) continue;
    // Defensive cap — never let teammate-IN suppress more than 20% of
    // baseline. Stacks of 3+ returning teammates can get unreasonable
    // otherwise.
    const cap = sp.baseline * 0.2;
    const capped = Math.max(-cap, Math.min(cap, totalSuppression));
    sp.mid = round(sp.mid + capped, 1);
    sp.low = round(sp.low + capped, 1);
    sp.high = round(sp.high + capped, 1);
    const top = [...contribs].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
    const lastName = lastNameOf(top.name).slice(0, 18);
    const detail = contribs
      .map((c) => {
        const ln = lastNameOf(c.name).slice(0, 12);
        return `${ln} returns (without effect ${c.rawDelta >= 0 ? "+" : ""}${c.rawDelta.toFixed(1)} on ${c.samples}g, baseline inflated ${Math.round(c.exposure * 100)}% → suppress ${c.delta.toFixed(1)})`;
      })
      .join("; ");
    sp.factors.push({
      label: `Teammate returns: ${lastName}`,
      delta: capped,
      detail: `Recent baseline inflated by absence; ${detail}.`,
    });
  }
}

// Apply OpponentPresenceEffect — when an OPPOSING player is on the
// floor tonight whose presence historically suppresses (or boosts)
// this beneficiary's stat. Mirror of TeammateOutEffect but for
// cross-team pair effects.
//
// CRITICAL — DOUBLE-DIP PREVENTION:
// If the beneficiary's recent baseline games already include matchups
// vs this opposing player (e.g., they're in a playoff series), the
// suppressed/boosted output is ALREADY in the baseline median.
// Applying the pair-effect at full magnitude would double-count.
// Standard residual formula applied: delta = pair_delta × (1 - exposure).
//
// At exposure = 1.0 (every recent game was vs this opp), the factor
// becomes 0 — no incremental information. At exposure = 0 (this is a
// fresh matchup vs the opp), the factor applies in full.
function applyOpponentPresenceEffectsToProjections(
  projections: StatProjection[],
  oppOnFloorIds: string[], // opposing team players starting/playing tonight
  effects: Map<string, Map<string, { delta: number; samples: number }>>,
  oppNamesById: Map<string, string>,
  baseline: RecentBaselineContext | null,
): void {
  if (effects.size === 0 || oppOnFloorIds.length === 0) return;
  for (const sp of projections) {
    if (sp.stat === "pra") continue; // PRA = composite, derived from per-stat below
    type Contrib = {
      name: string;
      delta: number;
      rawDelta: number;
      samples: number;
      exposure: number;
    };
    const contribs: Contrib[] = [];
    for (const oppId of oppOnFloorIds) {
      const perStat = effects.get(oppId);
      if (!perStat) continue;
      const e = perStat.get(sp.stat);
      // Pre-shrunk floor of 0.30 (was 0.15). Combined with the
      // tightened MIN_WITH_GAMES=6 + SHRINK_K=25 in
      // opponentPresenceEffects.ts, this ensures the surviving
      // factors represent genuine sustained patterns instead of
      // 3-game playoff-series noise (the "Suppressed by Maxey"
      // class of false-defender factors).
      if (!e || Math.abs(e.delta) < 0.30) continue;
      // Double-dip gate: scale by (1 - exposure_to_this_opp_player).
      const exposure = baseline ? exposureToOpponentPlayer(baseline, oppId) : 0;
      const residual = Math.max(0, 1 - exposure);
      const adjustedDelta = e.delta * residual;
      if (Math.abs(adjustedDelta) < 0.30) continue;
      const fullName = oppNamesById.get(oppId);
      if (!fullName) {
        // FAIL CLOSED — same defensive fix as the teammate-effect
        // emitters: don't surface a factor with a literal "?" name.
        // eslint-disable-next-line no-console
        console.warn(
          `[applyOpponentPresenceEffects] unresolved opponent ID ${oppId} for stat=${sp.stat}; skipping contribution`,
        );
        continue;
      }
      contribs.push({
        name: fullName,
        delta: adjustedDelta,
        rawDelta: e.delta,
        samples: e.samples,
        exposure,
      });
    }
    if (contribs.length === 0) continue;
    // ⚠ CRITICAL — INDEPENDENCE FIX:
    // Pair-effects from multiple opposing players are NOT independent
    // observations when those players were teammates in the same games.
    // E.g., Edwards's 3 games vs SAS contain ALL 5 SAS starters
    // simultaneously — Edwards's stat-line in those 3 games is one
    // observation, but it shows up in 5 different pair buckets
    // (Edwards-Wemby, Edwards-Vassell, Edwards-Sochan, etc.) with
    // very similar values. Summing those 5 deltas multiplies the
    // same 3-game evidence by 5×.
    //
    // Fix: take the SINGLE strongest pair-effect per (beneficiary, stat).
    // The strongest pair is usually the one driving the matchup
    // (the rim deterrent vs paint scorer, the lockdown wing vs
    // perimeter scorer). Other pair-effects from the same opposing
    // team are correlated noise around that primary signal — not
    // additive evidence. Trade-off accepted: we lose some signal
    // when truly two distinct opponents matter (rare). Worth it
    // to prevent the 5× overcounting bug.
    contribs.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    const top = contribs[0];
    const totalDelta = top.delta;
    if (Math.abs(totalDelta) < 0.2) continue;
    // Defensive cap — even single pair-effects shouldn't shift more
    // than 12% of baseline.
    const cap = sp.baseline * 0.12;
    const capped = Math.max(-cap, Math.min(cap, totalDelta));
    sp.mid = round(sp.mid + capped, 1);
    sp.low = round(sp.low + capped, 1);
    sp.high = round(sp.high + capped, 1);
    const lastName = lastNameOf(top.name).slice(0, 18);
    const exposureSuffix =
      top.exposure > 0
        ? ` (${Math.round(top.exposure * 100)}% of recent games already vs this opp → ${capped.toFixed(1)} residual)`
        : "";
    sp.factors.push({
      label: capped > 0 ? `Boosted vs ${lastName}` : `Suppressed by ${lastName}`,
      delta: capped,
      detail:
        `Strongest pair-effect on this stat: ${top.rawDelta >= 0 ? "+" : ""}${top.rawDelta.toFixed(1)} ` +
        `over ${top.samples}g vs ${top.name}${exposureSuffix}.`,
    });
  }
}

// "Consensus alignment" factor — blends model mid toward an external
// consensus stat projection (FantasyPros etc.) when they materially
// diverge. The projection comes from stats_projections (populated by
// services/ingest/statsProjections.ts on a 30-min scheduler tick).
//
// Why this is a SEPARATE factor from ExpertPick:
//   - ExpertPick is DIRECTIONAL (over/under) — counts toward
//     "expert agrees with model's pick."
//   - StatsProjection is NUMERICAL — gives a competing forecast we
//     can blend with at projection time.
//   - Mixing them would force fake side/line values on numerical
//     projections and contaminate the agreement aggregation.
//
// Magnitude: blend 20% toward consensus when |delta| ≥ 1.0
// stat-unit. Cap absolute shift at ±2.0 stat-units to prevent a
// single wild source from dominating. Calibration loop will tune
// this over time via the existing factor-correction mechanism (the
// label "Consensus alignment" enters the calibration table on first
// reconciled fire).
function applyConsensusProjectionFactor(
  projections: StatProjection[],
  consensus: Map<string, { projectedValue: number; sources: string[] }> | undefined,
): void {
  if (!consensus || consensus.size === 0) return;
  const BLEND_WEIGHT = 0.2;
  const MIN_DELTA = 1.0;
  const MAX_SHIFT = 2.0;
  for (const sp of projections) {
    const c = consensus.get(sp.stat);
    if (!c) continue;
    const delta = c.projectedValue - sp.mid;
    if (Math.abs(delta) < MIN_DELTA) continue;
    const shift = Math.max(-MAX_SHIFT, Math.min(MAX_SHIFT, delta * BLEND_WEIGHT));
    sp.mid = round(sp.mid + shift, 1);
    sp.low = round(sp.low + shift, 1);
    sp.high = round(sp.high + shift, 1);
    const sourceLabel =
      c.sources.length === 1
        ? c.sources[0]
        : `${c.sources.length} sources (${c.sources.slice(0, 2).join(", ")}${c.sources.length > 2 ? "+" : ""})`;
    sp.factors.push({
      label: "Consensus alignment",
      delta: shift,
      detail: `${sourceLabel} projects ${c.projectedValue.toFixed(1)} ${sp.stat} vs model mid ${(sp.mid - shift).toFixed(1)} (delta ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}); blended ${(BLEND_WEIGHT * 100).toFixed(0)}% → shift ${shift >= 0 ? "+" : ""}${shift.toFixed(1)}.`,
    });
  }
}

// Per-pair (defender, shooter) factor injection. Shifts mid/low/high
// for points/threes/assists stats based on the lineup-aware defender
// pick from `loadDefenderEffectForShooter()`. Rebounds and pra are
// skipped — who guards a shooter doesn't meaningfully change rebound
// output, and pra is derived from points/rebounds/assists already.
//
// Exposure-aware: the projection's mid/low/high are anchored on the
// shooter's last-7 baseline. If the defender already guarded this
// shooter in K of the last 7 games, K/7 of the per-game delta is
// already encoded in mid. Apply only the residual (1 − K/7).
// Returns the points-stat delta actually applied to `projections`,
// so callers can aggregate defender-vs-star effects into a team-level
// margin factor (T1.8 in the audit roadmap). 0 when no effect fires.
function applyDefenderEffectToProjections(
  projections: StatProjection[],
  effect: DefenderEffectLookup | null,
  baseline: RecentBaselineContext | null,
): number {
  if (!effect) return 0;
  // Exposure to this defender in the recent baseline window.
  const exposure = baseline ? exposureToDefender(baseline, effect.defenderId) : 0;
  // Bug fix (May 2026 audit): the prior code computed
  //   Math.max(exposureToDefender(baseline, effect.defenderId),
  //            exposureToDefender(baseline, effect.defenderId))
  // which references the SAME defender twice — a literal no-op. The
  // intent was to also account for the blend partner's exposure, but
  // `effect.blendedWith` carries only `defenderName` and `samples`,
  // not `defenderId`, so the partner's exposure can't be looked up
  // even with the same-call fixed. Since the multi-defender path
  // (May 2026 v4) is now the primary route — and it handles each
  // defender's exposure independently inside applyMultiDefender... —
  // the blend branch here is effectively a single-defender fallback.
  // We treat blendExposure as just the top defender's exposure, which
  // is correct for the now-rare blend-fallback path.
  const blendExposure = exposure;
  const residualScale = Math.max(0, 1 - blendExposure);
  // Per-100 → per-game conversion (May 2026, v3 hybrid w/ credibility).
  //
  // History:
  //   v1 (original): scale = expectedPossessions/100 × sampleDensityScale.
  //     Treated defender as on-floor for full 60 personal possessions ×
  //     a samples/50 attenuator. Median pair was 6× over-stated.
  //   v2 (direct-share fix): scale = avgPossessionsPerGame/100.
  //     Used measured per-pair direct-matchup share. Correctly killed
  //     switching-residue inflation but UNDER-credited primary
  //     defenders by missing the deterrence/scheme effect on the
  //     possessions they're on-floor but not directly assigned.
  //   v3 (this — credibility-weighted hybrid): scale = directShare ×
  //     inflationFactor. directShare = measured per-game share. The
  //     inflationFactor scales smoothly from 1.0 (no deterrence credit
  //     for thin pairs where defender isn't on-floor enough vs
  //     shooter) to MAX_INFLATION (full credit for elite primary
  //     defenders where deterrence is well-established). Continuous
  //     Bayesian credibility weighting avoids cliff effects at any
  //     hard threshold.
  //
  // Why the inflation step is needed: per-100 from boxscorematchupsv3
  // is per-DIRECT-matchup-possession only (normalized over the
  // partial possessions where the defender was assigned). Multiplying
  // it by direct share gives the direct contribution. But total
  // defender impact also includes deterrence on the rest of on-floor
  // time. Published NBA analytics literature (Franks et al,
  // Counterpoints SSAC 2015; Cervone et al, EPV SSAC 2014; BBall-Index
  // LEBRON methodology) puts the direct share at ~30–50% of total
  // impact for perimeter defenders, less for rim protectors.
  // MAX_INFLATION=2.5 sets the upper bound so a fully-credited elite
  // primary captures ~total impact (1/0.4 ≈ 2.5).
  //
  // DETERRENCE_K=200: Bayesian credibility prior. Community consensus
  // (LEBRON docs, PBP Stats, Franks et al) is that pair-level matchup
  // signal stabilizes around 200–400 partial possessions. k=200 puts
  // half-credibility at ~200 samples, full credibility well above 600.
  const DETERRENCE_K = 200;
  const MAX_INFLATION = 2.5;
  const credibility = effect.samples / (effect.samples + DETERRENCE_K);
  const inflationFactor = 1.0 + credibility * (MAX_INFLATION - 1.0);
  const scale =
    (effect.avgPossessionsPerGame / 100) * inflationFactor * residualScale;
  const lastName = lastNameOf(effect.defenderName).slice(
    0,
    18,
  );
  // Track points-stat delta so the caller can roll up defender-vs-star
  // shifts into a team-level margin factor.
  let appliedPointsDelta = 0;
  for (const sp of projections) {
    if (sp.stat !== "points" && sp.stat !== "threes" && sp.stat !== "assists") continue;
    const per100 =
      sp.stat === "points"
        ? effect.ptsDeltaPer100
        : sp.stat === "threes"
          ? effect.threesDeltaPer100
          : effect.astDeltaPer100;
    // sampleDensityScale removed (May 2026 weighting fix). Previously
    // capped at samples/50 to attenuate thin-sample pair effects —
    // but the new `avgPossessionsPerGame` scaling above already
    // encodes "how much does this defender guard this shooter per
    // game", which is what the sample-density was a proxy for. With
    // direct measurement we don't need the proxy and shouldn't
    // double-discount.
    const delta = per100 * scale;
    // Skip dust effects — under 0.15 stat-units of expected impact is
    // noise. Per-game points might have a 0.5-pt delta; threes < 0.1
    // shouldn't fire as a factor.
    const minMagnitude = sp.stat === "points" ? 0.3 : 0.1;
    if (Math.abs(delta) < minMagnitude) continue;
    sp.mid = round(sp.mid + delta, 1);
    sp.low = round(sp.low + delta, 1);
    sp.high = round(sp.high + delta, 1);
    // "Tough defender" when negative (defender suppresses), "Soft
    // defender" when positive (rare — usually a poor defender or a
    // shooter who happens to torch them historically).
    const direction = delta < 0 ? "Tough" : "Soft";
    const exposureSuffix =
      blendExposure > 0
        ? ` · already in baseline ${Math.round(blendExposure * 100)}%`
        : "";
    let label: string;
    let detail: string;
    if (effect.source === "blend" && effect.blendedWith) {
      const otherLast = lastNameOf(effect.blendedWith.defenderName).slice(0, 18);
      label = `${direction} defender: ${lastName} + ${otherLast}`;
      detail =
        `Split assignment: ${lastName} (${Math.round(effect.samples - effect.blendedWith.samples)}p) + ` +
        `${otherLast} (${Math.round(effect.blendedWith.samples)}p) — ` +
        `weighted per-100 ${per100.toFixed(2)} × ${effect.avgPossessionsPerGame.toFixed(1)} actual poss/game ÷ 100 × ${inflationFactor.toFixed(2)} deterrence-infl × residual ${residualScale.toFixed(2)} = ${delta.toFixed(2)}${exposureSuffix}`;
    } else if (effect.source === "position-fallback") {
      // Annotate with the defender's mpg so it's clear this is a
      // low-confidence position-level pick (no strong pair-level
      // history vs this shooter). The mpg suffix lets the frontend
      // distinguish a starter-tier fallback from a deeper-rotation one
      // — the v2 minutes filter (May 2026) requires ≥18 mpg, dropping
      // to ≥12 mpg only when no starter on the opponent qualifies.
      const mpgSuffix =
        effect.fallbackMpg != null
          ? ` (${effect.fallbackMpg.toFixed(1)} mpg)`
          : "";
      label = `${direction} defender: ${lastName}${mpgSuffix}`;
      detail =
        `Position-level fallback${mpgSuffix} (no strong pair-level history): ${lastName} is opp's best aggregate defender ` +
        `(${Math.round(effect.samples)}p across shooters), per-100 ${per100.toFixed(2)} × residual ${residualScale.toFixed(2)} → ${delta.toFixed(2)}${exposureSuffix}`;
    } else {
      label = `${direction} defender: ${lastName}`;
      detail =
        `${lastName} vs this shooter: per-100 ${per100.toFixed(2)} over ` +
        `${Math.round(effect.samples)} partial possessions, residual ${residualScale.toFixed(2)} → ` +
        `${delta >= 0 ? "+" : ""}${delta.toFixed(2)} on ${sp.stat}${exposureSuffix}`;
    }
    sp.factors.push({ label, delta, detail });
    if (sp.stat === "points") appliedPointsDelta = delta;
  }
  return appliedPointsDelta;
}

// Multi-defender summation (May 2026 v4).
//
// The single-defender `applyDefenderEffectToProjections` above picks
// one top defender and ignores the rest of the opposing roster. That
// hides cases like Brunson torching the rookie Edgecombe (+4.85
// per-100 over 5 games) — the dominant signal — because Oubre had
// more samples and got picked first.
//
// This function applies the full team-direct-defense effect by
// summing share-weighted contributions across EVERY measurable
// defender on the opposing roster. Per the methodology agent review
// validated against NBA analytics literature (Franks et al SSAC 2015,
// EPV SSAC 2014, BBall-Index LEBRON):
//   - Summation is the correct functional form: E[per-100 effect |
//     observed defender mix] = Σ (per100[d] × share[d])
//   - DO NOT normalize to 100% share — missing-data-as-zero is
//     correct. The unmeasured ~30% of partial possessions are split
//     across small-sample defenders (correctly shrunk to 0 by K=75
//     prior) and switches/help/scrambles (no individual owner).
//   - Share-weighting beats sample-weighting for projection (DARKO
//     methodology): the question is "what's tonight's expected
//     defender mix" not "which defender's data is most reliable".
//
// Display rule: emit individual-defender factors only when the
// per-defender contribution is ≥ 0.5 PPG (substantial enough to be
// worth surfacing). Smaller contributions get rolled up into a
// single "Other defenders" line so the card isn't cluttered with
// tiny noise pairs.
//
// Known limitation flagged by methodology review: lineup confounding.
// We can't fully separate a defender's individual contribution from
// the team scheme behind them (Embiid's drop coverage helping or
// hurting the perimeter assignment). Proper fix requires lineup-
// level RAPM which we don't ingest yet. Meanwhile, the share-
// weighting at least uses the right functional form.
function applyMultiDefenderEffectsToProjections(
  projections: StatProjection[],
  defenders: DefenderEffectLookup[],
  baseline: RecentBaselineContext | null,
): number {
  if (defenders.length === 0) return 0;
  const DETERRENCE_K = 200;
  const MAX_INFLATION = 2.5;
  const SIGNIFICANT_DELTA = 0.5; // PPG threshold for individual factor display
  const ROLLUP_MIN_DELTA = 0.2; // PPG threshold for emitting "Other defenders" rollup

  let appliedPointsDelta = 0;
  for (const sp of projections) {
    if (sp.stat !== "points" && sp.stat !== "threes" && sp.stat !== "assists") continue;
    type Contrib = {
      name: string;
      defenderId: string;
      delta: number;
      per100: number;
      samples: number;
      avgPossPerGame: number;
      inflationFactor: number;
      residualScale: number;
    };
    const contribs: Contrib[] = [];
    for (const d of defenders) {
      const per100 =
        sp.stat === "points"
          ? d.ptsDeltaPer100
          : sp.stat === "threes"
            ? d.threesDeltaPer100
            : d.astDeltaPer100;
      const exposure = baseline ? exposureToDefender(baseline, d.defenderId) : 0;
      const residualScale = Math.max(0, 1 - exposure);
      const credibility = d.samples / (d.samples + DETERRENCE_K);
      const inflationFactor = 1.0 + credibility * (MAX_INFLATION - 1.0);
      const scale = (d.avgPossessionsPerGame / 100) * inflationFactor * residualScale;
      const delta = per100 * scale;
      // Skip dust contributions at the per-stat level
      const minDust = sp.stat === "points" ? 0.05 : 0.02;
      if (Math.abs(delta) < minDust) continue;
      contribs.push({
        name: d.defenderName,
        defenderId: d.defenderId,
        delta,
        per100,
        samples: d.samples,
        avgPossPerGame: d.avgPossessionsPerGame,
        inflationFactor,
        residualScale,
      });
    }
    if (contribs.length === 0) continue;

    // Total share-weighted team direct effect — apply to projection.
    // Note: each emitted factor (significant + rollup) increments
    // sp.mid, so the math sums naturally. We do NOT separately apply
    // the total here — that would double-count.
    contribs.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

    const significant = contribs.filter(
      (c) => Math.abs(c.delta) >= (sp.stat === "points" ? SIGNIFICANT_DELTA : 0.15),
    );
    const minor = contribs.filter(
      (c) => Math.abs(c.delta) < (sp.stat === "points" ? SIGNIFICANT_DELTA : 0.15),
    );

    for (const c of significant) {
      const direction = c.delta < 0 ? "Tough" : "Soft";
      const lastName = lastNameOf(c.name).slice(0, 18);
      sp.mid = round(sp.mid + c.delta, 1);
      sp.low = round(sp.low + c.delta, 1);
      sp.high = round(sp.high + c.delta, 1);
      sp.factors.push({
        label: `${direction} defender: ${lastName}`,
        delta: c.delta,
        detail:
          `${lastName} vs this shooter: per-100 ${c.per100.toFixed(2)} × ` +
          `${c.avgPossPerGame.toFixed(1)} avg poss/game ÷ 100 × ` +
          `${c.inflationFactor.toFixed(2)} deterrence-infl × ` +
          `residual ${c.residualScale.toFixed(2)} = ${c.delta >= 0 ? "+" : ""}${c.delta.toFixed(2)} ` +
          `(over ${Math.round(c.samples)} partial poss)`,
      });
    }

    if (minor.length > 0) {
      const rollupDelta = minor.reduce((a, c) => a + c.delta, 0);
      const rollupAbs = Math.abs(rollupDelta);
      if (rollupAbs >= ROLLUP_MIN_DELTA) {
        const direction = rollupDelta < 0 ? "Net suppression" : "Net boost";
        const names = minor
          .slice(0, 3)
          .map((c) => lastNameOf(c.name).slice(0, 14))
          .join(", ");
        const moreSuffix = minor.length > 3 ? ` +${minor.length - 3} more` : "";
        sp.mid = round(sp.mid + rollupDelta, 1);
        sp.low = round(sp.low + rollupDelta, 1);
        sp.high = round(sp.high + rollupDelta, 1);
        sp.factors.push({
          label: `Other defenders: ${direction.toLowerCase()}`,
          delta: rollupDelta,
          detail:
            `Net of ${minor.length} smaller pair-effects (${names}${moreSuffix}). ` +
            `Each below the ${sp.stat === "points" ? SIGNIFICANT_DELTA : 0.15}-${sp.stat} ` +
            `display threshold individually.`,
        });
      }
    }

    if (sp.stat === "points") {
      // Bookkeeping fix (May 2026 audit): only include the minor-rollup
      // sum when it ACTUALLY shifted the projection (i.e. was emitted
      // as a factor above). When |rollupDelta| < ROLLUP_MIN_DELTA the
      // factor wasn't pushed and sp.mid wasn't shifted, so adding minor
      // contributions to appliedPointsDelta would over-credit the
      // team-level margin aggregation downstream.
      const minorDelta = minor.length > 0 ? minor.reduce((a, c) => a + c.delta, 0) : 0;
      const minorEmitted = Math.abs(minorDelta) >= ROLLUP_MIN_DELTA;
      appliedPointsDelta =
        significant.reduce((a, c) => a + c.delta, 0) + (minorEmitted ? minorDelta : 0);
    }
  }
  return appliedPointsDelta;
}

// Look up the player's most recent injury stint and how many games
// they've appeared in since coming back. Returns null when the player
// has no recorded stint OR has already played 4+ games back (the
// recent-baseline window absorbs the post-return performance from
// game 4 onward, so the factor stops firing).
async function loadInjuryReturnContext(
  prisma: PrismaClient,
  playerId: string,
  asOf: Date,
): Promise<{ gamesBack: number; stintLengthGames: number } | null> {
  const lastStint = await prisma.playerInjuryStint.findFirst({
    where: { playerId, endDate: { not: null }, gamesMissed: { gte: 5 } },
    orderBy: { endDate: "desc" },
  });
  if (!lastStint || !lastStint.endDate) return null;
  // D3 OFF-BY-ONE FIX:
  // `lastStint.endDate` is the date of the RETURN-game (first game
  // played after the absence — backfillInjuryStints.ts convention).
  // We want `gamesBack` to mean "tonight's game is the Nth game
  // post-return," matching the calibrated -8% / -4% / -2% deltas at
  // games 1/2/3 back semantics where game 1 = the actual return.
  //
  // Count of games already PLAYED since (and including) endDate:
  //   - If 0 played: tonight IS the return game → game 1 back
  //   - If 1 played (just the return game logged): tonight is game 2 back
  //   - If 2 played: tonight is game 3 back
  //   - If 3+ played: post-return performance is now in the last-7
  //     baseline window, factor stops firing.
  // So gamesBack = count + 1.
  const playedSinceReturn = await prisma.playerGameLog.count({
    where: {
      playerId,
      game: {
        date: { gte: lastStint.endDate, lt: asOf },
        homeScore: { not: null },
      },
    },
  });
  const gamesBack = playedSinceReturn + 1;
  if (gamesBack > 3) return null; // baseline absorbs from game 4 onward
  return {
    gamesBack,
    stintLengthGames: lastStint.gamesMissed,
  };
}

// Recent foul-trouble history. Reads the player's last 10 finished
// games and looks at personalFouls. A player who routinely flirts with
// foul trouble (averaging ≥4.5 fouls/game over their last 10 with at
// least 3 high-foul games — defined as ≥5 PF) sees an effective
// minutes cap that depresses scoring + PRA. Calibration loop tunes
// the magnitude over time; initial nominal effect is -3% on points/pra.
//
// Returns null when:
//   - Player has fewer than 5 logs with personalFouls populated
//   - Rolling foul rate is below the threshold
//   - Tonight's high-volume-opponent gate doesn't add additional risk
//     (we don't currently emit when the opponent is below-average for
//     drawing fouls, but the factor still fires off the player's own
//     baseline pattern — opponent gating is a v2 refinement)
async function loadFoulTroubleHistory(
  prisma: PrismaClient,
  playerId: string,
  asOf: Date,
): Promise<{
  avgFouls: number;
  highFoulGames: number;
  totalGames: number;
} | null> {
  const logs = await prisma.playerGameLog.findMany({
    where: {
      playerId,
      game: { date: { lt: asOf }, homeScore: { not: null } },
      personalFouls: { not: null },
      minutes: { gte: 10 }, // skip cameo / blowout-pull rows
    },
    select: { personalFouls: true, minutes: true },
    orderBy: { game: { date: "desc" } },
    take: 10,
  });
  if (logs.length < 5) return null;
  let foulSum = 0;
  let highFoulGames = 0;
  for (const l of logs) {
    const pf = l.personalFouls ?? 0;
    foulSum += pf;
    if (pf >= 5) highFoulGames++;
  }
  const avgFouls = foulSum / logs.length;
  // Threshold: 4.5+ avg fouls/game OR 3+ high-foul games in 10. EITHER
  // condition flags chronic foul trouble; the factor scales by the
  // observed severity.
  if (avgFouls < 4.5 && highFoulGames < 3) return null;
  return { avgFouls, highFoulGames, totalGames: logs.length };
}

// Player's career-vs-this-opponent split (full window) when sample ≥5
// AND the shorter-window vs-opponent factor isn't already firing for
// this same player+stat. Returns delta vs baseline in PPG. Null when
// sample is thin or the shorter-window factor would double-count this
// signal.
//
// Dedup model: the caller passes `shorterVsOppFactorAlreadyEmitted` —
// it knows whether `splits.vsOpponent` (the 120-day in-season vs-opp
// split) has the ≥3-game sample that lets the "Struggles vs this
// opponent" / "Owns this matchup" factor fire. When true, we suppress
// the career-vs-opp factor entirely; the shorter-window factor is
// already capturing the same historical-underperformance-vs-opponent
// signal. The previous guard only checked the last-7 (recent) window,
// which usually has 0 vs-opp games even when the season-window split
// has plenty — letting both factors fire and double-count.
async function loadCareerVsOpponentDelta(
  prisma: PrismaClient,
  playerId: string,
  opponentTeamId: string,
  baselinePpg: number,
  recent: RecentBaselineContext | null,
  // Strict upper bound — only games BEFORE this date contribute to the
  // career-vs-opponent mean. Without it, a back-test or replay path
  // could pull tonight's actual outcome into the historical mean.
  // In live production this is `new Date()` (now); the parameter
  // defends the back-test path.
  asOf: Date = new Date(),
  // Caller-controlled dedup: when true, the 120-day-window vs-opp
  // factor is already going to fire for this player+stat, so this
  // factor would double-count and is suppressed. See header comment
  // above for the bug history. Defaults to false to stay backward-
  // compatible with any other call sites that don't compute the flag.
  shorterVsOppFactorAlreadyEmitted: boolean = false,
): Promise<{ delta: number; samples: number } | null> {
  // Primary dedup: shorter-window factor handled it.
  if (shorterVsOppFactorAlreadyEmitted) return null;
  // Belt-and-suspenders: even when the caller didn't compute the flag,
  // a recent-7 stretch with 3+ games vs this opponent is itself a
  // double-count risk via the ScheduleBaseline path.
  if (recent) {
    const recentVsThisOpp = recent.games.filter((g) => g.opponentTeamId === opponentTeamId).length;
    if (recentVsThisOpp >= 3) return null;
  }
  // Pull career vs this opponent — capped at the last 24 months. Full
  // career was producing regime-mismatch deltas: a star's 2018-era
  // split was given equal weight to last month's. NBA rosters and
  // schemes shift fast enough that two seasons is the longest defensible
  // horizon. Combined with the 180-day half-life applied below, games
  // older than ~2 seasons contribute < 5% weight — effectively excluded
  // while still leaving headroom for "career" intuition.
  const TWO_YEARS_MS = 730 * 86_400_000;
  const cutoff = new Date(asOf.getTime() - TWO_YEARS_MS);
  const games = await prisma.playerGameLog.findMany({
    where: {
      playerId,
      game: {
        homeScore: { not: null },
        date: { gte: cutoff, lt: asOf },
        OR: [
          { homeTeamId: opponentTeamId },
          { awayTeamId: opponentTeamId },
        ],
      },
    },
    select: { points: true, minutes: true, game: { select: { date: true } } },
    orderBy: { game: { date: "desc" } },
    take: 50,
  });
  // Filter low-minute appearances (DNP / ejections / blowout pulls).
  const valid = games.filter((g) => g.minutes >= 12);
  if (valid.length < 5) return null;
  // Recency-weighted mean. 180-day half-life: a game from a year ago
  // contributes ~25%, two years ago ~6%. Tighter than the data window
  // so the mean leans on the most recent meetings without ignoring older
  // ones outright.
  const HALF_LIFE_DAYS = 180;
  const LN2 = Math.log(2);
  // Fix (May 2026 audit): use asOf, not Date.now(). The function
  // takes asOf as the "back-test integrity" cutoff for the query
  // window, but recency weights anchored on Date.now() silently
  // collapse historical weights to ~0 in any back-test. Mirror of the
  // scenarioBaseline.ts:189 fix shipped earlier.
  const now = asOf.getTime();
  // Winsorization (May 2026 overfit guard): cap any single game's
  // points contribution at 2× the player's baseline PPG. A 35-pt
  // outlier on a 15 PPG player gets capped at 30, removing the worst
  // single-game distortion while preserving the directional signal.
  // For minimal-baseline cases (baselinePpg < 8) use a fixed 25 cap.
  const winsorCap = baselinePpg > 0 ? Math.max(25, baselinePpg * 2) : 25;
  let wSum = 0;
  let wPts = 0;
  for (const g of valid) {
    const days = (now - g.game.date.getTime()) / 86_400_000;
    const w = Math.exp((-days * LN2) / HALF_LIFE_DAYS);
    const capped = Math.min(g.points, winsorCap);
    wSum += w;
    wPts += w * capped;
  }
  if (wSum === 0) return null;
  const avg = wPts / wSum;
  const delta = avg - baselinePpg;
  if (Math.abs(delta) < 1) return null;
  // Form-alignment gate: when the player's CURRENT recent baseline
  // diverges from the historical-vs-opponent average by more than 35%,
  // the historical mean reflects a different performance regime —
  // dampen the delta toward zero rather than push the projection in
  // the historical direction. Without this, a player currently at
  // 12 PPG who historically averaged 22 against this opponent gets a
  // +10 boost from a stale split. Linear ramp to zero between 35% and
  // 60% divergence; full strength below 35%.
  const divergence = baselinePpg > 0 ? Math.abs(avg - baselinePpg) / baselinePpg : 0;
  let alignmentScale = 1;
  if (divergence > 0.6) alignmentScale = 0;
  else if (divergence > 0.35) alignmentScale = 1 - (divergence - 0.35) / 0.25;
  const scaledDelta = delta * alignmentScale;
  if (Math.abs(scaledDelta) < 0.5) return null;
  return { delta: scaledDelta, samples: valid.length };
}

// Bundle of per-game / per-team / per-shooter context loaded once
// per analyze pass and consumed by `applyContextFactorsToProjections`
// below. Keeps the new-factor wiring tidy: load once, apply per stat.
interface ContextFactorBundle {
  // Schedule context (travel/rest/altitude/day-game) for THIS team
  // tonight. Null when not yet computed (cold start).
  schedule: ScheduleContextRow | null;
  // Referee crew foul-rate effect for tonight's game. Null when
  // officials haven't been ingested yet (most pre-tip games).
  refereeCrew: RefereeCrewEffect | null;
  // Returning-from-injury context. `gamesBack` counts how many games
  // the player has played since the last stint ended. Null = no
  // recent stint or player hasn't played since coming back.
  injuryReturn: {
    gamesBack: number;
    stintLengthGames: number;
  } | null;
  // Opponent's recent defensive form (last5 vs season). Negative = opp
  // playing tighter D recently than their season aggregate. Null when
  // advanced stats aren't loaded for the opponent.
  opponentDefRatingDelta: number | null;
  // The opponent's teamId — needed to compute exposure-to-opponent so
  // the "opponent on hot/cold D streak" factor doesn't double-count
  // when the player has already faced this opponent in the recent
  // baseline window (those games already absorbed the tight/loose D).
  opponentTeamId: string | null;
  // True when BOTH teams have season pace ≥ 100 (league avg ~98).
  // EMPIRICAL: in 892 such historical games, player REB averaged
  // +0.45 (+8.56%, t=11.86) and AST averaged +0.21 (+5.48%, t=6.23)
  // above season norms. Drives the "Pace surplus" factor.
  paceSurplus: boolean;
  // Player's career-vs-this-opponent split when sample ≥5 and
  // meaningfully different from baseline. delta in PPG.
  careerVsOpponentDelta: { delta: number; samples: number } | null;
  // Rolling 10-game foul-trouble pattern. Triggers a small downward
  // points/pra adjustment when the player is chronically near the
  // foul-out line — effective minutes cap depresses production. Null
  // when the player has no concerning pattern.
  foulTroubleHistory: {
    avgFouls: number;
    highFoulGames: number;
    totalGames: number;
  } | null;
  // Tier-1 (May 2026): tonight's projected absolute margin (≥0) and
  // SIGNED margin (positive when this player's team is favored).
  // Drives the minutes-projection blowout-truncation logic at
  // applyContextFactorsToProjections's first step. The same fields are
  // already in splitContext for the per-stat projections — reused here
  // so the context-factor pass can model minutes coherently.
  projectedAbsMargin: number | null;
  projectedSignedMargin: number | null;
  // True when tonight's game is a playoff game (NBA externalId prefix
  // "0042..." or "0052..."). Used to gate factors whose underlying
  // mechanism is regular-season-specific — most notably the rolling-
  // density schedule factor, which FiveThirtyEight + Inpredictable
  // both drop in playoff models because the 2-2-1-1-1 schedule, 8-man
  // rotations, and medical-staff load management break the cumulative-
  // legs assumption.
  isPlayoffGame: boolean;
}

// Tier-1 #1 (May 2026): MINUTES PROJECTION MODEL.
//
// The strategic doc and every audit pass identified missing minutes
// projection as the highest-impact gap. Most player-stat error traces
// to bad minutes, not bad rate: a 32-mpg starter who plays 26 min
// produces 18% less of every counting stat regardless of how good our
// per-minute math is. Prior fixes treated minutes risk as scattered
// stat-level penalties (foul-out -3% PPG, returning-from-injury -8%,
// blowout-favored -5%, etc.) — these stack incoherently and don't
// translate to the actual minutes-driven volume changes.
//
// This function computes ONE projected-minutes number for tonight that
// aggregates all the structural minutes risks. The downstream
// adjustment then applies a single proportional scaling on every
// counting stat, replacing the scattered per-stat penalties.
//
// Inputs are deliberately conservative — no per-coach pattern data, no
// real lineup-aware minutes from LineupSnapshot. Just the four signals
// that have clear empirical support:
//   1. Base: weighted blend of last-7 MPG (recent role) and season MPG
//      (long-run average), tilted toward recent.
//   2. Foul-trouble cap: chronic high-foul players play less.
//   3. Blowout truncation: favored starters lose 4Q minutes in
//      projected blowouts.
//   4. Injury-return ramp: minutes restrictions on first 1-3 games
//      back from a 5+ game absence.
//
// Final clamp is wide [seasonMpg × 0.4, seasonMpg + 4] — we don't try
// to project bench guys into starting roles or cap a star at his
// season floor; just keep the projection inside a realistic envelope.
function projectTonightMinutes(input: {
  recentMpg: number;
  seasonMpg: number;
  // starterScore in [0, 1]: smooth ramp instead of binary `isStarter`
  // (May 2026 fix). 0 = clearly bench (≤22 mpg), 1 = clearly starter
  // (≥28 mpg), linear ramp between. Avoids the cliff where 24.5 mpg
  // sixth-man and 25.5 mpg starter were treated discretely opposite
  // by the prior `seasonMpg >= 25` check.
  starterScore: number;
  foulTrouble: { avgFouls: number; highFoulGames: number; totalGames: number } | null;
  injuryReturn: { gamesBack: number; stintLengthGames: number } | null;
  projectedAbsMargin: number | null;
  projectedSignedMargin: number | null;
}): {
  projected: number;
  reference: number;
  components: Array<{ label: string; deltaMin: number; detail: string }>;
} {
  // Base: 70/30 last-7-vs-season blend. Recent role dominates when
  // available; season anchors when last-7 is thin. If last-7 is missing
  // or zero (cold start, returning player) fall back to season.
  const reference =
    input.recentMpg > 0
      ? input.recentMpg * 0.7 + input.seasonMpg * 0.3
      : input.seasonMpg;

  let projected = reference;
  const components: Array<{ label: string; deltaMin: number; detail: string }> = [];

  // Foul-trouble cap. High-foul players (4+ PF/game OR 3+ high-foul
  // games out of last 10) lose minutes to substitutions. Severity
  // scales with how chronic the issue is. Capped at -2.5 minutes —
  // even Embiid doesn't lose more than that to chronic foul management.
  if (input.foulTrouble) {
    const ft = input.foulTrouble;
    if (ft.avgFouls >= 4.0 || ft.highFoulGames >= 3) {
      const severity = Math.min(
        1,
        Math.max(0.4, (ft.avgFouls - 3.5) / 2 + ft.highFoulGames / 8),
      );
      const cap = -severity * 2.5;
      if (Math.abs(cap) >= 0.5) {
        projected += cap;
        components.push({
          label: "Foul-trouble cap",
          deltaMin: cap,
          detail: `${ft.avgFouls.toFixed(1)} PF/g over last ${ft.totalGames}, ${ft.highFoulGames} high-foul games. Expected ${cap.toFixed(1)} min from foul management.`,
        });
      }
    }
  }

  // Blowout truncation. When this team is favored AND the projected
  // margin is wide, starters typically lose 4Q minutes to rotation
  // pulls. Bench players can actually GAIN minutes (the inverse
  // case) but we only model the starter-loss side here — bench
  // upside is captured by the existing usage redistribution layer.
  // Coefficient 0.3 min lost per pt over 15 → matches Cleaning the
  // Glass garbage-time studies showing 3-6 min of lost rotation
  // minutes for starters in projected 18-25 pt blowouts.
  if (
    input.projectedAbsMargin != null &&
    input.projectedSignedMargin != null &&
    input.projectedSignedMargin > 0 &&
    input.projectedAbsMargin >= 15 &&
    input.starterScore > 0.1
  ) {
    const overage = input.projectedAbsMargin - 15;
    // Scale truncation by starterScore — pure bench (score=0) gets
    // nothing; pure starter (score=1) gets full effect. This replaces
    // the prior binary cliff at seasonMpg=25.
    const truncMin = Math.min(6, overage * 0.3) * input.starterScore;
    if (truncMin >= 0.5) {
      projected -= truncMin;
      components.push({
        label: "Blowout truncation",
        deltaMin: -truncMin,
        detail: `Projected margin ${input.projectedAbsMargin.toFixed(0)} (favored); rotation pulls typically cost ${truncMin.toFixed(1)} min (starter-score ${input.starterScore.toFixed(2)}).`,
      });
    }
  }

  // Injury-return ramp. First 1-3 games back from a 5+ game absence
  // typically have minutes restrictions:
  //   game 1: ~70% of normal minutes (15-20 min for a starter)
  //   game 2: ~85%
  //   game 3: ~93%
  // Coefficients from minute-restriction tracking in r/sportsbook
  // injury threads (small samples but consistent across teams).
  if (input.injuryReturn && input.injuryReturn.stintLengthGames >= 5) {
    const games = input.injuryReturn.gamesBack;
    if (games <= 3) {
      const rampMpg = games === 1 ? 0.70 : games === 2 ? 0.85 : 0.93;
      const rampDelta = projected * (rampMpg - 1);
      if (Math.abs(rampDelta) >= 0.5) {
        projected += rampDelta;
        components.push({
          label: `Return ramp (game ${games})`,
          deltaMin: rampDelta,
          detail: `Game ${games} back from ${input.injuryReturn.stintLengthGames}-game absence; expected ${(rampMpg * 100).toFixed(0)}% of normal minutes (${rampDelta.toFixed(1)} min).`,
        });
      }
    }
  }

  // Cold-start guard: a recently-promoted G-League/two-way player
  // can have seasonMpg=0 but recentMpg>0 (called up two days ago).
  // The bounds below would invert (lowerBound=8 > upperBound=4) and
  // produce a phantom +128% minutes lift. Detect and short-circuit.
  if (input.seasonMpg <= 0) {
    return { projected: input.recentMpg, reference: input.recentMpg, components: [] };
  }

  // Final clamp. Floor: max(8 min, seasonMpg × 0.4) — even the most
  // capped starter still plays single-digit-of-himself worth. Ceiling:
  // for normal cases min(40, seasonMpg + 4); but when an injury-return
  // ramp or volatility implies upside we widen to seasonMpg + 8 only
  // when explicit redistribution evidence exists (left as a future
  // hook). Also defensive max() so floor can't exceed ceiling.
  const lowerBound = Math.max(8, input.seasonMpg * 0.4);
  const upperBoundRaw = Math.min(40, input.seasonMpg + 4);
  const upperBound = Math.max(lowerBound, upperBoundRaw);
  projected = Math.max(lowerBound, Math.min(upperBound, projected));

  return { projected, reference, components };
}

// Apply the new context-aware factors emitted as part of the expanded
// factor universe. Each factor:
//   - Computes a raw delta based on conditions + published research
//   - Scales by exposure (1 - fraction-of-baseline-already-encoding-it)
//   - Pushes a {label, delta, detail} entry to the StatProjection
//     factors array AND shifts mid/low/high by the residual delta
//
// The calibration loop (deriveFactorCorrections) observes reconciled
// outcomes per factor label and pulls each factor's delta toward its
// empirical scale over time — so factors that turn out to NOT correlate
// with outcomes will shrink toward 0 automatically. This function emits
// nominal deltas; calibration adjusts them based on history.
function applyContextFactorsToProjections(
  projections: StatProjection[],
  baseline: RecentBaselineContext | null,
  ctx: ContextFactorBundle,
  contributor: {
    baselinePpg: number;
    reboundsPerGame: number;
    assistsPerGame: number;
    // Tier-1 #1 (May 2026): minutes inputs for the projection model.
    // seasonMinutesPerGame is the long-run anchor; minutesPerGame is
    // the recent (last-7 with fallback) value already computed in
    // buildTeamContext.
    seasonMinutesPerGame?: number;
    minutesPerGame?: number;
  },
): void {
  // ─── Tier-1 anti-stack helper: undo blowout-favored before minutes ─
  // The per-stat `Blowout risk (favored)` factor (emitted earlier in
  // projectPlayerScoring / projectGenericStat) and the minutes-
  // projection blowout-truncation component below are TWO VIEWS of the
  // same mechanism — favored starters losing 4Q minutes to rotation
  // pulls. Both originate from the same projectedAbsMargin signal.
  // Stacked, they over-apply the effect by ~1 PPG on stars in 20+ pt
  // projected blowouts. Resolution: when minutes projection is about
  // to fire with a blowout-truncation component, walk each stat's
  // existing factors, find the blowout-favored entry, REVERSE its
  // delta, and remove it from the surfaced list. The minutes layer
  // then owns the rotation-pull math end-to-end.
  // We do this BEFORE the minutes projection so the reversal is
  // visible in mid/low/high before the new factor stacks on top.
  // Predict in advance whether the minutes-block will actually fire
  // on the blowout-truncation component. Reversal must be CONDITIONAL
  // on the minutes-block emitting — otherwise we silently drop the
  // per-stat blowout-favored penalty without replacing it (regression
  // identified in the May 2026 audit). Approximate the truncation
  // component the same way `projectTonightMinutes` does, then check
  // whether the eventual emit-gate (>=2 min total minutes-block delta)
  // will be cleared by it alone OR in combination with other components.
  let willTruncForBlowout = false;
  if (
    contributor.minutesPerGame != null &&
    contributor.seasonMinutesPerGame != null &&
    contributor.seasonMinutesPerGame >= 22 &&
    ctx.projectedAbsMargin != null &&
    ctx.projectedAbsMargin >= 15 &&
    (ctx.projectedSignedMargin ?? 0) > 0
  ) {
    const overage = ctx.projectedAbsMargin - 15;
    const sScore = Math.max(
      0,
      Math.min(1, (contributor.seasonMinutesPerGame - 22) / 6),
    );
    const truncMinPreview = Math.min(6, overage * 0.3) * sScore;
    // Foul-trouble + return-ramp components estimated permissively for
    // gate prediction (we only need to know if minutes-block will
    // breach the 2-min emit threshold).
    const ftEstimate =
      ctx.foulTroubleHistory && (ctx.foulTroubleHistory.avgFouls >= 4.0 || ctx.foulTroubleHistory.highFoulGames >= 3)
        ? 1.5 : 0;
    const returnEstimate =
      ctx.injuryReturn && ctx.injuryReturn.stintLengthGames >= 5 && ctx.injuryReturn.gamesBack <= 3
        ? 3.0 : 0;
    const totalEstimate = truncMinPreview + ftEstimate + returnEstimate;
    // Reverse blowout-favored ONLY if the minutes-block will actually
    // fire (covering this signal). When the cumulative estimate < 2,
    // minutes-block won't emit and per-stat blowout-favored should
    // stay in place.
    willTruncForBlowout = totalEstimate >= 2;
  }
  if (willTruncForBlowout) {
    for (const sp of projections) {
      // Match both bare label AND PRA-prefixed forms ("Points · Blowout
      // risk (favored)", "Rebounds · Blowout risk (favored)", etc.)
      // emitted by the PRA composition path. Without this, PRA's
      // factor list keeps the un-reversed prefixed entries while
      // its mid is reset by the minutes layer — divergence.
      const matchIdxs = sp.factors
        .map((f, i) =>
          f.label === "Blowout risk (favored)" ||
          /·\s*Blowout risk \(favored\)$/.test(f.label)
            ? i
            : -1,
        )
        .filter((i) => i >= 0);
      // Iterate in reverse so splices don't disturb earlier indices.
      for (const idx of matchIdxs.reverse()) {
        const reversed = sp.factors[idx].delta;
        sp.mid = round(sp.mid - reversed, 1);
        sp.low = round(sp.low - reversed, 1);
        sp.high = round(sp.high - reversed, 1);
        sp.factors.splice(idx, 1);
      }
    }
  }

  // Anti-stack helper: Limited minutes vs Minutes cap. The legacy
  // "Limited minutes" factor in projectPlayerScoring (line ~7686)
  // fires when roleMinutes < 28 with a -0.5×(mpgCap−baseline) PPG
  // penalty. The new minutes-projection layer below ALSO emits a
  // "Minutes cap" factor when minutes are capped. They measure the
  // same effect at two different layers. Resolution: when we're
  // about to fire the minutes-projection minutes-cap path, remove
  // the legacy Limited minutes factor first so the deltas don't
  // stack additively.
  // Detection: minutes projection will fire if recentMpg < seasonMpg
  // by enough margin OR foul-trouble cap fires OR injury-return ramp
  // fires. We can't know without recomputing the projection, so use
  // a permissive heuristic: if minutesPerGame < 28 (the same gate
  // Limited minutes uses) AND we have either low minutesPerGame OR
  // a return ramp pending OR foul-trouble pending, the minutes-cap
  // is going to dominate.
  const willCapMinutes =
    contributor.minutesPerGame != null &&
    contributor.seasonMinutesPerGame != null &&
    contributor.minutesPerGame > 0 &&
    (contributor.minutesPerGame < 28 ||
      (ctx.injuryReturn && ctx.injuryReturn.gamesBack <= 3 && ctx.injuryReturn.stintLengthGames >= 5) ||
      (ctx.foulTroubleHistory && (ctx.foulTroubleHistory.avgFouls >= 4.0 || ctx.foulTroubleHistory.highFoulGames >= 3)));
  if (willCapMinutes) {
    for (const sp of projections) {
      // Match bare AND PRA-prefixed forms ("Points · Limited minutes")
      // so PRA's factor list and mid stay coherent with components.
      const matchIdxs = sp.factors
        .map((f, i) =>
          f.label === "Limited minutes" || /·\s*Limited minutes$/.test(f.label)
            ? i
            : -1,
        )
        .filter((i) => i >= 0);
      for (const idx of matchIdxs.reverse()) {
        const reversed = sp.factors[idx].delta;
        sp.mid = round(sp.mid - reversed, 1);
        sp.low = round(sp.low - reversed, 1);
        sp.high = round(sp.high - reversed, 1);
        sp.factors.splice(idx, 1);
      }
    }
  }

  // ─── Tier-1 #1: MINUTES PROJECTION (foundational) ─────────────────
  // Compute tonight's projected minutes ONCE, then propagate the
  // implied volume change to every counting stat as a single coherent
  // factor. This replaces scattered per-stat penalties (foul-out,
  // returning-from-injury, blowout-favored on points) with a single
  // honest minutes model. Below, those overlapping legacy factors are
  // SUPPRESSED when this layer fires.
  let minutesProjectionApplied = false;
  let minutesDeltaPct = 0;
  if (
    contributor.minutesPerGame != null &&
    contributor.seasonMinutesPerGame != null &&
    contributor.minutesPerGame > 0
  ) {
    const recentMpg = contributor.minutesPerGame;
    const seasonMpg = contributor.seasonMinutesPerGame;
    // Smooth starter ramp 22→28 MPG. Eliminates the binary cliff
    // where a 24.5-MPG sixth-man and a 25.5-MPG starter were treated
    // discretely opposite. 22 mpg = score 0 (clear bench), 25 mpg =
    // 0.5 (rotation), 28 mpg = 1.0 (clear starter), linear between.
    const starterScore = Math.max(0, Math.min(1, (seasonMpg - 22) / 6));
    const minutesProj = projectTonightMinutes({
      recentMpg,
      seasonMpg,
      starterScore,
      foulTrouble: ctx.foulTroubleHistory,
      injuryReturn: ctx.injuryReturn,
      projectedAbsMargin: ctx.projectedAbsMargin,
      projectedSignedMargin: ctx.projectedSignedMargin,
    });
    const deltaMin = minutesProj.projected - minutesProj.reference;
    // Only emit when the projection meaningfully diverges from
    // reference (>2 min, ≈6% of a 33-mpg starter). Below that the
    // existing per-stat factors handle minor minutes noise without
    // double-counting risk.
    if (Math.abs(deltaMin) >= 2 && minutesProj.reference > 0) {
      minutesDeltaPct = deltaMin / minutesProj.reference;
      minutesProjectionApplied = true;
      // Per-stat scaling factors. Empirical: per-minute production
      // rate is NOT constant across minutes — bench-stretch minutes
      // come at lower per-minute rates than starter minutes. So
      // scaling each stat by deltaMin/reference is slightly too
      // aggressive on the upside and slightly too conservative on
      // the downside. Coefficients tune that:
      //   points: 0.85 (per-minute scoring rate dips at minutes extremes)
      //   threes: 0.85 (similar — pull-up shooters maintain rate but
      //                 catch-and-shoot guys see fewer kick-outs in
      //                 reduced minutes)
      //   rebounds, assists: 1.0 (scale linearly with minutes)
      const scalingFactor: Record<string, number> = {
        points: 0.85,
        rebounds: 1.0,
        assists: 1.0,
        threes: 0.85,
        pra: 0.92, // weighted avg of pts/reb/ast scaling
      };
      const detail =
        minutesProj.components.length > 0
          ? minutesProj.components
              .map((c) => `${c.label} ${c.deltaMin >= 0 ? "+" : ""}${c.deltaMin.toFixed(1)}m`)
              .join("; ")
          : `Reference ${minutesProj.reference.toFixed(1)}m → projected ${minutesProj.projected.toFixed(1)}m`;
      for (const sp of projections) {
        const scale = scalingFactor[sp.stat];
        if (scale == null) continue;
        const delta = sp.baseline * minutesDeltaPct * scale;
        if (Math.abs(delta) < 0.2) continue;
        sp.mid = round(sp.mid + delta, 1);
        sp.low = round(sp.low + delta, 1);
        sp.high = round(sp.high + delta, 1);
        sp.factors.push({
          label:
            deltaMin >= 0
              ? `Minutes lift (${minutesProj.projected.toFixed(0)} of ${minutesProj.reference.toFixed(0)})`
              : `Minutes cap (${minutesProj.projected.toFixed(0)} of ${minutesProj.reference.toFixed(0)})`,
          delta: round(delta, 2),
          detail: `Tonight ~${minutesProj.projected.toFixed(0)} min vs reference ${minutesProj.reference.toFixed(0)} (${(minutesDeltaPct * 100).toFixed(0)}%). ${detail}.`,
        });
      }
    }
  }

  // Helper: stamp factor + mutate mid/low/high. Skip dust deltas.
  const apply = (
    sp: StatProjection,
    label: string,
    delta: number,
    detail: string,
    minMag = 0.2,
  ): void => {
    if (Math.abs(delta) < minMag) return;
    sp.mid = round(sp.mid + delta, 1);
    sp.low = round(sp.low + delta, 1);
    sp.high = round(sp.high + delta, 1);
    sp.factors.push({ label, delta, detail });
  };

  // ─── Schedule-context factors (team-level) ────────────────────────
  if (ctx.schedule) {
    const sched = ctx.schedule;
    // Long road trip leg (4+) — fatigue stacks. League research:
    // ~3-5% scoring depression on the 4th+ road game. Nominal: -3% of
    // baseline scoring stat. Exposure: how much of the recent baseline
    // was ALSO on a long road trip → that fatigue is already priced in.
    const longRoadExposure = baseline ? exposureToLongRoadTrip(baseline) : 0;
    const longRoadResidual = Math.max(0, 1 - longRoadExposure);
    if (sched.roadTripLeg >= 4) {
      for (const sp of projections) {
        if (sp.stat !== "points" && sp.stat !== "pra") continue;
        const baseDelta = -sp.baseline * 0.03;
        apply(
          sp,
          "Long road trip leg",
          baseDelta * longRoadResidual,
          `${sched.roadTripLeg}th consecutive road game; baseline scoring drops ~3% on long trips. ` +
            `${longRoadExposure > 0 ? `Already in baseline ${Math.round(longRoadExposure * 100)}%.` : ""}`,
        );
      }
    }
    // Altitude (visitor) — Denver / SLC / Mexico City. Research:
    // visiting teams underperform 2-4% on shooting/aerobic stats.
    // Nominal: -2.5% of scoring + threes. Exposure: how much of recent
    // baseline was already at altitude.
    if (sched.altitudeFlag) {
      const altExposure = baseline ? exposureToAltitude(baseline) : 0;
      const altResidual = Math.max(0, 1 - altExposure);
      for (const sp of projections) {
        if (sp.stat === "rebounds" || sp.stat === "assists") continue;
        const baseDelta = -sp.baseline * 0.025;
        apply(
          sp,
          "Altitude (visitor)",
          baseDelta * altResidual,
          `Visiting at high-altitude venue; aerobic / shooting stats trend ~2.5% lower. ` +
            `${altExposure > 0 ? `Already in baseline ${Math.round(altExposure * 100)}%.` : ""}`,
        );
      }
    }
    // Day game factor (May 2026 walkthrough): the prior -2% baseline
    // suppression was empirically WRONG-DIRECTION. Over 18 fires the
    // mean residual was +3.98 PPG (actual EXCEEDS prediction) — i.e.
    // we suppressed scorers in day games who actually outperformed.
    // Likely confound: day games concentrate on weekends/holidays/
    // playoff Sundays where stars play more, audience engagement
    // raises usage, and pace runs higher than weekday-evening games.
    // Reduce magnitude to a tiny suppression that the calibration
    // loop can take to ~1.0 (no effect) once enough fires accumulate.
    // We don't disable entirely so the calibration loop keeps the
    // bucket alive in case the signal genuinely flips on more data.
    if (sched.isDayGame) {
      const dayExposure = baseline ? exposureToDayGame(baseline, true) : 0;
      const dayResidual = Math.max(0, 1 - dayExposure);
      for (const sp of projections) {
        if (sp.stat !== "points" && sp.stat !== "pra") continue;
        const baseDelta = -sp.baseline * 0.005; // was 0.02; reduced 4×
        apply(
          sp,
          "Day game",
          baseDelta * dayResidual,
          `Tipoff before 5pm local; older research suggested ~2% scoring depression but Hoop Sniper reconciled data shows day-game scorers OUT-perform — magnitude reduced pending more samples.`,
        );
      }
    }
    // Time-zone shift back-to-back — fatigue stacks beyond rest=0.
    // Compounds existing B2B factor; emit only when both conditions
    // hold AND the existing back-to-back exposure is low (otherwise
    // the team has been doing this all week and baseline already
    // priced it in).
    if (sched.daysOfRest === 0 && sched.tzShiftFromPrev >= 2) {
      const b2bExposure = baseline ? exposureToBackToBack(baseline) : 0;
      const tzResidual = Math.max(0, 1 - b2bExposure);
      for (const sp of projections) {
        if (sp.stat !== "points" && sp.stat !== "pra") continue;
        const baseDelta = -sp.baseline * 0.025;
        apply(
          sp,
          "Time-zone shift B2B",
          baseDelta * tzResidual,
          `B2B with ${sched.tzShiftFromPrev}h time-zone shift; jet-lag compounds B2B fatigue ~2.5%.`,
        );
      }
    }
    // Tier-2 (revised May 2026 v2): schedule density.
    //
    // Prior version emitted BOTH "3-in-4 not-B2B" and "4-in-6" as
    // additive penalties. Lit review (BBall Index, Cleaning the Glass,
    // FiveThirtyEight 2017 "Rest Days," and Lewis et al. JSCR 2018
    // ACWR-7 workload) plus our own collinearity check (3-in-4 ⊂ 4-in-6
    // about 70% of the time) confirmed:
    //
    //   1. 3-in-4 and 4-in-6 are NOT independent signals once B2B is
    //      partialed out. Stacking double-counts the same rolling-week
    //      workload (acute:chronic ratio).
    //   2. The validated sports-science metric is the rolling 7-day
    //      game count, which 4-in-6 maps onto cleanly. 3-in-4 is a
    //      noisier proxy.
    //   3. The marginal -2.5% in our prior 4-in-6 was the UNCONDITIONAL
    //      effect (which absorbs B2B). The marginal effect AFTER
    //      controlling for B2B is closer to -1.0% per BBall Index's
    //      "schedule loss" metric.
    //   4. Playoff schedules (2-2-1-1-1) almost never trigger these
    //      bins, and FiveThirtyEight + Inpredictable both DROP the
    //      rolling-density term in their playoff models because the
    //      cumulative-legs assumption breaks (tighter rotations, full
    //      medical-staff load management, individual rest days).
    //
    // Resulting design:
    //   - DROP 3-in-4 entirely (collinear with 4-in-6).
    //   - KEEP 4-in-6 but make it B2B-exclusive (gate on daysOfRest > 0)
    //     so we never double-count B2B's overnight recovery cost.
    //   - Reduce magnitude from -2.5% to -1.0% (marginal effect).
    //   - Gate to regular season only.
    const games6 = sched.gamesInLast6Days ?? 0;
    if (games6 >= 4 && sched.daysOfRest > 0 && !ctx.isPlayoffGame) {
      for (const sp of projections) {
        if (sp.stat !== "points" && sp.stat !== "pra") continue;
        const baseDelta = -sp.baseline * 0.010;
        apply(
          sp,
          "Compressed schedule (4-in-6)",
          baseDelta,
          `${games6} games in last 6 days, B2B-exclusive — cumulative-legs ~1.0% beyond what the rest signal captures.`,
        );
      }
    }

    // First game back home after a 3+ game road trip.
    //
    // EMPIRICAL CALIBRATION (995 historical samples, May 2026 data):
    //   Mean delta: +0.54 PPG (+3.55% of player's PPG baseline)
    //   t-stat: 2.67 (95% CI [+0.14, +0.93], comfortably ≠ 0)
    // The previous version applied +1.5% — undersized vs the
    // empirical effect. Bumped to +3.5% to match the measurement.
    // Trigger tightened to require previous game's roadTripLeg ≥ 3
    // (matching the research definition); fires only when there
    // really WAS a long road trip behind us. Without this, any
    // 1-game road blip would trigger the bonus.
    const prevGame = baseline?.games[0];
    const cameOffLongRoadTrip =
      prevGame &&
      prevGame.isHome === false &&
      (prevGame.roadTripLeg ?? 0) >= 3;
    if (sched.homeStreakLength === 1 && cameOffLongRoadTrip) {
      for (const sp of projections) {
        if (sp.stat !== "points" && sp.stat !== "pra") continue;
        const baseDelta = sp.baseline * 0.035;
        apply(
          sp,
          "First game back home",
          baseDelta,
          `Home opener after a ${prevGame.roadTripLeg}-game road trip — historical players score +3.5% (mean +0.54 PPG, t=2.67 over 995 games).`,
        );
      }
    }
  }

  // ─── Pace surplus (positive counterweight) ──────────────────────────
  // Both teams have season pace ≥ 100 (league avg ~98). High-pace
  // matchups generate more possessions → more rebounds, more assists.
  // EMPIRICALLY MEASURED on 5,267 historical (player, game) pairs:
  //   REB: mean +0.45 (+8.56% of base, t=11.86) ← very strong
  //   AST: mean +0.21 (+5.48% of base, t=6.23)  ← strong
  //   PTS: not significant (research showed noise on points)
  //
  // The factor is one-sided POSITIVE — it counterbalances the many
  // negative-only factors (B2B, altitude, day game, blowout risk, etc).
  // Multiplier set ~1pp under measured (8% / 5%) to be conservative;
  // calibration loop will scale up if empirically warranted.
  if (ctx.paceSurplus) {
    for (const sp of projections) {
      let pct = 0;
      let label = "";
      if (sp.stat === "rebounds") {
        pct = 0.08;
        label = "Pace surplus (rebounds)";
      } else if (sp.stat === "assists") {
        pct = 0.05;
        label = "Pace surplus (assists)";
      } else continue;
      const baseDelta = sp.baseline * pct;
      apply(
        sp,
        label,
        baseDelta,
        `Both teams pace ≥100 (league avg ~98) — high-pace matchups produce ${(pct * 100).toFixed(0)}% more ${sp.stat} on average (empirically measured).`,
      );
    }
  }

  // ─── Referee crew effect (game-level) ─────────────────────────────
  // Crew's combined ftaVsLeague / totalPointsVsLeague (Bayesian-shrunk
  // inside RefereeFoulStats already). For points/pra: half the crew
  // effect goes to each team's expected scoring (crew's effect is on
  // GAME total). We scale by the player's recent share of their team's
  // scoring so that high-FT-rate scorers absorb more of the bump.
  if (ctx.refereeCrew && ctx.refereeCrew.refsWithStats >= 2) {
    const crew = ctx.refereeCrew;
    // Per-team total-points delta = half the game-total delta
    const teamTotalDelta = crew.gameTotalDelta / 2;
    const ppgShare = contributor.baselinePpg / 110; // rough team-share weight
    for (const sp of projections) {
      if (sp.stat !== "points" && sp.stat !== "pra") continue;
      const baseDelta = teamTotalDelta * ppgShare;
      const direction = baseDelta > 0 ? "High-foul crew" : "Low-foul crew";
      apply(
        sp,
        direction,
        baseDelta,
        `Crew (${crew.officialNames.slice(0, 3).join(", ")}) trend: ${crew.gameTotalDelta >= 0 ? "+" : ""}${crew.gameTotalDelta.toFixed(1)} game total vs league. ` +
          `Player shares ~${(ppgShare * 100).toFixed(0)}% of team scoring.`,
      );
    }
  }

  // ─── Returning-from-injury (player-level) ─────────────────────────
  // Players in their first 1-3 games back from a 5+ game absence
  // typically run on minutes restrictions. Initial estimate: -8% on
  // the first game back, -4% on the second, -2% on the third. Drops
  // off rapidly because the model's last-7 baseline starts to absorb
  // post-return performance after game 3.
  // Tier-1 #1 suppression: when minutes-projection has already
  // captured the return-ramp via its `Return ramp` component, this
  // legacy flat-percent factor would double-count. Skip if minutes
  // projection fired AND the ramp was a meaningful component.
  if (
    ctx.injuryReturn && ctx.injuryReturn.stintLengthGames >= 5 &&
    !minutesProjectionApplied
  ) {
    const games = ctx.injuryReturn.gamesBack;
    if (games <= 3) {
      const dampen = games === 1 ? 0.08 : games === 2 ? 0.04 : 0.02;
      for (const sp of projections) {
        const baseDelta = -sp.baseline * dampen;
        apply(
          sp,
          `Returning from injury (game ${games} back)`,
          baseDelta,
          `Game ${games} back from a ${ctx.injuryReturn.stintLengthGames}-game absence; ` +
            `minutes restrictions / ramp-up typically depress production ${(dampen * 100).toFixed(0)}%.`,
          0.15,
        );
      }
    }
  }

  // ─── Opponent recent defensive form ───────────────────────────────
  // Last-5 defRating delta vs season. Negative delta (opp playing
  // tighter D recently) → bearish on player scoring; positive →
  // bullish. Magnitude proportional to the delta and clamped.
  //
  // ⚠ EXPOSURE GATE (added): when the player has already faced this
  // opponent in their recent baseline window, the opp's hot/cold D
  // streak is ALREADY priced into the player's baseline median —
  // those games absorbed the tighter/looser defense. Without this
  // gate, the factor double-counts the same defensive form. Scale
  // by `(1 - exposure)` so a 2/7 overlap (29% exposure) only applies
  // 71% of the nominal delta.
  if (
    ctx.opponentDefRatingDelta != null &&
    Math.abs(ctx.opponentDefRatingDelta) >= 3
  ) {
    const delta = ctx.opponentDefRatingDelta;
    // Per-PPG impact: roughly 0.4 PPG per defRating point. Cap at ±2.0
    // to avoid extreme calls when the last-5 is wildly different.
    const perPpg = Math.max(-2, Math.min(2, -delta * 0.04));
    const oppExposure =
      baseline && ctx.opponentTeamId
        ? exposureToOpponent(baseline, ctx.opponentTeamId)
        : 0;
    const residual = Math.max(0, 1 - oppExposure);
    for (const sp of projections) {
      if (sp.stat !== "points" && sp.stat !== "pra") continue;
      const adj = perPpg * (sp.baseline / 25) * residual;
      const exposureNote =
        oppExposure > 0
          ? ` (already in baseline ${Math.round(oppExposure * 100)}%, applying ${Math.round(residual * 100)}%)`
          : "";
      apply(
        sp,
        delta < 0 ? "Opponent on hot D streak" : "Opponent on cold D streak",
        adj,
        `Opponent last-5 defRating ${delta >= 0 ? "+" : ""}${delta.toFixed(1)} vs season — ` +
          `${delta < 0 ? "tighter" : "looser"} D not yet priced into season-aggregate factors${exposureNote}.`,
      );
    }
  }

  // ─── Career mastery (player vs opponent, full-window) ─────────────
  // Player's full-career split vs this opponent, sample ≥5. Already
  // exposure-aware via the caller (computed only when this opponent's
  // recent exposure is low).
  if (ctx.careerVsOpponentDelta && Math.abs(ctx.careerVsOpponentDelta.delta) >= 1) {
    const cv = ctx.careerVsOpponentDelta;
    const perPpg = Math.max(-2, Math.min(2, cv.delta * 0.4));
    for (const sp of projections) {
      if (sp.stat !== "points" && sp.stat !== "pra") continue;
      const adj = perPpg * (sp.baseline / 25);
      apply(
        sp,
        cv.delta > 0 ? "Career mastery vs opponent" : "Career struggles vs opponent",
        adj,
        `Career vs this opponent: ${cv.delta >= 0 ? "+" : ""}${cv.delta.toFixed(1)} PPG vs baseline ` +
          `over ${cv.samples} games (full window).`,
      );
    }
  }

  // ─── Foul-trouble history (player-level effective minutes cap) ────
  // Rolling 10-game foul rate ≥4.5/game OR 3+ high-foul games out of
  // last 10 → we treat this as a chronic minutes-cap risk. Because the
  // player is a foul threat tonight too, his effective minutes are
  // depressed roughly 3-5%, which translates to ~3% scoring loss and a
  // proportional dent on PRA. Calibration loop will tune the actual
  // scale over time — initial nominal is -3% on points / -2.5% on pra.
  // Threes/rebounds/assists pass through unchanged because foul-trouble
  // doesn't disproportionately depress those.
  // Tier-1 #1 suppression: foul-trouble history minutes-cap is now
  // captured by the minutes projection's `Foul-trouble cap` component
  // when present. If minutes-projection fired, skip the legacy flat
  // -3% PPG / -2.5% PRA penalty (it would double-count the same
  // mechanism).
  if (ctx.foulTroubleHistory && !minutesProjectionApplied) {
    const ft = ctx.foulTroubleHistory;
    // Severity: a player averaging 5+ fouls per game OR fouling out
    // half their games gets the steeper penalty; mild offenders get
    // the floor. Mapped to a 0.6×–1.0× multiplier on the nominal -3%.
    const severity = Math.min(
      1,
      Math.max(0.6, (ft.avgFouls - 4.0) / 1.5 + ft.highFoulGames / 6),
    );
    for (const sp of projections) {
      let pct = 0;
      if (sp.stat === "points") pct = -0.03;
      else if (sp.stat === "pra") pct = -0.025;
      else continue;
      const baseDelta = sp.baseline * pct * severity;
      apply(
        sp,
        "Foul-trouble history",
        baseDelta,
        `Avg ${ft.avgFouls.toFixed(1)} PF/game over last ${ft.totalGames}, ` +
          `${ft.highFoulGames} high-foul games (≥5 PF). Effective minutes cap depresses ` +
          `${sp.stat} ~${Math.abs(pct * 100).toFixed(1)}%.`,
        0.15,
      );
    }
  }

  // ─── PRA RECOMPOSITION (May 2026 audit) ───────────────────────────
  // PRA mid was composed from points+reb+ast in projectAllStats, but
  // many factors emitted in this function mutate PRA mid with a
  // coefficient that doesn't equal the sum of the per-component
  // coefficients. Examples: minutes-projection scales pts by 0.85,
  // reb/ast by 1.0, pra by 0.92 — not coherent. Pace-surplus mutates
  // reb+ast but not pra. Altitude mutates points+threes+pra but not
  // reb/ast. Etc.
  //
  // Fix: at the END of the function, recompose pra.mid/low/high from
  // the now-final per-component projections. Preserves the per-stat
  // factor lists (each component still has its full factor history)
  // but enforces the structural constraint that PRA = points + reb +
  // ast across ALL projection paths.
  //
  // We DON'T recompose the pra factor list — keep the prefixed factor
  // entries for transparency. Just fix the mid/low/high alignment.
  const pra = projections.find((p) => p.stat === "pra");
  const pts = projections.find((p) => p.stat === "points");
  const reb = projections.find((p) => p.stat === "rebounds");
  const ast = projections.find((p) => p.stat === "assists");
  if (pra && pts && reb && ast) {
    pra.mid = round(pts.mid + reb.mid + ast.mid, 1);
    pra.low = round(pts.low + reb.low + ast.low, 1);
    pra.high = round(pts.high + reb.high + ast.high, 1);
  }
}

// Final-pass clamp. After all factor adjustments (defender effect,
// teammate-out, scenario baseline, exposure scaling) it's possible
// for low-volume stats to dip below 0 — Jokić's threes baseline of
// 1.0 minus a -1.8 defender delta lands at -0.8, which is nonsensical
// (you can't make negative threes). Floor mid/low/high at 0 for stats
// that can't go negative.
//
// `low` floors at 0; `mid` floors at low so the band stays consistent;
// `high` floors at mid. Any stat where the entire projection went
// negative is clamped to a 0..0..0 band (sensible for a player who
// genuinely shouldn't take any threes tonight).
function clampNonNegativeProjections(projections: StatProjection[]): void {
  for (const sp of projections) {
    sp.low = Math.max(0, sp.low);
    sp.mid = Math.max(sp.low, sp.mid);
    sp.high = Math.max(sp.mid, sp.high);
  }
}

// M3 (May 2026 audit) — final-pass PRA recomposition.
//
// PRA is initially recomposed inside applyContextualFactorsToProjections,
// BEFORE clampCumulativeFactorDeltas + clampNonNegativeProjections run.
// Those clamps mutate the per-stat mids INDEPENDENTLY, so a per-component
// cap or floor can drift the displayed PTS/REB/AST sum off the displayed
// PRA value (e.g. user sees PTS=18.2 + REB=9.6 + AST=7.8 → 35.6 but
// PRA shows 35.4).
//
// Fix: recompose PRA from the post-clamp components so the structural
// invariant `displayed PRA == displayed PTS + REB + AST` holds across
// every projection path. Pure visual coherence — no model behavior
// changes.
function reconcilePraToComponents(projections: StatProjection[]): void {
  const pra = projections.find((p) => p.stat === "pra");
  const pts = projections.find((p) => p.stat === "points");
  const reb = projections.find((p) => p.stat === "rebounds");
  const ast = projections.find((p) => p.stat === "assists");
  if (!pra || !pts || !reb || !ast) return;
  pra.mid = round(pts.mid + reb.mid + ast.mid, 1);
  pra.low = round(pts.low + reb.low + ast.low, 1);
  pra.high = round(pts.high + reb.high + ast.high, 1);
}

// CUMULATIVE-DELTA CAP — the structural fix flagged as highest ROI in
// the multi-agent factor-stacking investigation.
//
// Problem (audit evidence): predictions with 5+ stacked factors miss
// 2.9× as much as 1-factor predictions (avg |miss| 6.47 vs 2.26).
// `projectPlayerScoring` has a per-factor cap at line 6452-6455
// (totalDelta clamped to ±max(3.5, baseline*0.18)) but FIVE downstream
// post-processors (defender, teammate-out, teammate-in, opponent-
// presence, contextual factors) mutate `sp.mid` AFTER that cap. They
// stack additively, so an alpha-volume-scorer can end up projected at
// 3.4 PTS from a 10.6 baseline (Oubre PHI@NYK case — 75% reduction
// from baseline via 5 correlated negatives). The single per-factor
// caps don't catch this because each individual factor was within its
// own per-factor cap.
//
// Solution: a global cumulative cap applied AFTER all factor passes.
// Walk each stat, compute the net delta (mid - baseline), clamp to
// ±MAX_TOTAL_DELTA_FRAC × baseline, and rescale every factor's
// displayed delta proportionally so the dropdown shows factors that
// sum to the post-cap delta (rather than displaying factors summing
// to −7.88 when the projection only moved −4.24).
//
// History (May 2026):
//   prior: points/rebs/asts 0.40, threes 0.50, pra 0.45.
//     "Empirically, the actual baseline-to-outcome delta on reconciled
//     rows almost never exceeds ±50% of baseline" — but the May 2026
//     audit (n=159 reconciled points predictions) found the OPPOSITE:
//     the top under-residuals were players whose actual outcomes
//     reached 100%+ of their baseline (Mikal Bridges baseline 12,
//     actual 24 = 100% delta — model capped at 16.8, missed by 7).
//   now: points 0.55, rebs 0.50, asts 0.50, threes 0.60, pra 0.55.
//     Looser caps let the model respect strong factor stacks
//     (favorable matchup + minutes lift + loose-handle opponent)
//     when projecting a real breakout. Direct fix for the user-
//     reported "most points projections going under actual" trend.
//
// Caps still cap correlated-stack overshoots (the original concern):
// a 12-PPG player can now reach 18.6 (was 16.8) but not 30. The
// floor at 2.0 PPG means low-baseline cases (bench 5-PPG) get a
// reasonable absolute floor regardless of fraction.
const CUMULATIVE_CAP_FRAC: Record<string, number> = {
  points: 0.55,
  rebounds: 0.50,
  assists: 0.50,
  threes: 0.60,
  pra: 0.55,
};
function clampCumulativeFactorDeltas(projections: StatProjection[]): void {
  for (const sp of projections) {
    const cap = CUMULATIVE_CAP_FRAC[sp.stat] ?? 0.40;
    const maxDelta = Math.max(2.0, sp.baseline * cap); // floor at 2.0 to avoid trivial caps on low-baseline stats
    const currentDelta = sp.mid - sp.baseline;
    if (Math.abs(currentDelta) <= maxDelta) continue;
    const cappedDelta = Math.sign(currentDelta) * maxDelta;
    const scaleDown = cappedDelta / currentDelta; // < 1
    // Rescale low/mid/high relative to baseline by the same scale.
    sp.mid = sp.baseline + cappedDelta;
    sp.low = sp.baseline + (sp.low - sp.baseline) * scaleDown;
    sp.high = sp.baseline + (sp.high - sp.baseline) * scaleDown;
    // Round to 1 decimal to match the rest of the projection precision.
    sp.mid = Math.round(sp.mid * 10) / 10;
    sp.low = Math.round(sp.low * 10) / 10;
    sp.high = Math.round(sp.high * 10) / 10;
    // Rescale every factor's delta proportionally so the displayed
    // factor stack matches the post-cap projection. Without this, the
    // UI shows factors summing to (e.g.) −7.88 while the projection
    // only moved −4.24 — confusing and breaks the calibration loop's
    // ability to learn (it sees the ORIGINAL deltas, not the capped
    // values). Apply scale to every factor; small factors barely
    // shift, large factors get pulled in.
    for (const f of sp.factors) {
      f.delta = Math.round(f.delta * scaleDown * 100) / 100;
    }
    // Append a synthetic factor so the cap is auditable in the UI.
    sp.factors.push({
      label: "Cumulative cap applied",
      delta: 0, // doesn't shift the projection — annotation only
      detail: `Net factor swing (${currentDelta >= 0 ? "+" : ""}${currentDelta.toFixed(1)}) exceeded ${(cap * 100).toFixed(0)}% baseline cap (${maxDelta.toFixed(1)}); all factor deltas rescaled by ${scaleDown.toFixed(2)}.`,
    });
  }
}

// Apply a scenario-matched baseline to the projection — directly
// shifting mid/low/high toward the empirical mean of historical games
// where the same (defender + key absences) conditions held. Returns
// `true` if the scenario was strong enough to apply, in which case the
// caller should SKIP the layered defender + teammate-out factors
// (their effects are already encoded in the matched games).
//
// When sample is borderline, we still apply a Bayesian-shrunk blend
// rather than a full override, but still suppress the layered factors
// — partial scenario application + partial layered factors would
// double-count.
function applyScenarioBaselineToProjections(
  projections: StatProjection[],
  scenario: ScenarioBaselineResult | null,
  defenderName: string | null,
  outNamesById: Map<string, string>,
  outIds: Set<string>,
  // When `defenderName` is the #2 defender because the team's #1
  // defender was filtered out due to injury status, this carries the
  // displaced #1's name + reason. Surfaces in the cite as
  // "vs Ausar (Duren doubtful — using #2 defender)" so the user
  // doesn't see an apparently-wrong defender name with no context.
  preferredDefenderUnavailable?: { name: string; reason: string },
): boolean {
  if (!scenario) return false;
  // Returned even when sub-threshold for transparency, but we only
  // apply when useAsPrimary OR samples ≥ 3 (minimal Bayesian blend).
  if (!scenario.useAsPrimary && scenario.samples < 3) return false;

  // Skip REBOUNDS adjustment on ANY defender-bearing tier.
  //
  // Background: applyDefenderEffectToProjections at ~line 3978 already
  // skips rebounds with the comment "who guards a shooter doesn't
  // meaningfully change rebound output." Mirror that precedent here:
  // any scenario tier whose match key includes a defender (`exact`,
  // `partial`, `defender-only`) shouldn't produce rebound deltas.
  // Only `out-only` (purely teammate-rotation/usage shift) has a
  // real causal link to rebound output — when teammates are out, the
  // rotation reshuffles and rebound opportunities redistribute.
  //
  // Mobley/Ausar regression (May 2026): user reported scenario citing
  // Ausar Thompson (G-F, 6.42 RPG) on Mobley's rebound projection
  // when DET's actual primary rebounder is Duren (9.96 RPG, 30.5 MPG).
  // Agent investigation confirmed: no rebounder-pair table exists,
  // schema only tracks defender pairs. So citation IS the defender
  // pair, mislabeled as relevant-for-rebounds. Prior fix (commit
  // 4339333) carved out `defender-only` tier; widening to all
  // defender-bearing tiers per Agent B's deeper-fix recommendation.
  // The deeper share-of-total-possessions defender gate (filtering
  // switch-defenders like Ausar from EVER being selected as primary)
  // is still deferred — needs a separate query rework.
  const tierUsesDefender = scenario.matchType !== "out-only";

  const statValueByKind: Record<string, number> = {
    points: scenario.ppg,
    rebounds: tierUsesDefender ? Number.NaN : scenario.rebPg,
    assists: scenario.astPg,
    threes: scenario.threesPg,
  };

  // Build a short list of names of OUT teammates that were ALSO out in
  // the matched scenario games — surfaces in the rationale.
  const outNamesShort: string[] = [];
  for (const id of outIds) {
    const name = outNamesById.get(id);
    if (!name) continue;
    outNamesShort.push(lastNameOf(name).slice(0, 14));
    if (outNamesShort.length >= 3) break;
  }

  let appliedAny = false;
  for (const sp of projections) {
    if (sp.stat === "pra") continue;
    const scenarioMean = statValueByKind[sp.stat];
    // Skip both undefined (stat not in dict) and NaN (intentional skip
    // marker — see defender-only-tier rebounds carve-out above).
    if (scenarioMean === undefined || !Number.isFinite(scenarioMean)) continue;
    const midBeforeBlend = sp.mid;
    // Fix 1.3 (May 2026 audit): pass weightedSamples so the
    // shrinkage denominator matches the recency-weighted mean. Old
    // matched games appropriately get less blend weight.
    const { delta: rawDelta, weight } = blendScenarioWithBaseline(
      sp.mid,
      scenarioMean,
      scenario.samples,
      scenario.weightedSamples,
    );
    // Cap the scenario delta at a fraction of the recent baseline.
    // Without this, a player whose matched-scenario mean is in a
    // different performance regime (e.g. Duren May 2026 — currently
    // averaging 10 PPG but matched scenarios from a hot March stretch
    // averaging 22 PPG) gets a +5 boost on top of his 15 baseline,
    // pushing the projection to ~20 in spite of clear cold-form
    // signals. Clamping to ±25% of baseline lets genuine scenario
    // lifts apply while stopping the worst regime-mismatch outliers.
    // Scenario factor still fires; it's just a saner magnitude.
    const baselineForCap = sp.baseline > 0 ? sp.baseline : midBeforeBlend;
    const cap = Math.max(2.5, baselineForCap * SCENARIO_DELTA_MAX_PCT);
    const delta = Math.max(-cap, Math.min(cap, rawDelta));
    // Skip if the shift is dust.
    if (Math.abs(delta) < 0.2) continue;
    // Apply the clamped delta to mid/low/high so the band stays
    // internally consistent with the surfaced factor delta.
    sp.mid = round(midBeforeBlend + delta, 1);
    sp.low = round(sp.low + delta, 1);
    sp.high = round(sp.high + delta, 1);
    appliedAny = true;
    // Defender label: if the assigned defender is the #2 because the
    // primary was filtered out due to injury, surface that context so
    // the cite reads "vs Ausar Thompson (Duren doubtful — using #2
    // defender)" instead of just "vs Ausar Thompson" (which confuses
    // anyone who knows the actual primary defender). Only fires for
    // tiers that mention the defender in matchDesc.
    const defenderLabel = (() => {
      const base = defenderName ?? "defender";
      if (preferredDefenderUnavailable && defenderName) {
        return `${base} (${preferredDefenderUnavailable.name} ${preferredDefenderUnavailable.reason} — using #2 defender)`;
      }
      return base;
    })();
    const matchDesc =
      scenario.matchType === "exact"
        ? `vs ${defenderLabel} with ${outNamesShort.join("/")} out`
        : scenario.matchType === "partial"
          ? `vs ${defenderLabel} with ${outNamesShort.join("/")} mostly out`
          : scenario.matchType === "defender-only"
            ? `vs ${defenderLabel} historically`
            : `with ${outNamesShort.join("/")} out`;
    sp.factors.push({
      label: "Scenario-matched baseline",
      delta,
      // Two decimals on `scenarioMean` so users can tell the value is
      // a real weighted mean and not a placeholder. With one decimal,
      // any value in [14.95, 15.05) displays as "15.0" — looked
      // suspiciously round in the field. Raw values are float, two
      // decimals exposes that (e.g. "14.97" vs "15.00").
      detail: `${scenario.samples} historical games ${matchDesc} averaged ${scenarioMean.toFixed(2)} ${sp.stat}; blended at ${(weight * 100).toFixed(0)}% weight → ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}`,
    });
  }
  return appliedAny;
}

// Post-processing pass that rescales emitted factors which represent
// matchup conditions ALREADY encoded in the recent baseline. Each
// projection's `mid` is anchored on the shooter's last-7 average; if
// the same opponent (or same home/away side) appears K times in those
// 7 games, K/7 of any opponent-specific or venue-specific factor is
// already baked into that mid. We scale those factors to their
// residual contribution and back-correct mid/low/high accordingly.
//
// Defender and teammate-out effects use their own exposure scaling
// (they were applied above with the baseline context); this function
// handles the inline factors emitted from `projectAllStats`.
function applyExposureScalingToInlineFactors(
  projections: StatProjection[],
  baseline: RecentBaselineContext | null,
  opponentTeamId: string,
  projectingHome: boolean,
): void {
  if (!baseline || baseline.games.length === 0) return;
  const oppExposure = exposureToOpponent(baseline, opponentTeamId);
  const homeExposure = exposureSameVenueSide(baseline, projectingHome);
  // Skip if nothing was repeated enough to matter.
  if (oppExposure < 0.15 && homeExposure < 0.15) return;

  // Factors whose effect represents the OPPONENT's tendencies. These
  // should scale by (1 − oppExposure) since the recent baseline
  // already encoded the same opponent's profile in the games where
  // they appeared.
  const OPP_LABELS = new Set<string>([
    "Owns this matchup",
    "Struggles vs this opponent",
    "Opponent leaks boards",
    "Opponent owns the glass",
    "Opponent leaks this stat",
    "Opponent stingy on this stat",
    "Leaky 3PT defense",
    "Tough 3PT defense",
    "High-passing offense",
    "Iso-heavy offense",
    "Fast-paced matchup",
    "Slow-paced matchup",
    // Added May 2026 audit — these were firing un-gated, double-counting
    // signals already in the recent baseline:
    //  - "Tough matchup" / "Favorable matchup": opponent zone-defense
    //    profile vs shooter's primary zone. Same defender exposure that
    //    the per-defender pair effect applies — without this gate, they
    //    stack on top of each other.
    //  - "Pace surplus (rebounds)" / "Pace surplus (assists)": volume
    //    bonus when both teams' season pace ≥ 100. Already overlaps
    //    with "Fast-paced matchup" and "Opponent leaks boards" above;
    //    triple-stack on rebound projections without this gate.
    "Tough matchup",
    "Favorable matchup",
    "Pace surplus (rebounds)",
    "Pace surplus (assists)",
  ]);
  // Zone-direction labels emit as "Stronger inside" / "Weaker corner3"
  // etc. — opponent-zone factors that should also scale by oppExposure.
  const isZoneFactor = (label: string): boolean =>
    /^(Stronger|Weaker) /.test(label);

  const oppResidual = Math.max(0, 1 - oppExposure);
  // Home/away currently has no dedicated label in the inline factors
  // (it's already partially baked into team_recentScoringAvg). If a
  // future emission adds one, scale via homeResidual here.
  const _homeResidual = Math.max(0, 1 - homeExposure);
  void _homeResidual;

  for (const sp of projections) {
    if (sp.factors.length === 0) continue;
    let cumulativeAdjust = 0;
    sp.factors = sp.factors.map((f) => {
      let scale = 1;
      if (OPP_LABELS.has(f.label) || isZoneFactor(f.label)) {
        scale = oppResidual;
      }
      if (scale === 1) return f;
      const newDelta = f.delta * scale;
      cumulativeAdjust += newDelta - f.delta;
      const exposureBit =
        oppExposure > 0
          ? ` · already in baseline ${Math.round(oppExposure * 100)}% → residual ${scale.toFixed(2)}`
          : "";
      return {
        label: f.label,
        delta: round(newDelta, 2),
        detail: f.detail + exposureBit,
      };
    });
    if (Math.abs(cumulativeAdjust) >= 0.05) {
      sp.mid = round(sp.mid + cumulativeAdjust, 1);
      sp.low = round(sp.low + cumulativeAdjust, 1);
      sp.high = round(sp.high + cumulativeAdjust, 1);
    }
  }
}

// Cheap canonicalization for matching free-text player names from
// sportsbook feeds against our roster. Drops accents, punctuation, and
// case so "Nikola Jokić" / "nikola jokic" / "Nikola Jokic" all collide.
function canonName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.'"`-]/g, "")
    .trim()
    .toLowerCase();
}

// Bump this when prose / prompt / template wording changes so cached
// analyses get auto-refreshed by games.ts's version-mismatch check.
// v3: dropped the "Bottom Line" section (rendered redundantly above prose).
// v4: stat-specific factors + per-stat last-N on StatProjection. Old cached
//     rows have only points factors / last-N, so non-points headlines
//     would show "PPG" data — invalidate to repopulate from new pipeline.
// v5: headshotUrl on every player projection so the UI can render NBA.com
//     player photos instead of plain initial circles.
// v6: theme-aware rationale colors + headshot fallback styling. No model
//     change, but a frontend re-render with no payload-shape change is
//     fine — bumping forces stale cached rows to reload anyway, which
//     makes sure missing v5 fields fill in for users who saw v4.
// v7: model upgrade — opponent-allowed-per-game factor (uses per-game
//     logs against this opponent), fixed unit scale on opponentReb /
//     teamAstPct (NBA returns 0–1 fractions, not percentages), and
//     Monte Carlo simulation (2000 draws) replacing the deterministic
//     variance band. Old v6 cached rows have linear-band ranges and no
//     opponent-allowed factor, so bump invalidates everything.
// v8: deeper analysis — added league-wide team ranks and per-contributor
//     splits vs top-tier / bottom-tier defenses to the Claude payload,
//     plus new "Defensive Profile" and "Player Matchups" sections in the
//     prompt. Old cached prose lacks both sections so bump forces refresh.
// v9: stub player names ("NBA Player 1628969") in the players table were
//     fixed to real names. Cached projections baked the stub strings in,
//     so bump invalidates them and the next view will regenerate with
//     the corrected names.
// v10: per-stat sportsbook prop lines now captured at projection time and
//     embedded as `bookLine` on each StatProjection. Lets the admin tab
//     grade against the actual line that was live when the model picked,
//     instead of falling back to season baseline as a proxy. Old cached
//     rows lack `bookLine`, so admin grading falls through to the proxy
//     for them — bump triggers regen so new cached rows have real lines.
// v12: feature optimization round — added rest-days/B2B factor, implied
//      team-total volume factor, blowout-risk factor; consolidated the
//      "Recent form up" + "Hot last 3" double-counting into a single
//      blended recency factor; tightened vs-opponent sample threshold from
//      2→3 games. Long-form analysis now also receives per-36, shooting
//      efficiency last-10, and exact hit-rate over the current book line
//      as narrative-only signals (don't affect the projection numbers).
// v13: rest-day computation switched from raw ms-floor to calendar-day
//      diff in US/Eastern. Floor approach was incorrectly flagging Mon→Wed
//      as B2B (real rest was ~46h but floor(1.83 days)=1 tripped the
//      threshold). `daysOfRest` semantics also updated to NBA convention
//      (rest days = calendar diff − 1; B2B = 0 rest days).
// v14: last-N baseline windows switched from arithmetic mean to median
//      so a single 40-pt outlier doesn't drag a role player's last-7
//      from 10 PPG to 14 PPG and flip an under into an over. Affects
//      the projection baseline AND the heating-up acceleration factor
//      (which now compares median-vs-median so a one-game outburst
//      can't fire a false-positive trend signal). Cached rows must
//      regenerate to pick up the new central-tendency math.
// v15: per-factor calibration. Each emitted factor's delta now gets
//      multiplied by its empirical scale (Bayesian-shrunk avgActual
//      / avgPredicted from reconciled past picks), so factors that
//      historically overshoot get shrunk and factors that undershoot
//      get amplified. Cold start passes corrections through as
//      identity (scale = 1) until at least 5 reconciled fires of
//      that factor exist. Cached rows regenerate.
// v16: removed the "Well-rested" factor (2-3 days off is the modal
//      NBA schedule and shouldn't show up as a "+" factor — only
//      back-to-back is a real signal worth flagging). Game-level
//      total/margin calibration is now context-aware: instead of a
//      single rigid scalar offset, we fit pace-slope and B2B-effect
//      coefficients on top of the global offset so the correction
//      scales with the actual matchup context (fast-paced game in
//      a B2B gets a different adjustment than a slow rested game).
//      Each contextual coefficient is Bayesian-shrunk toward zero
//      until ≥10 reconciled samples exist.
// v17: a bundle of accuracy-tightening fixes to address the
//      Dosunmu/McDaniels/closeout cluster of issues:
//      - PRA composition reordered so it inherits already-calibrated
//        component factors (was double-counting raw deltas via
//        prefixed labels that missed the corrections-dictionary
//        lookup). PRA mid now equals points + reb + ast.
//      - Per-factor calibration MIN_FIRES bumped 5→15 and SCALE_MIN
//        floored at 0 (was −0.25). Stops the calibrator from
//        flipping factor signs off small samples (8-pick "Closeout
//        ×−0.25" was a noise artifact).
//      - Volume-absorber bucket expands to top-4 when ≥2 stars are
//        out (was always 3); emit threshold dropped 0.5→0.3 to match
//        noise floor used elsewhere; a shots30d-based proxy
//        impact-value substitutes when impactByPlayer has 0 for a
//        legitimate rotation player (e.g. DiVincenzo).
//      - Points projection now emits "Production scales with
//        minutes" via the same heavy/light-min split logic that
//        rebounds/assists already use. Closes the gap that
//        understated McDaniels-shaped wings.
//      - Players listed `out`/`doubtful` are filtered from the
//        playerProjections array instead of being projected as if
//        they're playing.
// v18: split aggregations (vsOpponent, home, away, heavyMinutes,
//      lightMinutes) switched from arithmetic mean to MEDIAN at n≥7 —
//      same outlier-robust treatment the last7/last10 baselines
//      already use. A single 32-pt outburst was leaking ~1 PPG into
//      the road / heavy-min split inputs and ~0.6 PPG into the final
//      points projection through factor stacking. Median is unbiased
//      to either tail; we tried a symmetric trimmed mean first and
//      it actually nudged values UP for right-tailed scoring
//      distributions (more 4-pt floors than 32-pt ceilings, so
//      trimming both tails removes more from below than above).
//      Smaller samples (n<7) keep the plain mean. Minutes stay as
//      plain mean (used as a cap downstream).
// v19: variance-aware shrinkage. Per-stat coefficient of variation (CV
//      = stdev/mean over last 10 played games) is now computed and
//      used to pull the projection mid toward the player's last-10
//      median when CV exceeds 0.25. Below 0.25 (Jokić ~0.19, McDaniels
//      ~0.19) nothing changes. Above (Pritchard ~0.33, Naz Reid ~0.30,
//      Dosunmu ~0.38) the mid is pulled toward the median by 0–40% of
//      the gap, capped at 15% of baseline. Addresses the case where
//      two players have the same expected value but very different
//      consistency — a 26.8 mid on a player who oscillates 14↔41 is
//      not the same bet as on a player who lands 24–29 every night.
//      An "Inconsistency penalty" factor row is emitted when the
//      shrinkage fires so the rationale stays auditable.
// v20: variance shrinkage tuned more aggressive after the v19
//      treatment was insufficient at preventing one-good-game
//      leakage on spiky players:
//      - Threshold 0.25 → 0.20 (catches moderately spiky players)
//      - Slope 2.0 → 2.5 (rate climbs faster above threshold)
//      - Max rate 0.40 → 0.60 (worst-case spiky players get pulled
//        60% instead of 40%)
//      - Anchor switched from `last-10 median` to `min(last-10
//        median, baseline)`. For a hot player whose recent run
//        lifted the median above baseline, the median itself was
//        inflated by the same hot games we're trying to discount —
//        anchoring at the longer-window baseline gives shrinkage
//        somewhere meaningful to pull toward.
//      - Absolute cap 15% → 25% of baseline so genuinely-wide
//        mid-vs-anchor gaps can take a real hit.
// v23: per-factor calibration is now stat-aware. "Heating up" on
//      points and "Heating up" on rebounds get separate scales —
//      the underlying noise structure differs between stats and
//      lumping them together meant a noisy points-trend signal was
//      shrinking rebound calibration unfairly. Stat-scoped scales
//      kick in at MIN_FIRES per (stat, label); below that we still
//      fall back to the cross-stat aggregate so newly-introduced
//      factors aren't flying blind. No backwards-compat break for
//      existing callers — the apply path uses the new
//      `resolveCorrection()` helper.
// v22: contributor cutoff expanded from top-5 → top-7 so probable
//      starters returning from injury (Embiid day-to-day, etc.)
//      whose shots30d count was depressed by missed games still
//      appear in the projection grid. Also: only filter `out`
//      players from projections, no longer drop `doubtful`. 50% of
//      doubtful players still suit up; 75% of questionables do.
//      Filtering them was hiding real bets.
// v21: split-aggregation median floor dropped from n≥7 to n≥4.
//      Playoff splits (vs-opponent, home, road within a single
//      playoff series) routinely sit at n=4-6, exactly where one
//      outlier game inflates the bucket's mean the most. At n=4 the
//      median is the avg of the 2nd and 3rd sorted values — both of
//      which exclude the extreme top-and-bottom games — so it
//      remains outlier-robust at small samples. Considered switching
//      the recent baseline from median to trimmed mean (drop top
//      game) but rejected: asymmetric top-trim systematically
//      underestimates genuinely improving players, the exact case
//      the user wants protected. Median + variance penalty already
//      handle the bimodal player case.
// v26 (May 2026) — strengthened anti-hallucination rules in the
// MATCHUP_SYSTEM_PROMPT to forbid Claude from reconstructing
// aggregate stats from individual game scores. Previously surfaced as
// e.g. "Reaves averages 15.5 over 4 games" when actual was 17.5.
// Bumping the version here forces all cached MAs to regenerate with
// the new prompt on next read.
const PLAYER_PROJECTION_VERSION = "v31";

// ---------------------------------------------------------------------------
// Team context + projection helpers
//
// Purpose: feed the Claude prompt the additional signals needed to talk about
// margin, total, and individual players — things the existing zone data alone
// can't answer. ELO drives the point-margin projection (NBA tuning: ~28 ELO
// ≈ 1 point of MOV); scoring averages drive the total.
// ---------------------------------------------------------------------------

interface AdvancedStatsSnapshot {
  scope: string;
  gamesPlayed: number;
  offRating: number; // points per 100 possessions
  defRating: number;
  netRating: number;
  pace: number; // possessions per 48 minutes
  tsPct: number | null;
  efgPct: number | null;
  astPct: number | null;
  tovPct: number | null;
  orebPct: number | null;
  drebPct: number | null;
}

// Per-game averages for a slice of a player's log (vs-opponent, home, away,
// heavy/light minutes). All fields are simple per-game means over the games
// in that slice. `sample` is the number of games the slice covers — anything
// under ~3 should be treated as noisy.
interface PerStatSplit {
  points: number;
  rebounds: number;
  assists: number;
  threes: number;
  minutes: number;
  sample: number;
  // Per-stat stddev — used downstream by the home/road significance
  // gate to compute a t-statistic (gap / pooled-SE). Undefined on
  // n<2 buckets; callers should fall back to a sample-only check.
  pointsStdDev?: number;
  reboundsStdDev?: number;
  assistsStdDev?: number;
  threesStdDev?: number;
}

interface TeamContext {
  teamId: string;
  teamName: string;
  elo: number | null;
  form: { wins: number; losses: number; avgMargin: number; sampleSize: number };
  scoring: {
    avgPointsFor: number; // 200-day average
    avgPointsAgainst: number;
    // Last-10 team-only points average. Drives the "Low/High-total
    // game" factor — replacement for the (broken) season-average
    // comparator that fired the factor on virtually every projection.
    recentPointsForAvg: number;
    sampleSize: number;
    // Team-specific PRIORS for projection anchoring. These capture the
    // team's actual game environment: their average final-score TOTAL
    // (their points + opponent's points) over recent games. This is the
    // single most predictive signal for projecting THIS game's total —
    // far better than the league-average prior, which is biased high
    // for tank teams and low for elite offenses.
    recentGameTotalAvg: number; // last 10 games: avg of (homeScore + awayScore)
    recent5GameTotalAvg: number; // last 5 games: same — captures hot/cold streaks
    seasonGameTotalAvg: number; // 200-day equivalent
  };
  pace: { shotsPerGame: number; sampleSize: number }; // proxy for possessions; league avg ~88
  // Real NBA.com advanced stats — pulled from stats.nba.com via the
  // nbaAdvancedStats ingest. Per-100-possession ratings + true pace.
  // Null when the team hasn't been ingested yet (cold start) — projection
  // falls back to PPG-based math in that case.
  //
  // Two regimes ingested in parallel: regular season + playoffs. The
  // playoff scopes return empty rowSets during the regular season
  // (NBA.com Stats endpoint behavior — fine, fallback handles it).
  // For playoff projections blendAdvancedSnapshot() does a Bayesian
  // cold-start blend between regimes to handle round 1 sparse data.
  advanced?: {
    season?: AdvancedStatsSnapshot;
    last15?: AdvancedStatsSnapshot;
    last5?: AdvancedStatsSnapshot;
    playoffsSeason?: AdvancedStatsSnapshot;
    playoffsLast15?: AdvancedStatsSnapshot;
    playoffsLast5?: AdvancedStatsSnapshot;
  };
  topContributors: Array<{
    playerId: string;
    name: string;
    headshotUrl: string | null;
    // Position string from the Player table — coarse "G" / "F" / "C" or
    // hyphenated combos like "G-F". Used by the usage-redistribution
    // pass to find same-position backups when a star sits.
    position: string | null;
    shots30d: number;
    makes30d: number;
    roughPpg: number; // baseline points projection anchor before matchup deltas
    // baselinePpg is now anchored on last-7 (with season as a regression
    // target). Sportsbooks price props on the last week or two of form,
    // and recent-form-derived baselines correlate measurably better
    // with actual prop outcomes than season averages — particularly
    // for role players whose minutes shift game to game.
    baselinePpg: number;
    ppgSeason: number;
    ppgLast15: number;
    ppgLast10: number;
    ppgLast7: number;
    ppgLast5: number;
    ppgLast3: number;
    // minutesPerGame / reboundsPerGame / assistsPerGame /
    // threesMadePerGame are now the LAST-7 averages (with season
    // fallback when the log sample is thin). seasonMinutesPerGame
    // etc. preserve the long-term anchors for drift checks and the
    // minutes-cap sanity check.
    minutesPerGame: number;
    minutesLast10: number;
    minutesLast7: number;
    seasonMinutesPerGame: number;
    gamesAppeared: number;
    primaryZone: string | null;
    primaryZoneShare: number;
    // Multi-stat baselines (last-7 with season fallback) for projecting non-points props.
    reboundsPerGame: number;
    assistsPerGame: number;
    threesMadePerGame: number | null;
    seasonReboundsPerGame: number;
    seasonAssistsPerGame: number;
    seasonThreesMadePerGame: number | null;
    // Per-stat last-N averages from per-game logs. last7 drives the
    // primary baseline; last10 / last5 / last3 are kept as drift
    // signals for the "Recent form" factor.
    recent: {
      // Points carries companion mean values for the cooling-off
      // detector — see the comment where these are populated. Other
      // stats stick with median-only because their distributions are
      // less spiky and the medians are already informative.
      points: {
        last10: number;
        last7: number;
        last5: number;
        last3: number;
        last3Mean: number;
        last7Mean: number;
        cvL10: number;
      };
      rebounds: { last10: number; last7: number; last5: number; last3: number; cvL10: number };
      assists: { last10: number; last7: number; last5: number; last3: number; cvL10: number };
      threes: { last10: number; last7: number; last5: number; last3: number; cvL10: number };
    };
    // Game-context splits, computed against tonight's specific matchup.
    // Each split is null when there's no data for that bucket. The pattern
    // expert handicappers lean on: a player's averages vs THIS opponent,
    // at home vs on the road, and on heavy-minutes nights vs not. These let
    // us layer "Wembanyama averages 28 PPG vs OKC over 4 games, 6 above
    // his season line" type adjustments on top of the league-wide priors.
    splits: {
      vsOpponent: PerStatSplit | null;
      home: PerStatSplit | null;
      away: PerStatSplit | null;
      // Career-window (18-month) home/away splits — used as the Bayesian
      // prior in the home/road factor. Decayed/capped at projection
      // time so career data weights like ~30 games of evidence.
      careerHome: PerStatSplit | null;
      careerAway: PerStatSplit | null;
      heavyMinutes: PerStatSplit | null; // games at or above (avg + 1)
      lightMinutes: PerStatSplit | null; // games below (avg − 1)
      heavyMinutesThreshold: number; // floor used for heavyMinutes bucket
      lightMinutesThreshold: number; // ceiling used for lightMinutes bucket
      // 2-way intersection splits — captures expert-style "vs this
      // opponent AT home" / "vs this opponent ON the road" conditioning.
      // Sparse (typically 2-6 games per bucket), so the factor that uses
      // these is heavily Bayesian-shrunk to avoid over-fitting to small
      // samples. When these match a strong pattern AND the broader
      // vsOpponent split agrees, the factor delivers signal that
      // additive single-axis splits would miss.
      vsOpponentHome: PerStatSplit | null;
      vsOpponentAway: PerStatSplit | null;
    };
  }>;
  // zones indexed by zone name → ePts this team allows (from defense tendencies)
  defenseByZone: Record<string, { ePts: number; share: number }>;
  impactByPlayer: Record<string, number>; // playerId → impactValue, for injury cross-ref
  // Per-game stats this team has allowed to opposing TEAMS (sum of opp
  // players) over the recent window. Powers the opponent-allowed factor on
  // each prop type: a team that allows 28 APG to opponents (vs league ~25)
  // should bump a primary playmaker's assists projection.
  allowedRates: {
    points: number;
    rebounds: number;
    assists: number;
    threes: number;
    sample: number; // number of games this rate is averaged over
  };
  // Rest context for tonight — pro cappers weight this heavily because
  // back-to-backs measurably depress production (especially for older stars
  // and big-minute role players). Null when we have no prior game in the
  // recent window (start of season or fresh ingest).
  rest: {
    daysOfRest: number | null; // calendar days since prior completed game
    isBackToBack: boolean;     // 0-day rest = played yesterday
    isWellRested: boolean;     // 3+ days off
  };
}

// Internal: blend the three regular-season scopes (season / last15 /
// last5) into one snapshot. Same 30/45/25 weights as before. Returns
// null when no scope is present so the caller can fall back to a
// PPG-based path.
function blendRegularSeasonSnapshot(
  advanced?: TeamContext["advanced"],
): AdvancedStatsSnapshot | null {
  if (!advanced) return null;
  const last15 = advanced.last15;
  const last5 = advanced.last5;
  const season = advanced.season;
  if (!last15 && !last5 && !season) return null;
  const w15 = last15 ? 0.45 : 0;
  const w5 = last5 ? 0.25 : 0;
  const wSeason = season ? 0.3 : 0;
  const totalW = w15 + w5 + wSeason || 1;
  const pick = (field: (snapshot: AdvancedStatsSnapshot) => number): number =>
    ((last15 ? field(last15) * w15 : 0) +
      (last5 ? field(last5) * w5 : 0) +
      (season ? field(season) * wSeason : 0)) /
    totalW;
  const ref = last15 ?? last5 ?? season!;
  return {
    scope: "blended",
    gamesPlayed: ref.gamesPlayed,
    offRating: pick((s) => s.offRating),
    defRating: pick((s) => s.defRating),
    netRating: pick((s) => s.netRating),
    pace: pick((s) => s.pace),
    tsPct: ref.tsPct,
    efgPct: ref.efgPct,
    astPct: ref.astPct,
    tovPct: ref.tovPct,
    orebPct: ref.orebPct,
    drebPct: ref.drebPct,
  };
}

// Internal: same blend but for the playoff-scope snapshots. Returns
// null when no playoff data is available (regular season, or before
// the team has played any playoff games).
function blendPlayoffSnapshot(
  advanced?: TeamContext["advanced"],
): AdvancedStatsSnapshot | null {
  if (!advanced) return null;
  const last15 = advanced.playoffsLast15;
  const last5 = advanced.playoffsLast5;
  const season = advanced.playoffsSeason;
  if (!last15 && !last5 && !season) return null;
  const w15 = last15 ? 0.45 : 0;
  const w5 = last5 ? 0.25 : 0;
  const wSeason = season ? 0.3 : 0;
  const totalW = w15 + w5 + wSeason || 1;
  const pick = (field: (snapshot: AdvancedStatsSnapshot) => number): number =>
    ((last15 ? field(last15) * w15 : 0) +
      (last5 ? field(last5) * w5 : 0) +
      (season ? field(season) * wSeason : 0)) /
    totalW;
  const ref = last15 ?? last5 ?? season!;
  return {
    scope: "playoffs_blended",
    gamesPlayed: ref.gamesPlayed,
    offRating: pick((s) => s.offRating),
    defRating: pick((s) => s.defRating),
    netRating: pick((s) => s.netRating),
    pace: pick((s) => s.pace),
    tsPct: ref.tsPct,
    efgPct: ref.efgPct,
    astPct: ref.astPct,
    tovPct: ref.tovPct,
    orebPct: ref.orebPct,
    drebPct: ref.drebPct,
  };
}

// Public: regime-aware advanced-stats blend.
//
// For RS games (or when isPlayoff is false), returns the regular-season
// blend unchanged. For playoff games, applies a Bayesian cold-start
// ramp between playoff and RS scopes:
//
//   playoff_weight = n_playoff_gp / (n_playoff_gp + 8)
//   final = playoff_weight * playoffBlend + (1 - playoff_weight) * rsBlend
//
// The K=8 prior pulls toward RS until the playoff sample exceeds
// roughly 8 games (mid-second-round). With 0 playoff games the formula
// reduces to RS-only; with 16 games it's 67% playoff / 33% RS; with 30
// games (deep playoff run) it's ~79% playoff. This handles round 1
// gracefully and sharpens through the bracket.
//
// For play-in games (`005` externalIds), callers should pass
// isPlayoff=false — those games have RS character despite the
// "playoffs" label, and NBA.com's Playoffs SeasonType doesn't include
// them. (See `isPlayoff` detection at line 517 — note that line treats
// 005 as playoff for OTHER purposes; this one is regime-specific.)
function blendAdvancedSnapshot(
  advanced?: TeamContext["advanced"],
  isPlayoff = false,
): AdvancedStatsSnapshot | null {
  const rs = blendRegularSeasonSnapshot(advanced);
  if (!isPlayoff) return rs;

  const po = blendPlayoffSnapshot(advanced);
  if (!po) return rs; // No playoff data yet — fall back to RS unchanged.
  if (!rs) return po; // Symmetric edge case: RS missing but playoffs present.

  // Bayesian blend. Use the playoff `gamesPlayed` count from whichever
  // scope is most representative — `playoffs_season` is canonical
  // (full-window count). Falls back to whatever's present.
  const nPlayoff =
    advanced?.playoffsSeason?.gamesPlayed ??
    advanced?.playoffsLast15?.gamesPlayed ??
    advanced?.playoffsLast5?.gamesPlayed ??
    0;
  const PLAYOFF_PRIOR_K = 8;
  const wPlayoff = nPlayoff / (nPlayoff + PLAYOFF_PRIOR_K);
  const wRs = 1 - wPlayoff;

  return {
    scope: `blended_playoff_${nPlayoff}gp`,
    gamesPlayed: nPlayoff,
    offRating: po.offRating * wPlayoff + rs.offRating * wRs,
    defRating: po.defRating * wPlayoff + rs.defRating * wRs,
    netRating: po.netRating * wPlayoff + rs.netRating * wRs,
    pace: po.pace * wPlayoff + rs.pace * wRs,
    // Shooting / usage % rates carry over from the playoff snapshot
    // since these are already team-level rates that capture the
    // playoff scoring environment well even at small samples.
    tsPct: po.tsPct ?? rs.tsPct,
    efgPct: po.efgPct ?? rs.efgPct,
    astPct: po.astPct ?? rs.astPct,
    tovPct: po.tovPct ?? rs.tovPct,
    orebPct: po.orebPct ?? rs.orebPct,
    drebPct: po.drebPct ?? rs.drebPct,
  };
}

// Last-7 is the primary projection anchor — closer to how sportsbooks
// price props, which lean heavily on the last week or two. Season
// average is kept as a regression target so a player coming off three
// hot games can't slam the projection +8 PPG above his level. Below 3
// logged games (cold start, return from long injury) we fall back to
// season since last-7 is too thin to trust.
// Per-stat drift-cap configuration. Fix 3.1 (May 2026 audit):
// generalized buildPlayerBaseline so rebounds/assists/threes get the
// same sample-weighted blend + drift-cap treatment that points has had,
// rather than raw weighted-median (which had no shrinkage and let a
// hot 3-game last-7 fully replace the season). Per-stat caps reflect
// distribution differences:
//   - points: heavy-tailed but season-anchored — tight 22% / loose 40%
//   - rebs/ast: more role-shift driven than points but still anchored
//     to season (28% / 45%)
//   - threes: highest natural CV (Curry-style hot streaks are real and
//     repeatable) — wider 50% / 70% so genuine streaks are not
//     shrunk away
// Min floors prevent the cap from being absurdly tight at small
// baselines (e.g. 22% of 1 reb is 0.2, far too tight).
const STAT_BASELINE_CAPS: Record<
  "points" | "rebounds" | "assists" | "threes",
  { tightPct: number; loosePct: number; minFloor: number; tiltCap: number }
> = {
  points: { tightPct: 0.22, loosePct: 0.40, minFloor: 3.5, tiltCap: 1.5 },
  rebounds: { tightPct: 0.28, loosePct: 0.45, minFloor: 1.5, tiltCap: 0.7 },
  assists: { tightPct: 0.28, loosePct: 0.45, minFloor: 1.5, tiltCap: 0.7 },
  // Threes: loose cap tightened 0.70 → 0.55 + minFloor 1.0 → 1.2 in
  // May 2026 audit. The prior loose cap let a single 6-three explosion
  // on a 1.5-3PG player drive baseline to 2.55 via clearRegime
  // (deviation > 25% triggers loosePct). With 0.55 cap, max shift is
  // 0.83 threes — preserves real role evolution while suppressing
  // single-game noise.
  threes: { tightPct: 0.50, loosePct: 0.55, minFloor: 1.2, tiltCap: 0.5 },
};

function buildStatBaseline(
  stat: "points" | "rebounds" | "assists" | "threes",
  values: {
    season: number;
    last10: number;
    last7: number;
    last5: number;
    last3: number;
    last7Sample: number;
  },
): number {
  const { season, last10, last7, last5, last3 } = values;
  const sample = values.last7Sample;

  // Cold start: not enough recent games. Anchor on whatever long-term
  // signal we have so we don't return 0.
  if (sample < 3 || last7 <= 0) {
    return last10 > 0 ? last10 : last5 > 0 ? last5 : season;
  }

  // Sample-weighted last-7: when we have all 7 games it's worth ~85%
  // of the blend; with only 3 games scales down to ~60% so a tiny hot
  // sample still doesn't dominate. The remainder regresses toward
  // season.
  const last7Weight = season > 0 ? Math.min(0.85, 0.40 + sample * 0.07) : 1;
  let baseline = season > 0 ? last7 * last7Weight + season * (1 - last7Weight) : last7;

  // Acceleration tilt: if the last 3 are diverging from last-7, nudge
  // the projection in that direction. Capped so a single outlier game
  // can't dominate. (For points the May 2026 V4 audit suppressed the
  // factor-side "Heating up" emit because of anti-signal; the tilt is
  // the deliberate residual heating signal — see Chesterton review.)
  const cfg = STAT_BASELINE_CAPS[stat];
  if (last3 > 0) {
    baseline += clamp((last3 - last7) * 0.15, -cfg.tiltCap, cfg.tiltCap);
  }

  if (baseline <= 0) {
    baseline = last7 || last5 || last10 || season || last3 || 0;
  }
  // Drift cap relative to season. Two regimes:
  //   - Tight (default): protect against 1-week injury blips or
  //     2-game heater outliers
  //   - Loose (clear regime): when sample is FULL (≥6) AND last7
  //     deviates from season by ≥25% — that's not noise, it's a
  //     coaching change / role shift / post-injury form
  const fallbackAnchor = season > 0 ? season : last7;
  const seasonDeviation = season > 0 ? Math.abs(last7 - season) / season : 0;
  const clearRegime = sample >= 6 && seasonDeviation >= 0.25;
  const driftPct = clearRegime ? cfg.loosePct : cfg.tightPct;
  const maxDrift = Math.max(cfg.minFloor, fallbackAnchor * driftPct);
  return clamp(baseline, fallbackAnchor - maxDrift, fallbackAnchor + maxDrift);
}

// Backward-compatible wrapper — points-only signature. Existing callers
// pass `ppg*` field names; preserve them but route through the new
// generalized path.
function buildPlayerBaseline(values: {
  ppgSeason: number;
  ppgLast10: number;
  ppgLast7: number;
  ppgLast5: number;
  ppgLast3: number;
  last7Sample: number;
}): number {
  return buildStatBaseline("points", {
    season: values.ppgSeason,
    last10: values.ppgLast10,
    last7: values.ppgLast7,
    last5: values.ppgLast5,
    last3: values.ppgLast3,
    last7Sample: values.last7Sample,
  });
}

async function buildTeamContext(
  prisma: PrismaClient,
  teamId: string,
  asOf: Date,
  // Tonight's matchup context — needed so we can carve each player's recent
  // logs into the buckets handicappers actually price (vs THIS opponent;
  // performance at home vs on the road from THIS team's perspective).
  // Optional so existing call paths that don't yet pass it (template-only
  // codepaths) keep working — splits just come back null in that case.
  matchup?: { opponentTeamId: string; isHome: boolean },
  // Fix 3.3: regime tag for tonight's game. When tonight is a playoff
  // game, downweight regular-season logs in the recent baseline so a
  // player's playoff sample (typically 5-15 games) gets ~Bayesian-blend
  // weight against the larger RS pool. Defaults to `false` (RS) so
  // existing template/admin call paths that don't pass a target game
  // keep their current behavior.
  isPlayoffTargetGame: boolean = false,
): Promise<TeamContext> {
  const team = await prisma.team.findUnique({ where: { id: teamId }, select: { name: true } });
  const [eloRow, recentGames, roster, advancedRows, playerStatsRows, careerGameLogs] = await Promise.all([
    prisma.eloRating.findUnique({ where: { teamId }, select: { rating: true } }),
    prisma.game.findMany({
      where: {
        OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
        homeScore: { not: null },
        awayScore: { not: null },
        date: { lt: asOf },
      },
      orderBy: { date: "desc" },
      take: 10,
      select: {
        date: true,
        homeTeamId: true,
        awayTeamId: true,
        homeScore: true,
        awayScore: true,
      },
    }),
    prisma.player.findMany({
      where: { teamId },
      select: { id: true, externalId: true, firstName: true, lastName: true, impactValue: true, position: true },
    }),
    prisma.teamAdvancedStats.findMany({
      where: { teamId },
      select: {
        scope: true,
        gamesPlayed: true,
        offRating: true,
        defRating: true,
        netRating: true,
        pace: true,
        tsPct: true,
        efgPct: true,
        astPct: true,
        tovPct: true,
        orebPct: true,
        drebPct: true,
      },
    }),
    prisma.playerStats.findMany({
      where: { player: { teamId } },
      select: {
        playerId: true,
        scope: true,
        pointsPerGame: true,
        gamesPlayed: true,
        minutesPerGame: true,
        reboundsPerGame: true,
        assistsPerGame: true,
        threesMadePerGame: true,
      },
    }),
    // Career window: 18 months back. Used as a Bayesian prior for
    // home/road splits — Edwards has hundreds of career games, so the
    // career split has high effective N and stabilizes a noisy
    // current-season split. Decayed/capped at projection time so
    // career data acts like ~30 games of evidence rather than dominating.
    //
    // The 120-day "recent" window (bumped 75 → 120 for home/road split
    // sample size) used to be its own query, but it's a strict subset
    // of this one — same finished-game + asOf bounds, narrower gte —
    // so it's now derived in memory below instead of re-reading ~25%
    // of the same rows in a second round-trip. The select is the union
    // of what both windows need.
    prisma.playerGameLog.findMany({
      where: {
        player: { teamId },
        game: {
          date: { lt: asOf, gte: new Date(asOf.getTime() - 540 * 86_400_000) },
          // CRITICAL: only include FINISHED games. Without this filter,
          // a game that's tipped off but hasn't ended yet (homeScore
          // still null because NBA Stats hasn't sent the final box) can
          // leak into the player's "recent games" baseline + vs-
          // opponent split. User-visible symptom: "vs TOR May 3" with
          // mid-game stats appearing in the projection panel for a
          // game that hasn't ended. The game's partial PlayerGameLog
          // row gets ingested mid-game and pollutes the projection.
          homeScore: { not: null },
          awayScore: { not: null },
        },
      },
      orderBy: { game: { date: "desc" } },
      select: {
        playerId: true,
        // gameId is needed by the defender-residual baseline neutralizer
        // (defenderResidualBaseline.ts) — match each log to its
        // PlayerDefenderMatchup rows for the dominant-defender lookup.
        gameId: true,
        points: true,
        rebounds: true,
        assists: true,
        threesMade: true,
        minutes: true,
        // FT volume — used by the FTr × ref-crew factor and to detect
        // high-FTr scorers (Embiid, Giannis, SGA) who absorb a
        // disproportionate share of crew foul-rate effects.
        ftAttempted: true,
        fgAttempted: true,
        // Game context — needed for splits (vs this opponent / home /
        // away / minutes-conditional). Cheap join since the row is already
        // being read. externalId is added (Fix 3.3) so we can bucket logs
        // by regime (regular season / playoff) without an extra query.
        game: {
          select: {
            date: true,
            externalId: true,
            homeTeamId: true,
            awayTeamId: true,
          },
        },
      },
    }),
  ]);
  // Recent (120-day) rows, carved out of the career window in memory.
  // The gte bound matches the old standalone query exactly (inclusive),
  // and filtering the date-desc list preserves its ordering — same rows,
  // same order, one query instead of two.
  const recentLogCutoffMs = asOf.getTime() - 120 * 86_400_000;
  const playerGameLogs = careerGameLogs.filter(
    (row) => row.game.date.getTime() >= recentLogCutoffMs,
  );

  const playerById = new Map(roster.map((p) => [p.id, p]));
  const impactByPlayer: Record<string, number> = {};
  for (const p of roster) if (p.impactValue) impactByPlayer[p.id] = p.impactValue;

  // Index NBA.com advanced stats by scope.
  const advanced: TeamContext["advanced"] = {};
  for (const a of advancedRows) {
    const snapshot: AdvancedStatsSnapshot = {
      scope: a.scope,
      gamesPlayed: a.gamesPlayed,
      offRating: a.offRating,
      defRating: a.defRating,
      netRating: a.netRating,
      pace: a.pace,
      tsPct: a.tsPct,
      efgPct: a.efgPct,
      astPct: a.astPct,
      tovPct: a.tovPct,
      orebPct: a.orebPct,
      drebPct: a.drebPct,
    };
    if (a.scope === "season") advanced.season = snapshot;
    else if (a.scope === "last15") advanced.last15 = snapshot;
    else if (a.scope === "last5") advanced.last5 = snapshot;
    else if (a.scope === "playoffs_season") advanced.playoffsSeason = snapshot;
    else if (a.scope === "playoffs_last15") advanced.playoffsLast15 = snapshot;
    else if (a.scope === "playoffs_last5") advanced.playoffsLast5 = snapshot;
  }

  // Recent form + recent-game total averages. Tracking the actual final
  // total (home + away points) of each recent game gives us the team's
  // real scoring environment, which is the strongest single signal for
  // projecting tonight's total. A tank team in a slow stretch will have
  // a low recentGameTotalAvg even if their season-long avg is closer to
  // league average — and that's exactly what we want to anchor on.
  let wins = 0;
  let losses = 0;
  let marginSum = 0;
  let recent10Total = 0;
  let recent10PtsFor = 0;
  let recent5Total = 0;
  let recent5Count = 0;
  for (let i = 0; i < recentGames.length; i++) {
    const g = recentGames[i];
    const isHome = g.homeTeamId === teamId;
    const self = isHome ? g.homeScore! : g.awayScore!;
    const opp = isHome ? g.awayScore! : g.homeScore!;
    if (self > opp) wins++;
    else losses++;
    marginSum += self - opp;
    recent10Total += self + opp;
    recent10PtsFor += self;
    if (i < 5) {
      recent5Total += self + opp;
      recent5Count++;
    }
  }
  const form = {
    wins,
    losses,
    avgMargin: recentGames.length ? round(marginSum / recentGames.length, 1) : 0,
    sampleSize: recentGames.length,
  };

  // Season-average scoring (broader sample).
  const seasonGames = await prisma.game.findMany({
    where: {
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
      homeScore: { not: null },
      awayScore: { not: null },
      date: { lt: asOf, gte: new Date(asOf.getTime() - 200 * 86_400_000) },
    },
    select: { homeTeamId: true, awayTeamId: true, homeScore: true, awayScore: true },
  });
  let ptsFor = 0;
  let ptsAgainst = 0;
  let seasonTotalSum = 0;
  for (const g of seasonGames) {
    const isHome = g.homeTeamId === teamId;
    ptsFor += isHome ? g.homeScore! : g.awayScore!;
    ptsAgainst += isHome ? g.awayScore! : g.homeScore!;
    seasonTotalSum += g.homeScore! + g.awayScore!;
  }
  const scoring = {
    avgPointsFor: seasonGames.length ? round(ptsFor / seasonGames.length, 1) : 0,
    avgPointsAgainst: seasonGames.length ? round(ptsAgainst / seasonGames.length, 1) : 0,
    // Last-10 team-only scoring average. The "Low/High-total game"
    // factor used to compare implied team total against the 200-day
    // SEASON average — a meaningfully wrong baseline because Vegas
    // lines already price in opponent / pace / current form, so the
    // gap was systematically large and the "Low-total game" factor
    // fired on almost every game even when the line was reasonable.
    // Using the last-10 average makes the factor only fire when
    // Vegas's number genuinely diverges from the team's RECENT
    // scoring environment.
    recentPointsForAvg: recentGames.length
      ? round(recent10PtsFor / recentGames.length, 1)
      : 0,
    sampleSize: seasonGames.length,
    recentGameTotalAvg: recentGames.length ? round(recent10Total / recentGames.length, 1) : 0,
    recent5GameTotalAvg: recent5Count ? round(recent5Total / recent5Count, 1) : 0,
    seasonGameTotalAvg: seasonGames.length ? round(seasonTotalSum / seasonGames.length, 1) : 0,
  };

  // Top contributors — uses the Shot table for SHOT VOLUME and PRIMARY ZONE
  // (those are accurate from PBP), but pulls real PPG from NBA.com's
  // PlayerStats table. Without real PPG, the old "shot makes only"
  // approximation produced the Jalen Green 29.4-vs-actual-18.3 and Shai
  // 25.3-vs-actual-28.5 errors — sparse PBP samples and missing FTs both
  // hit hard. NBA.com gives us the season's true PPG with all the right
  // denominators.
  // (Removed May 2026 perf audit) — a duplicate `playerStats.findMany`
  // sat here that mirrored the parallel block at line 5861 above and
  // its result was never read (`_playerStatsRowsDuplicate` was unused).
  // Each call was ~50ms × home + away = ~150ms wasted per matchup.
  // Index by playerId, prefer last5 → last15 → season as the projection
  // baseline (same blending logic as team advanced stats).
  const realPpgByPlayer = new Map<
    string,
    {
      ppg: number;
      baselinePpg: number;
      ppgSeason: number;
      ppgLast15: number;
      ppgLast10: number;
      ppgLast7: number;
      ppgLast5: number;
      ppgLast3: number;
      gamesPlayed: number;
      // Long-term season anchors. Kept around as fallbacks when last-7
      // sample is too thin (cold start, returning from injury) and as a
      // regression target so a single torrid week can't slam the
      // baseline. Not used as the primary projection anchor anymore.
      seasonMinutesPerGame: number;
      seasonReboundsPerGame: number;
      seasonAssistsPerGame: number;
      seasonThreesMadePerGame: number | null;
      // Last-7 baselines from per-game logs. These are the primary
      // projection anchors — recent form maps to actual prop-line
      // movement better than season averages, especially for role
      // players whose minutes/usage shift game-to-game.
      minutesPerGame: number;       // last-7 (or fallback to season)
      reboundsPerGame: number;      // last-7 (or fallback to season)
      assistsPerGame: number;       // last-7 (or fallback to season)
      threesMadePerGame: number | null; // last-7 (or fallback to season)
      minutesLast10: number;
      minutesLast7: number;
      reboundsLast7: number;
      assistsLast7: number;
      threesLast7: number;
    }
  >();
  const emptyRealPpg = () => ({
    ppg: 0,
    baselinePpg: 0,
    ppgSeason: 0,
    ppgLast15: 0,
    ppgLast10: 0,
    ppgLast7: 0,
    ppgLast5: 0,
    ppgLast3: 0,
    gamesPlayed: 0,
    seasonMinutesPerGame: 0,
    seasonReboundsPerGame: 0,
    seasonAssistsPerGame: 0,
    seasonThreesMadePerGame: null as number | null,
    minutesPerGame: 0,
    reboundsPerGame: 0,
    assistsPerGame: 0,
    threesMadePerGame: null as number | null,
    minutesLast10: 0,
    minutesLast7: 0,
    reboundsLast7: 0,
    assistsLast7: 0,
    threesLast7: 0,
  });
  for (const row of playerStatsRows) {
    const cur = realPpgByPlayer.get(row.playerId) ?? emptyRealPpg();
    if (row.scope === "season") {
      cur.ppgSeason = row.pointsPerGame;
      cur.gamesPlayed = row.gamesPlayed;
      cur.seasonMinutesPerGame = row.minutesPerGame;
      cur.seasonReboundsPerGame = row.reboundsPerGame;
      cur.seasonAssistsPerGame = row.assistsPerGame;
      cur.seasonThreesMadePerGame = row.threesMadePerGame;
      // Initialize the projection-facing fields to season values; the
      // last-7 pass below will overwrite them when we have enough log
      // data, otherwise they stay as the season fallback.
      cur.minutesPerGame = row.minutesPerGame;
      cur.reboundsPerGame = row.reboundsPerGame;
      cur.assistsPerGame = row.assistsPerGame;
      cur.threesMadePerGame = row.threesMadePerGame;
    } else if (row.scope === "last15") cur.ppgLast15 = row.pointsPerGame;
    else if (row.scope === "last5") cur.ppgLast5 = row.pointsPerGame;
    realPpgByPlayer.set(row.playerId, cur);
  }
  const logsByPlayer = new Map<
    string,
    Array<{
      // Carry gameId so the defender-residual baseline neutralizer
      // (defenderResidualBaseline.ts) can match each log row to the
      // PlayerDefenderMatchup rows for that game and identify the
      // primary defender. Was previously absent — caused the
      // neutralization helper to require an O(N) findFirst per game
      // instead of an O(1) gameId lookup.
      gameId: string;
      points: number;
      rebounds: number;
      assists: number;
      threes: number;
      minutes: number;
      // Game context retained per-log so splits (vs-opponent / home-away /
      // minutes-conditional) can be computed from the same array. opponentTeamId
      // is the OTHER team in that game (relative to this player's team).
      opponentTeamId: string;
      isHome: boolean;
      // Fix 3.3 (May 2026 audit): regime tag (regular-season vs
      // playoff). Used by the regime-match weight in gameBaselineWeight
      // so a playoff projection prefers playoff history when available
      // (Bayesian-style soft blend rather than hard filter).
      isPlayoff: boolean;
    }>
  >();
  for (const row of playerGameLogs) {
    const current = logsByPlayer.get(row.playerId) ?? [];
    const isHome = row.game.homeTeamId === teamId;
    const opponentTeamId = isHome ? row.game.awayTeamId : row.game.homeTeamId;
    // Same regex as the projection-time isPlayoffGame detector at line 487.
    // NBA externalIds prefix `004` for playoffs.
    const isPlayoff = /(?:^|_)004\d/.test(row.game.externalId ?? "");
    current.push({
      gameId: row.gameId,
      points: row.points,
      rebounds: row.rebounds,
      assists: row.assists,
      threes: row.threesMade,
      minutes: row.minutes,
      opponentTeamId,
      isHome,
      isPlayoff,
    });
    logsByPlayer.set(row.playerId, current);
  }
  // Career-window logs: separate map indexed the same way, populated
  // from the parallel 18-month query. Used as a Bayesian prior for
  // home/road splits — career data has hundreds of games per starter,
  // which stabilizes a noisy current-season split.
  const careerLogsByPlayer = new Map<string, Array<{ points: number; rebounds: number; assists: number; threes: number; minutes: number; isHome: boolean }>>();
  for (const row of careerGameLogs) {
    const current = careerLogsByPlayer.get(row.playerId) ?? [];
    const isHome = row.game.homeTeamId === teamId;
    current.push({
      points: row.points,
      rebounds: row.rebounds,
      assists: row.assists,
      threes: row.threesMade,
      minutes: row.minutes,
      isHome,
    });
    careerLogsByPlayer.set(row.playerId, current);
  }
  // Per-stat last-N averages, derived from the per-game logs for any stat
  // (points / rebounds / assists / threes). Used to power the "Recent form"
  // factor on assists/rebounds/threes projections, and surfaced to the UI
  // so the headline rationale shows stat-relevant baselines (APG / RPG / 3PG)
  // instead of always-PPG when the headline pick isn't points.
  // Points carries companion mean values (last3Mean / last7Mean) for
  // the cooling-off detector — see weightedMeanOf comments. Other
  // stats stick with median-only (their distributions are less spiky).
  const recentByPlayer = new Map<
    string,
    {
      points: {
        last10: number;
        last7: number;
        last5: number;
        last3: number;
        last3Mean: number;
        last7Mean: number;
        cvL10: number;
      };
      rebounds: { last10: number; last7: number; last5: number; last3: number; cvL10: number };
      assists: { last10: number; last7: number; last5: number; last3: number; cvL10: number };
      threes: { last10: number; last7: number; last5: number; last3: number; cvL10: number };
    }
  >();
  for (const [pid, p] of realPpgByPlayer) {
    const allLogs = logsByPlayer.get(pid) ?? [];
    // Injury-aware baseline filter. Games where the player exited
    // early (mid-game injury, ejection, blowout pull) shouldn't drag
    // the recent baseline down — a Brandon Ingram who normally plays
    // 33 MPG but went 12 min that game and posted 5 pts is not
    // "trending down to 5 PPG", he hurt himself in Q2. Exclude games
    // where minutes fell below 50% of the player's reference MPG —
    // either the season-baseline minutes (most reliable) OR the
    // player's median across all logged games when season data is
    // thin. We also keep the cutoff floor at 12 minutes so a true
    // role player whose MPG is 14 doesn't lose every game where
    // they played 8.
    //
    // Safety net: if the filter would leave fewer than 3 games in
    // the last-10 window, fall back to the unfiltered list — better
    // a noisy projection on returning-from-injury players than no
    // projection at all.
    const referenceMpg = (() => {
      if (p.minutesPerGame > 0) return p.minutesPerGame;
      // Median of all logged minutes — robust to early-exits.
      if (allLogs.length === 0) return 0;
      const sorted = [...allLogs.map((g) => g.minutes)].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0
        ? (sorted[mid - 1] + sorted[mid]) / 2
        : sorted[mid];
    })();
    // Per-game weight for baseline aggregation. Replaces the previous
    // BINARY filter (drop games <50% reference MPG) with a graduated
    // weight curve that better matches user intent:
    //   - <30% typical AND <8 min   → weight 0  (mid-game injury / DNF / ejection — exclude)
    //   - 30-65% typical            → weight 0.25 → 0.65 (restricted minutes, e.g. post-injury return — counts but heavily suppressed)
    //   - 65-90% typical            → weight 0.65 → 0.95 (mild rotation cut / blowout rest)
    //   - ≥90% typical              → weight 1.0  (full weight)
    // The 8-min absolute floor handles bench players where 30% × 12 mpg
    // = 3.6 min — too lenient. With max(8, 0.30 × typical) we exclude
    // single-digit cameos for everyone, keeping starter rules unchanged.
    // Fix 3.3 (May 2026 audit): regime-match multiplier. When projecting
    // a playoff game we soft-prefer playoff history; when projecting a
    // regular-season game we soft-prefer RS history.
    //
    // Update (May 2026 #2 audit): the multiplier now SCALES with the
    // player's accumulated playoff-game sample. Pace+minutes regression
    // on n=159 reconciled points props found minutes-error explains
    // r²=0.188 of residual variance, with each extra minute contributing
    // ~0.45 PPG. Per-player deep dive on Cade Cunningham confirmed:
    // his last-7 minutes baseline of 35.9 lagged his actual playoff load
    // of 42 min because the window included RS games where he played
    // 33-34 min. The prior flat 0.5 RS-when-target-is-playoff weight
    // was too generous to RS games for stars with established playoff
    // roles.
    //
    // New ramp:
    //   playoff_GP < 3:  RS=0.5,  playoff=1.0 (current behavior, low playoff sample)
    //   playoff_GP 3-4: RS=0.25, playoff=1.0 (lean toward playoff)
    //   playoff_GP >=5: RS=0.10, playoff=1.0 (almost playoff-only — role established)
    //
    // The RS->playoff regime stays at 0.7 (less aggressive) — projecting
    // a regular-season game from playoff history is rarer and the
    // playoff roles the player just played in are usually a reasonable
    // upper bound on their RS volume.
    //
    // Composes multiplicatively with the minutes-coverage curve so
    // post-injury restricted-minutes games still get suppressed
    // regardless of regime.
    const playoffSampleN = allLogs.filter((g) => g.isPlayoff).length;
    const rsRegimeWeight =
      isPlayoffTargetGame
        ? playoffSampleN >= 5
          ? 0.10
          : playoffSampleN >= 3
            ? 0.25
            : 0.50
        : 1.0;
    const regimeMatchMult = (isPlayoffLog: boolean): number => {
      if (isPlayoffTargetGame === isPlayoffLog) return 1.0;
      return isPlayoffTargetGame ? rsRegimeWeight : 0.7;
    };
    const gameBaselineWeight = (g: { minutes: number; isPlayoff?: boolean }): number => {
      if (referenceMpg <= 0) return regimeMatchMult(g.isPlayoff ?? false);
      const ratio = g.minutes / referenceMpg;
      const excludeFloor = Math.max(8, referenceMpg * 0.30);
      if (g.minutes < excludeFloor) return 0;
      let baseWeight: number;
      if (ratio < 0.65) {
        // Linear ramp from 0.25 (at 30% ratio / 8 min floor) → 0.65 (at 65% ratio).
        const lower = Math.max(0.30, excludeFloor / referenceMpg);
        const t = (ratio - lower) / Math.max(0.01, 0.65 - lower);
        baseWeight = 0.25 + Math.max(0, Math.min(1, t)) * 0.40;
      } else if (ratio < 0.90) {
        // Linear ramp 0.65 → 0.95.
        const t = (ratio - 0.65) / 0.25;
        baseWeight = 0.65 + t * 0.30;
      } else {
        baseWeight = 1.0;
      }
      return baseWeight * regimeMatchMult(g.isPlayoff ?? false);
    };
    // We still pre-filter games at weight 0 so downstream code that
    // doesn't know about weights (e.g. cv computation, defender / WOWY
    // joins) doesn't see mid-game-injury noise. Games at weight > 0
    // are kept in `logs`; the actual weighting happens via
    // weightedMedianOf below.
    const filtered = allLogs.filter((g) => gameBaselineWeight(g) > 0);
    const logs = filtered.slice(0, 10).length >= 3 ? filtered : allLogs;
    const top = (n: number): typeof logs => logs.slice(0, n);
    const avgOf = (arr: typeof logs, sel: (g: typeof logs[number]) => number): number =>
      arr.length === 0 ? 0 : arr.reduce((s, g) => s + sel(g), 0) / arr.length;
    // Median is the primary central-tendency estimator for projection
    // baselines because the mean is too easily skewed by a single
    // outlier game. Concrete failure mode this protects against: a
    // role player who averages ~10 PPG drops 40 in one game, the
    // mean of last-7 jumps to ~14.3, and the projection looks
    // favorable to the over even though the over rests entirely on
    // a 1-game outburst that's unlikely to repeat. Median of the
    // same 7 games stays at the player's actual typical line.
    //
    // Tradeoff: median is also slower to recognize a *genuine* ramp
    // (a player who's truly leveling up takes a few extra games to
    // register). The "Heating up" / acceleration factor in the
    // projection still uses last-3 vs last-7 to catch real trend
    // changes, just with both windows on a robust statistic so a
    // single hot game can't fire a false-positive heating-up signal.
    const medianOf = (arr: typeof logs, sel: (g: typeof logs[number]) => number): number => {
      if (arr.length === 0) return 0;
      const sorted = arr.map(sel).sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0
        ? (sorted[mid - 1] + sorted[mid]) / 2
        : sorted[mid];
    };
    // Weighted median: sort by value, return the value where cumulative
    // weight crosses half the total weight. Falls back to plain median
    // when total weight is zero or all weights equal (treats it like the
    // unweighted case). Used so post-injury games at reduced minutes
    // contribute proportionally less to the baseline median.
    const weightedMedianOf = (
      arr: typeof logs,
      sel: (g: typeof logs[number]) => number,
    ): number => {
      if (arr.length === 0) return 0;
      const items = arr
        .map((g) => ({ value: sel(g), weight: gameBaselineWeight(g) }))
        .filter((x) => x.weight > 0);
      if (items.length === 0) return medianOf(arr, sel); // safety fallback
      items.sort((a, b) => a.value - b.value);
      const totalWeight = items.reduce((s, x) => s + x.weight, 0);
      if (totalWeight <= 0) return items[Math.floor(items.length / 2)].value;
      const target = totalWeight / 2;
      let cum = 0;
      for (const it of items) {
        cum += it.weight;
        if (cum >= target) return it.value;
      }
      return items[items.length - 1].value;
    };
    // Weighted MEAN companion to weightedMedianOf. Median is the
    // baseline because it's outlier-resistant — but for hot/cold
    // detection we ALSO need the mean: a 30 → 30 → 13 last-3 has
    // median=30 (no signal) but mean=24.3 (real cooling signal). The
    // accel detector blends both so a single-game outlier still
    // surfaces while the baseline stays stable. Weights match the
    // median's gameBaselineWeight (recency × minutes-coverage) so the
    // two values come from a comparable distribution.
    const weightedMeanOf = (
      arr: typeof logs,
      sel: (g: typeof logs[number]) => number,
    ): number => {
      if (arr.length === 0) return 0;
      let sumWV = 0;
      let sumW = 0;
      for (const g of arr) {
        const w = gameBaselineWeight(g);
        if (w <= 0) continue;
        sumWV += sel(g) * w;
        sumW += w;
      }
      if (sumW <= 0) return 0;
      return sumWV / sumW;
    };
    const last10 = top(10);
    const last7 = top(7);
    const last5 = top(5);
    const last3 = top(3);
    // Coefficient of variation (stdev / mean) on last-10 played games,
    // per stat. Captures how spiky a player is — Jokić sits around 0.19
    // (very consistent), Pritchard around 0.33 (spiky, swings between
    // 14 and 41 PRA games). Used downstream to shrink projection mid
    // toward the median for high-variance players: a 26.8 PRA mid on
    // a guy with CV=0.33 isn't the same bet as a 26.8 mid on a guy
    // with CV=0.19, even when their averages match.
    //
    // Only computed at n>=5 — below that the sample doesn't support
    // stdev. Returns 0 (treated as "consistent" / no shrinkage) on
    // thin data so we err toward not penalizing returning players.
    const cvOf = (arr: typeof logs, sel: (g: typeof logs[number]) => number): number => {
      if (arr.length < 5) return 0;
      const vals = arr.map(sel);
      const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
      if (mean <= 0) return 0;
      const variance =
        vals.reduce((s, x) => s + (x - mean) ** 2, 0) / (vals.length - 1);
      return Math.sqrt(variance) / mean;
    };
    // Each baseline window now uses weightedMedianOf so post-injury
    // restricted-minutes games contribute proportionally less. cv
    // (variance) stays unweighted because the variance signal
    // benefits from including all real games equally — a noisy
    // post-injury game IS legitimate variance evidence even if its
    // value shouldn't anchor the central tendency.
    // ─── DEFENDER-RESIDUAL BASELINE NORMALIZATION ─────────────────
    // For each baseline game, identify the primary defender and
    // subtract their calibrated per-game effect from the actual
    // points → "neutralized" value = what the player would have
    // scored vs an average defender. Median these to get a
    // bias-corrected baseline. Tonight's defender effect then
    // layers cleanly on top of true talent rather than a depressed
    // sample. See defenderResidualBaseline.ts for full math +
    // safeguards (per-game cap, sample floor, coverage shrinkage).
    //
    // Backtest impact (May 2026 audit, 20 stars): mean +2.41 PPG
    // upward shift for stars whose recent baseline was depressed
    // by tough defenders; some players (Brunson, Murray) shifted
    // DOWN — algorithm is bidirectional, not a free PPG boost.
    const neutralization = await loadNeutralizedPointsByGame(
      prisma,
      pid,
      logs.map((g) => ({
        gameId: g.gameId,
        minutes: g.minutes,
        points: g.points,
      })),
    );
    // Wrapped points accessor: returns the neutralized value if
    // we have one for this game, else falls back to the raw value.
    const pointsValue = (g: (typeof logs)[number]): number => {
      const neutralized = neutralization.neutralizedByGame.get(g.gameId);
      return neutralized ?? g.points;
    };
    // Sample-size-aware sanity guard on the recent-N median:
    //
    // The original implementation hard-clamped every recent-N median
    // to [seasonAvg × 0.8, seasonAvg × 1.15]. This breaks when the
    // season average is a stale anchor (early-season or post-role-
    // change). Two real-world failures (May 2026):
    //   - Tobias Harris on a 5-game heater, last-7 median ~22, season
    //     anchor stale → got clamped DOWN below 18.5, "STRONG UNDER"
    //     flag fired against the actual trend.
    //   - Jaylon Tyson recent volume cratered, last-N median ~6, but
    //     stale season anchor pulled projection UP toward 12 PPG.
    //
    // Fix: scale the trust we put in the recent window by its size.
    //   ≥10 games   → genuine sustained shift, do NOT clamp.
    //    5–9 games  → blend recent toward season with weight =
    //                 sample/10, then apply a wider [0.6×, 1.4×]
    //                 guardrail purely to catch true outliers.
    //   <5 games    → original tight [0.8×, 1.15×] clamp; one
    //                 anomalous game would otherwise dominate.
    //
    // Falls through unchanged when seasonAvg is missing or 0
    // (cold-start protection).
    const seasonAvg = p.ppgSeason ?? 0;
    const clampSane = (v: number, sampleSize: number): number => {
      if (seasonAvg <= 0) return v;
      if (sampleSize >= 10) {
        // Trust the recent window — the player has clearly shifted.
        return v;
      }
      if (sampleSize >= 5) {
        // Moderate sample: blend toward season average, then guard.
        const recentWeight = sampleSize / 10;
        const blended = v * recentWeight + seasonAvg * (1 - recentWeight);
        const wideUpper = seasonAvg * 1.4;
        const wideLower = seasonAvg * 0.6;
        return Math.max(wideLower, Math.min(wideUpper, blended));
      }
      // Small sample (<5): keep the original tight clamp so a single
      // anomalous game can't drive the baseline.
      const capUpper = seasonAvg * 1.15;
      const capLower = seasonAvg * 0.8;
      return Math.max(capLower, Math.min(capUpper, v));
    };
    const recent = {
      points: {
        last10: clampSane(
          blendCoverage(
            weightedMedianOf(last10, pointsValue),
            weightedMedianOf(last10, (g) => g.points),
            neutralization.coverage,
          ),
          last10.length,
        ),
        last7: clampSane(
          blendCoverage(
            weightedMedianOf(last7, pointsValue),
            weightedMedianOf(last7, (g) => g.points),
            neutralization.coverage,
          ),
          last7.length,
        ),
        last5: clampSane(
          blendCoverage(
            weightedMedianOf(last5, pointsValue),
            weightedMedianOf(last5, (g) => g.points),
            neutralization.coverage,
          ),
          last5.length,
        ),
        last3: clampSane(
          blendCoverage(
            weightedMedianOf(last3, pointsValue),
            weightedMedianOf(last3, (g) => g.points),
            neutralization.coverage,
          ),
          last3.length,
        ),
        // Companion MEAN values for hot/cold detection. The median-
        // based last3/last7 above is outlier-resistant by design (good
        // for the baseline projection — one bad game shouldn't crater
        // the mid). But that same robustification erases the cooling
        // signal: a 30 → 30 → 13 last-3 has median 30 (no change vs
        // last-7) but mean 24.3 (real -1.4 cooling delta vs last-7
        // mean of ~25.7). The accel detector blends median + mean
        // (50/50) so a single outlier still surfaces while the
        // baseline stays stable. RAW points (not neutralized) so the
        // signal honestly reflects what the player actually scored.
        last3Mean: weightedMeanOf(last3, (g) => g.points),
        last7Mean: weightedMeanOf(last7, (g) => g.points),
        // Coefficient of variation stays on RAW points — neutralization
        // smooths variance which would understate the player's
        // game-to-game spikiness; we want the variance signal honest
        // for the inconsistency-penalty factor.
        cvL10: cvOf(last10, (g) => g.points),
      },
      rebounds: {
        last10: weightedMedianOf(last10, (g) => g.rebounds),
        last7: weightedMedianOf(last7, (g) => g.rebounds),
        last5: weightedMedianOf(last5, (g) => g.rebounds),
        last3: weightedMedianOf(last3, (g) => g.rebounds),
        cvL10: cvOf(last10, (g) => g.rebounds),
      },
      assists: {
        last10: weightedMedianOf(last10, (g) => g.assists),
        last7: weightedMedianOf(last7, (g) => g.assists),
        last5: weightedMedianOf(last5, (g) => g.assists),
        last3: weightedMedianOf(last3, (g) => g.assists),
        cvL10: cvOf(last10, (g) => g.assists),
      },
      threes: {
        last10: weightedMedianOf(last10, (g) => g.threes),
        last7: weightedMedianOf(last7, (g) => g.threes),
        last5: weightedMedianOf(last5, (g) => g.threes),
        last3: weightedMedianOf(last3, (g) => g.threes),
        cvL10: cvOf(last10, (g) => g.threes),
      },
    };
    recentByPlayer.set(pid, recent);
    if (recent.points.last10 > 0) p.ppgLast10 = recent.points.last10;
    else if (p.ppgLast15 > 0) p.ppgLast10 = p.ppgLast15;
    if (recent.points.last7 > 0) p.ppgLast7 = recent.points.last7;
    if (recent.points.last5 > 0) p.ppgLast5 = recent.points.last5;
    if (recent.points.last3 > 0) p.ppgLast3 = recent.points.last3;
    // Minutes stay as a mean — minutes are intrinsically less spiky
    // than counting stats (a player either plays or doesn't; the
    // distribution doesn't have the same heavy tail), and the
    // minutes value is used as a CAP downstream rather than a
    // baseline, so the consequences of a slight shift differ.
    // Weighted minutes mean — uses gameBaselineWeight so injury-game
    // minutes (e.g., 12-min mid-game injury) don't drag down the
    // "typical MPG" anchor. Without this, a player who has been
    // playing his usual 33-34 min but had ONE injury cameo at 12 min
    // gets flagged as "Limited minutes" because the unweighted mean
    // falls below 28. Falls back to plain avgOf when total weight is
    // zero (paranoid; shouldn't happen since logs are pre-filtered).
    const weightedMinutesMean = (arr: typeof last7): number => {
      if (arr.length === 0) return 0;
      let sum = 0;
      let totalWeight = 0;
      for (const g of arr) {
        const w = gameBaselineWeight(g);
        sum += g.minutes * w;
        totalWeight += w;
      }
      return totalWeight > 0 ? sum / totalWeight : avgOf(arr, (g) => g.minutes);
    };
    p.minutesLast10 = weightedMinutesMean(last10);
    p.minutesLast7 = weightedMinutesMean(last7);
    p.reboundsLast7 = recent.rebounds.last7;
    p.assistsLast7 = recent.assists.last7;
    p.threesLast7 = recent.threes.last7;
    // Fix 3.1 (May 2026 audit): rebs/ast/threes baselines now use
    // `buildStatBaseline` with per-stat caps + season anchor — the
    // same shrinkage points has had. Previously these stats were set
    // to raw last-7 weighted-median, which let a hot 3-game last-7
    // (sample=3, weighted-median=hot value) fully replace the season
    // anchor with no drift cap. Per-stat caps are looser than points
    // (28% rebs/ast, 50% threes) to respect their natural CVs.
    const havePointsSample = last7.length >= 3 && recent.points.last7 > 0;
    if (havePointsSample) p.minutesPerGame = p.minutesLast7;
    if (last7.length >= 3 && recent.rebounds.last7 > 0) {
      p.reboundsPerGame = buildStatBaseline("rebounds", {
        season: p.seasonReboundsPerGame ?? recent.rebounds.last7,
        last10: recent.rebounds.last10,
        last7: recent.rebounds.last7,
        last5: recent.rebounds.last5,
        last3: recent.rebounds.last3,
        last7Sample: last7.length,
      });
    }
    if (last7.length >= 3 && recent.assists.last7 > 0) {
      p.assistsPerGame = buildStatBaseline("assists", {
        season: p.seasonAssistsPerGame ?? recent.assists.last7,
        last10: recent.assists.last10,
        last7: recent.assists.last7,
        last5: recent.assists.last5,
        last3: recent.assists.last3,
        last7Sample: last7.length,
      });
    }
    if (last7.length >= 3 && recent.threes.last7 > 0) {
      p.threesMadePerGame = buildStatBaseline("threes", {
        season: p.seasonThreesMadePerGame ?? recent.threes.last7,
        last10: recent.threes.last10,
        last7: recent.threes.last7,
        last5: recent.threes.last5,
        last3: recent.threes.last3,
        last7Sample: last7.length,
      });
    }
    p.baselinePpg = buildPlayerBaseline({
      ppgSeason: p.ppgSeason,
      ppgLast10: p.ppgLast10,
      ppgLast7: p.ppgLast7,
      ppgLast5: p.ppgLast5,
      ppgLast3: p.ppgLast3,
      last7Sample: last7.length,
    });
    p.ppg = p.baselinePpg;
    realPpgByPlayer.set(pid, p);
  }

  // Game-context splits per player. Carves the same recent log into the
  // buckets handicappers actually use: "vs THIS opponent", "at home", "on
  // the road", and "on heavy-minute nights" vs "limited-minute nights".
  // These complement the all-games last-10 averages — a player can average
  // 22 PPG overall but 28 PPG in their last 4 games against tonight's
  // opponent, and that 6-point delta is exactly the kind of edge experts
  // price into a prop pick.
  const splitsByPlayer = new Map<string, TeamContext["topContributors"][number]["splits"]>();
  // Robust central-tendency for split aggregations. The last7/last10
  // baselines already use median; split buckets historically used a
  // plain mean — which means a single 32-pt outburst leaked into the
  // road / heavy-min / vs-opponent factor inputs at ~+1 PPG when the
  // bucket had only 14 games (Pritchard's PHI series, vs the 41-PRA
  // 4/26 game). Switching to median is the same outlier-robust
  // treatment we already trust on the baseline. We tried a symmetric
  // trimmed mean first and it actually nudged values UP for right-
  // tailed distributions: scoring distributions have far more 4-pt
  // floors than 32-pt ceilings, so dropping top+bottom removes a
  // small low value and a large high value — net mean rises. The
  // median, by definition, is unbiased to either tail.
  //
  // Threshold dropped from n≥7 to n≥4 — playoff splits (vs-opponent,
  // home, road in a single playoff series) sit at n=4–6, which is
  // exactly where one outlier game inflates the bucket's mean the
  // most. At n=4 the median is the average of the 2nd and 3rd sorted
  // values — both of which exclude the extreme top-and-bottom games
  // — so it stays robust at small samples. n<4 is too thin to do
  // anything but plain mean.
  const robustMean = (vals: number[]): number => {
    if (vals.length === 0) return 0;
    if (vals.length < 4) {
      return vals.reduce((s, x) => s + x, 0) / vals.length;
    }
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = sorted.length / 2;
    return sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) / 2
      : sorted[Math.floor(mid)];
  };
  // Sample stddev — used downstream by the home/road factor to compute
  // a proper t-statistic for confidence (gap / pooled-SE). Returns
  // undefined on n<2 since stddev needs at least 2 samples.
  const stdDevOf = (vals: number[]): number | undefined => {
    if (vals.length < 2) return undefined;
    const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
    const variance =
      vals.reduce((s, x) => s + (x - mean) ** 2, 0) / (vals.length - 1);
    return Math.sqrt(variance);
  };
  const summarize = (
    arr: Array<{ points: number; rebounds: number; assists: number; threes: number; minutes: number }>,
  ): PerStatSplit | null => {
    if (arr.length === 0) return null;
    const n = arr.length;
    return {
      points: robustMean(arr.map((g) => g.points)),
      rebounds: robustMean(arr.map((g) => g.rebounds)),
      assists: robustMean(arr.map((g) => g.assists)),
      threes: robustMean(arr.map((g) => g.threes)),
      // Minutes are intrinsically less spiky and are used as a cap
      // downstream — keep the plain mean here so we don't shift the
      // bucket's "typical minutes" anchor.
      minutes: arr.reduce((s, g) => s + g.minutes, 0) / n,
      sample: n,
      pointsStdDev: stdDevOf(arr.map((g) => g.points)),
      reboundsStdDev: stdDevOf(arr.map((g) => g.rebounds)),
      assistsStdDev: stdDevOf(arr.map((g) => g.assists)),
      threesStdDev: stdDevOf(arr.map((g) => g.threes)),
    };
  };
  for (const [pid] of realPpgByPlayer) {
    const logs = logsByPlayer.get(pid) ?? [];
    const oppId = matchup?.opponentTeamId;
    const vsOppLogs = oppId ? logs.filter((g) => g.opponentTeamId === oppId) : [];
    const homeLogs = logs.filter((g) => g.isHome);
    const awayLogs = logs.filter((g) => !g.isHome);
    // 2-way intersection: vs THIS opponent AT home / on the road. Captures
    // the "vs ATL at HOME averaging 38.2 PRA" type conditioning experts use.
    // Sparse buckets — typically 2-6 games — so the consuming factor must
    // shrink heavily to avoid over-fitting. Falls back to vsOpponent split
    // when this bucket is too thin.
    const vsOppHomeLogs = vsOppLogs.filter((g) => g.isHome);
    const vsOppAwayLogs = vsOppLogs.filter((g) => !g.isHome);
    // Minutes-conditional buckets — split around the player's own average
    // minutes ± 1, to keep "heavy" and "light" buckets distinct rather than
    // overlapping at the median. Skip when minutes data is missing.
    const playedLogs = logs.filter((g) => g.minutes > 0);
    const avgMin = playedLogs.length
      ? playedLogs.reduce((s, g) => s + g.minutes, 0) / playedLogs.length
      : 0;
    const heavyThreshold = avgMin > 0 ? avgMin + 1 : 0;
    const lightThreshold = avgMin > 0 ? avgMin - 1 : 0;
    const heavyLogs = avgMin > 0 ? playedLogs.filter((g) => g.minutes >= heavyThreshold) : [];
    const lightLogs = avgMin > 0 ? playedLogs.filter((g) => g.minutes < lightThreshold) : [];
    // Career-window splits (18-month lookback). Hundreds of games for
    // a star — stable Bayesian prior to blend with the noisy in-season
    // split.
    const careerLogs = careerLogsByPlayer.get(pid) ?? [];
    const careerHomeLogs = careerLogs.filter((g) => g.isHome);
    const careerAwayLogs = careerLogs.filter((g) => !g.isHome);
    splitsByPlayer.set(pid, {
      vsOpponent: summarize(vsOppLogs),
      home: summarize(homeLogs),
      away: summarize(awayLogs),
      careerHome: summarize(careerHomeLogs),
      careerAway: summarize(careerAwayLogs),
      heavyMinutes: summarize(heavyLogs),
      lightMinutes: summarize(lightLogs),
      heavyMinutesThreshold: heavyThreshold,
      lightMinutesThreshold: lightThreshold,
      vsOpponentHome: summarize(vsOppHomeLogs),
      vsOpponentAway: summarize(vsOppAwayLogs),
    });
  }

  const shotDetails = await prisma.shot.findMany({
    where: {
      teamId,
      game: { date: { gte: new Date(asOf.getTime() - 30 * 86_400_000), lt: asOf } },
    },
    select: { playerId: true, made: true, shotType: true, shotZone: true, gameId: true },
  });
  const perPlayer = new Map<
    string,
    {
      shots: number;
      makes: number;
      threes: number;
      games: Set<string>;
      byZone: Map<string, number>;
    }
  >();
  for (const s of shotDetails) {
    const cur = perPlayer.get(s.playerId) ?? {
      shots: 0,
      makes: 0,
      threes: 0,
      games: new Set<string>(),
      byZone: new Map<string, number>(),
    };
    cur.shots++;
    if (s.made) cur.makes++;
    if (s.shotType?.toLowerCase().includes("3")) cur.threes++;
    cur.games.add(s.gameId);
    const z = s.shotZone ?? "Unknown";
    cur.byZone.set(z, (cur.byZone.get(z) ?? 0) + 1);
    perPlayer.set(s.playerId, cur);
  }
  const contributors = Array.from(perPlayer.entries())
    .map(([pid, v]) => {
      const p = playerById.get(pid);
      if (!p) return null;
      // PPG comes from NBA.com PlayerStats when available (real PPG, blended
      // last-5/last-15/season). Falls back to the old shot-makes
      // approximation only when we have no PlayerStats row for this player —
      // typically a rookie or recently signed player not yet in NBA.com's
      // dump. The fallback is clearly wrong for stars (misses FTs) but is
      // OK as a last resort for bench scrubs.
      const realStats = realPpgByPlayer.get(pid);
      let ppg: number;
      if (realStats && realStats.ppg > 0) {
        ppg = realStats.ppg;
      } else {
        const twos = v.makes - Math.min(v.makes, v.threes);
        const threes = Math.min(v.makes, v.threes);
        const pts = 2 * twos + 3 * threes;
        ppg = v.games.size ? pts / v.games.size : 0;
      }
      // Primary zone = where they take the most shots from (by count).
      let primaryZone: string | null = null;
      let primaryZoneCount = 0;
      for (const [z, c] of v.byZone) {
        if (c > primaryZoneCount) {
          primaryZoneCount = c;
          primaryZone = z;
        }
      }
      const recent = recentByPlayer.get(pid);
      // Build the NBA.com headshot URL from any digits we can find in the
      // stored externalId. Canonical form is `nba_player_<personId>`, but
      // some imports may have stored the raw id, an alternate prefix, or
      // surrounding text — we accept anything ending in 4+ consecutive
      // digits so more players get the real photo instead of falling back
      // to the silhouette. If the URL ultimately 404s, the frontend swaps
      // in an SVG silhouette anyway.
      const nbaPersonId = (() => {
        if (!p.externalId) return null;
        const match = p.externalId.match(/(\d{4,})$/);
        return match ? match[1] : null;
      })();
      const headshotUrl = nbaPersonId
        ? `https://cdn.nba.com/headshots/nba/latest/260x190/${nbaPersonId}.png`
        : null;
      return {
        playerId: pid,
        name: `${p.firstName} ${p.lastName}`,
        headshotUrl,
        position: p.position ?? null,
        shots30d: v.shots,
        makes30d: v.makes,
        roughPpg: round(ppg, 1),
        baselinePpg: round(realStats?.baselinePpg ?? ppg, 1),
        ppgSeason: realStats?.ppgSeason ?? 0,
        ppgLast15: realStats?.ppgLast15 ?? 0,
        ppgLast10: realStats?.ppgLast10 ?? 0,
        ppgLast7: realStats?.ppgLast7 ?? 0,
        ppgLast5: realStats?.ppgLast5 ?? 0,
        ppgLast3: realStats?.ppgLast3 ?? 0,
        minutesPerGame: realStats?.minutesPerGame ?? 0,
        minutesLast10: realStats?.minutesLast10 ?? 0,
        minutesLast7: realStats?.minutesLast7 ?? 0,
        seasonMinutesPerGame: realStats?.seasonMinutesPerGame ?? 0,
        gamesAppeared: v.games.size,
        primaryZone,
        primaryZoneShare: v.shots ? round(primaryZoneCount / v.shots, 3) : 0,
        reboundsPerGame: realStats?.reboundsPerGame ?? 0,
        assistsPerGame: realStats?.assistsPerGame ?? 0,
        threesMadePerGame: realStats?.threesMadePerGame ?? null,
        seasonReboundsPerGame: realStats?.seasonReboundsPerGame ?? 0,
        seasonAssistsPerGame: realStats?.seasonAssistsPerGame ?? 0,
        seasonThreesMadePerGame: realStats?.seasonThreesMadePerGame ?? null,
        // Last-N averages per stat, derived from per-game logs. last-7 is
        // the new primary baseline; last10/last5/last3 are still surfaced
        // for the rationale ("hot last 3", "cooling off vs season") and
        // for the per-stat "Recent form" acceleration factor.
        recent: recent ?? {
          points: { last10: 0, last7: 0, last5: 0, last3: 0, last3Mean: 0, last7Mean: 0, cvL10: 0 },
          rebounds: { last10: 0, last7: 0, last5: 0, last3: 0, cvL10: 0 },
          assists: { last10: 0, last7: 0, last5: 0, last3: 0, cvL10: 0 },
          threes: { last10: 0, last7: 0, last5: 0, last3: 0, cvL10: 0 },
        },
        splits: splitsByPlayer.get(pid) ?? {
          vsOpponent: null,
          home: null,
          away: null,
          careerHome: null,
          careerAway: null,
          heavyMinutes: null,
          lightMinutes: null,
          heavyMinutesThreshold: 0,
          lightMinutesThreshold: 0,
          vsOpponentHome: null,
          vsOpponentAway: null,
        },
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.shots30d - a.shots30d)
    // Was 6 — bumped to 10 so the usage-redistribution pass has access
    // to backups (Sheppard, Conley, Drummond) who don't crack the
    // top-6 by shot volume during the window when their starting
    // teammate is healthy. Downstream consumers (Player Matchups
    // narrative, watch-callouts) still read only the top few from
    // this list, so no UI-side change is needed.
    .slice(0, 10);

  // Pace proxy: total shots by this team in games WHERE WE HAVE PBP DATA
  // divided by the count of those same games. NBA league average is ~88
  // FGA/game; teams range ~82 (slow) to ~94 (fast).
  //
  // Bug fix: previously this divided total shots by ALL season games — but
  // the Shot table only contains rows for games where play-by-play was
  // ingested, which is a subset. That made pace look like 5-10 shots/game
  // for teams with sparse PBP coverage. Counting unique gameIds in the Shot
  // table gives the correct denominator.
  //
  // Only COUNTS are consumed here, so aggregate in Postgres via groupBy
  // instead of shipping ~15k raw rows per team just to count them —
  // per-game counts sum to the same total / distinct-game denominator.
  const paceShotGroups = await prisma.shot.groupBy({
    by: ["gameId"],
    where: {
      teamId,
      game: {
        date: { lt: asOf, gte: new Date(asOf.getTime() - 200 * 86_400_000) },
        homeScore: { not: null },
      },
    },
    _count: { _all: true },
  });
  const paceShotCount = paceShotGroups.reduce((s, g) => s + g._count._all, 0);
  const pace = {
    shotsPerGame: paceShotGroups.length
      ? round(paceShotCount / paceShotGroups.length, 1)
      : 0,
    sampleSize: paceShotGroups.length,
  };

  // Build defense-by-zone index (ePts allowed) for player projection math.
  // Uses the same 60-day window as the offense/defense tendencies computed
  // earlier, but we recompute here so TeamContext is self-contained.
  const defShotsForZones = await prisma.shot.findMany({
    where: {
      teamId: { not: teamId },
      game: {
        OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
        date: { gte: new Date(asOf.getTime() - 60 * 86_400_000), lt: asOf },
      },
    },
    select: { shotZone: true, made: true, shotType: true },
  });
  const defAgg = aggregateByZone(defShotsForZones);
  const defenseByZone: Record<string, { ePts: number; share: number }> = {};
  for (const d of defAgg) defenseByZone[d.zone] = { ePts: d.ePts, share: d.share };

  // Opponent stat-allowed rates — for each game this team played, sum the
  // OPPONENT players' production. Averaged across games, this is "what
  // opposing teams typically score against us per game" broken down by
  // stat. Anchors stat-specific matchup factors: a player going against a
  // team that allows the most assists in the league should see a positive
  // assist projection bump; the same against a stingy team gets dragged
  // down. Pulls a 30-day window for recency without being too tiny.
  const recentTeamGames = await prisma.game.findMany({
    where: {
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gte: new Date(asOf.getTime() - 45 * 86_400_000), lt: asOf },
    },
    select: { id: true, homeTeamId: true, awayTeamId: true },
  });
  const recentGameIds = recentTeamGames.map((g) => g.id);
  const allowedRates =
    recentGameIds.length > 0
      ? await computeAllowedRatesAgainst(prisma, teamId, recentGameIds)
      : { points: 0, rebounds: 0, assists: 0, threes: 0, sample: 0 };

  // Rest context — uses CALENDAR-day diff in US/Eastern between the team's
  // prior game and tonight's tipoff, not raw ms-floored hours. The naive
  // floor approach misclassified 44-46 hours of rest (e.g. April 27 8pm ET
  // → April 29 6pm ET, two real rest days) as a B2B because floor(1.83) = 1.
  //
  // `daysOfRest` is REST DAYS (calendar diff minus 1), so:
  //   - prior game yesterday (calDiff=1)        → daysOfRest=0  → B2B
  //   - prior game 2 days ago (calDiff=2)        → daysOfRest=1  → 1 day off (normal)
  //   - prior game 3+ days ago (calDiff>=3)      → daysOfRest>=2 → well-rested
  // Matches the NBA convention used by every capper writeup.
  const calDiff =
    recentGames.length > 0 ? calendarDaysDiffET(recentGames[0].date, asOf) : null;
  const restDays = calDiff != null ? Math.max(0, calDiff - 1) : null;
  const rest = {
    daysOfRest: restDays,
    isBackToBack: restDays === 0,
    isWellRested: restDays !== null && restDays >= 2,
  };

  return {
    teamId,
    teamName: team?.name ?? "",
    elo: eloRow?.rating ?? null,
    form,
    scoring,
    pace,
    advanced,
    topContributors: contributors,
    defenseByZone,
    impactByPlayer,
    allowedRates,
    rest,
  };
}

// Sum each opposing player's per-game stats from games against this team
// over the supplied gameIds, then divide by game count for a per-game
// "stats allowed" snapshot. Skips DNP rows so we're not averaging zeros
// from inactive opponents.
async function computeAllowedRatesAgainst(
  prisma: PrismaClient,
  teamId: string,
  gameIds: string[],
): Promise<{ points: number; rebounds: number; assists: number; threes: number; sample: number }> {
  const oppLogs = await prisma.playerGameLog.findMany({
    where: {
      gameId: { in: gameIds },
      player: { teamId: { not: teamId } },
      minutes: { gt: 0 },
    },
    select: {
      gameId: true,
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
    },
  });
  const byGame = new Map<string, { p: number; r: number; a: number; t: number }>();
  for (const l of oppLogs) {
    const cur = byGame.get(l.gameId) ?? { p: 0, r: 0, a: 0, t: 0 };
    cur.p += l.points;
    cur.r += l.rebounds;
    cur.a += l.assists;
    cur.t += l.threesMade;
    byGame.set(l.gameId, cur);
  }
  const games = byGame.size;
  if (games === 0) return { points: 0, rebounds: 0, assists: 0, threes: 0, sample: 0 };
  let p = 0;
  let r = 0;
  let a = 0;
  let t = 0;
  for (const v of byGame.values()) {
    p += v.p;
    r += v.r;
    a += v.a;
    t += v.t;
  }
  return {
    points: p / games,
    rebounds: r / games,
    assists: a / games,
    threes: t / games,
    sample: games,
  };
}

// Head-to-head history: last ~12 months of completed games between the two
// teams. Returns nothing if fewer than 2 games exist (too small to reference).
async function computeHeadToHead(
  prisma: PrismaClient,
  homeTeamId: string,
  awayTeamId: string,
  asOf: Date,
): Promise<{ games: number; homeWins: number; awayWins: number; avgTotal: number; avgMargin: number } | null> {
  const since = new Date(asOf.getTime() - 365 * 86_400_000);
  const games = await prisma.game.findMany({
    where: {
      date: { gte: since, lt: asOf },
      homeScore: { not: null },
      awayScore: { not: null },
      OR: [
        { homeTeamId, awayTeamId },
        { homeTeamId: awayTeamId, awayTeamId: homeTeamId },
      ],
    },
    select: { homeTeamId: true, homeScore: true, awayScore: true },
  });
  if (games.length < 2) return null;
  let homeWins = 0;
  let awayWins = 0;
  let totalSum = 0;
  let marginSum = 0;
  for (const g of games) {
    const hs = g.homeScore!;
    const as = g.awayScore!;
    totalSum += hs + as;
    // Normalize margin to THIS game's home team.
    const thisHomeScored = g.homeTeamId === homeTeamId ? hs : as;
    const thisAwayScored = g.homeTeamId === homeTeamId ? as : hs;
    marginSum += thisHomeScored - thisAwayScored;
    if (thisHomeScored > thisAwayScored) homeWins++;
    else awayWins++;
  }
  return {
    games: games.length,
    homeWins,
    awayWins,
    avgTotal: round(totalSum / games.length, 1),
    avgMargin: round(marginSum / games.length, 1),
  };
}

// Series context — for playoff games, derive whether tonight's matchup is
// a closeout opportunity (one team is 3+ wins) or elimination spot. Counts
// H2H games in the last 30 days; in the regular season this almost always
// returns 0/0 and the flags stay false. Public so the test surface can
// exercise it cleanly.
async function computeSeriesContext(
  prisma: PrismaClient,
  homeTeamId: string,
  awayTeamId: string,
  asOf: Date,
): Promise<{
  homeWins: number;
  awayWins: number;
  homeCloseout: boolean; // home team can clinch tonight
  awayCloseout: boolean; // away team can clinch tonight
  homeElimination: boolean; // home team loses series with a loss tonight
  awayElimination: boolean;
  inSeries: boolean; // 2+ H2H games in the last 30 days
}> {
  const since = new Date(asOf.getTime() - 30 * 86_400_000);
  const games = await prisma.game.findMany({
    where: {
      date: { gte: since, lt: asOf },
      homeScore: { not: null },
      awayScore: { not: null },
      OR: [
        { homeTeamId, awayTeamId },
        { homeTeamId: awayTeamId, awayTeamId: homeTeamId },
      ],
    },
    select: { homeTeamId: true, homeScore: true, awayScore: true },
  });
  let homeWins = 0;
  let awayWins = 0;
  for (const g of games) {
    const homeScored = g.homeTeamId === homeTeamId ? g.homeScore! : g.awayScore!;
    const awayScored = g.homeTeamId === homeTeamId ? g.awayScore! : g.homeScore!;
    if (homeScored > awayScored) homeWins++;
    else awayWins++;
  }
  return {
    homeWins,
    awayWins,
    homeCloseout: homeWins >= 3 && awayWins < 4,
    awayCloseout: awayWins >= 3 && homeWins < 4,
    homeElimination: awayWins >= 3 && homeWins < 4,
    awayElimination: homeWins >= 3 && awayWins < 4,
    inSeries: games.length >= 2,
  };
}

// League ranks across the 30 teams by offensive / defensive / net rating
// and pace, drawn from the most recent advanced-stats scope available
// (last15 preferred, season fallback). Ranks are 1-30 with #1 = best.
// Used to give the Claude prompt context like "Atlanta is the league's 6th
// fastest team and 26th-ranked defense" instead of raw 102.5 / 113.0
// numbers that don't mean anything without comparison.
export interface LeagueRanks {
  byTeamId: Record<
    string,
    {
      offRatingRank: number | null;
      defRatingRank: number | null; // 1 = best defense (lowest defRating)
      netRatingRank: number | null;
      paceRank: number | null;
    }
  >;
  topDefenseTeamIds: Set<string>; // top-10 by defensive rating
  bottomDefenseTeamIds: Set<string>; // bottom-10 by defensive rating
  totalTeams: number;
}
async function computeLeagueRanks(
  prisma: PrismaClient,
  _asOf: Date,
): Promise<LeagueRanks> {
  // Pull last15 first; if a team is missing it (cold start), fall back
  // to season for that team. Lets us still produce ranks early in a year.
  const rows = await prisma.teamAdvancedStats.findMany({
    where: { scope: { in: ["last15", "season"] } },
    select: {
      teamId: true,
      scope: true,
      offRating: true,
      defRating: true,
      netRating: true,
      pace: true,
    },
  });
  // Prefer last15 row when both exist for a team.
  const byTeam = new Map<
    string,
    { offRating: number; defRating: number; netRating: number; pace: number }
  >();
  for (const r of rows) {
    const cur = byTeam.get(r.teamId);
    if (!cur || r.scope === "last15") {
      byTeam.set(r.teamId, {
        offRating: r.offRating,
        defRating: r.defRating,
        netRating: r.netRating,
        pace: r.pace,
      });
    }
  }
  const teams = Array.from(byTeam.entries());
  const totalTeams = teams.length;
  if (totalTeams === 0) {
    return {
      byTeamId: {},
      topDefenseTeamIds: new Set(),
      bottomDefenseTeamIds: new Set(),
      totalTeams: 0,
    };
  }
  const sortedByOff = [...teams].sort((a, b) => b[1].offRating - a[1].offRating);
  const sortedByDef = [...teams].sort((a, b) => a[1].defRating - b[1].defRating);
  const sortedByNet = [...teams].sort((a, b) => b[1].netRating - a[1].netRating);
  const sortedByPace = [...teams].sort((a, b) => b[1].pace - a[1].pace);
  const byTeamId: LeagueRanks["byTeamId"] = {};
  for (const [tid] of teams) {
    byTeamId[tid] = {
      offRatingRank: sortedByOff.findIndex(([t]) => t === tid) + 1 || null,
      defRatingRank: sortedByDef.findIndex(([t]) => t === tid) + 1 || null,
      netRatingRank: sortedByNet.findIndex(([t]) => t === tid) + 1 || null,
      paceRank: sortedByPace.findIndex(([t]) => t === tid) + 1 || null,
    };
  }
  const topN = Math.max(1, Math.round(totalTeams / 3));
  const topDefenseTeamIds = new Set(sortedByDef.slice(0, topN).map(([t]) => t));
  const bottomDefenseTeamIds = new Set(sortedByDef.slice(-topN).map(([t]) => t));
  return { byTeamId, topDefenseTeamIds, bottomDefenseTeamIds, totalTeams };
}

// For each player in `playerIds`, compute their per-game splits this season
// vs top-tier defenses and bottom-tier defenses. Pulls actual game logs,
// classifies each game's opponent by the defensive rank set we just built,
// and averages each stat per bucket. Useful for "X averages 24 PPG vs
// top-10 defenses, 30 PPG vs bottom-10" callouts in the matchup analysis.
async function computeContributorVsDefense(
  prisma: PrismaClient,
  playerIds: string[],
  topDefenseTeamIds: Set<string>,
  bottomDefenseTeamIds: Set<string>,
  asOf: Date,
): Promise<
  Record<
    string,
    {
      vsTop: { games: number; points: number; assists: number; rebounds: number; threes: number };
      vsBottom: { games: number; points: number; assists: number; rebounds: number; threes: number };
    }
  >
> {
  if (playerIds.length === 0) return {};
  const since = new Date(asOf.getTime() - 200 * 86_400_000);
  // Defense in depth: `homeScore: not null` ensures we never include
  // a partial in-progress game's PlayerGameLog row in the historical
  // top/bottom-defense splits. Live ingest happens to skip mid-game
  // rows in production, but adding the filter at the query level
  // protects the back-test path the same way every other baseline
  // loader does (see scenarioBaseline.ts:122 for the canonical
  // two-layer guarantee comment).
  const logs = await prisma.playerGameLog.findMany({
    where: {
      playerId: { in: playerIds },
      minutes: { gt: 0 },
      game: {
        homeScore: { not: null },
        date: { gte: since, lt: asOf },
      },
    },
    select: {
      playerId: true,
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
      game: {
        select: {
          homeTeamId: true,
          awayTeamId: true,
        },
      },
      player: { select: { teamId: true } },
    },
  });
  const result: Record<
    string,
    {
      vsTop: { games: number; points: number; assists: number; rebounds: number; threes: number };
      vsBottom: { games: number; points: number; assists: number; rebounds: number; threes: number };
    }
  > = {};
  const empty = (): { games: number; points: number; assists: number; rebounds: number; threes: number } => ({
    games: 0,
    points: 0,
    assists: 0,
    rebounds: 0,
    threes: 0,
  });
  for (const l of logs) {
    const playerTeam = l.player.teamId;
    const oppTeam = l.game.homeTeamId === playerTeam ? l.game.awayTeamId : l.game.homeTeamId;
    if (!playerTeam) continue;
    const cur = (result[l.playerId] ??= { vsTop: empty(), vsBottom: empty() });
    if (topDefenseTeamIds.has(oppTeam)) {
      cur.vsTop.games += 1;
      cur.vsTop.points += l.points;
      cur.vsTop.assists += l.assists;
      cur.vsTop.rebounds += l.rebounds;
      cur.vsTop.threes += l.threesMade;
    } else if (bottomDefenseTeamIds.has(oppTeam)) {
      cur.vsBottom.games += 1;
      cur.vsBottom.points += l.points;
      cur.vsBottom.assists += l.assists;
      cur.vsBottom.rebounds += l.rebounds;
      cur.vsBottom.threes += l.threesMade;
    }
  }
  // Convert sums to per-game averages.
  for (const pid of Object.keys(result)) {
    const r = result[pid];
    for (const bucket of [r.vsTop, r.vsBottom]) {
      if (bucket.games > 0) {
        bucket.points = round(bucket.points / bucket.games, 1);
        bucket.assists = round(bucket.assists / bucket.games, 1);
        bucket.rebounds = round(bucket.rebounds / bucket.games, 1);
        bucket.threes = round(bucket.threes / bucket.games, 1);
      }
    }
  }
  return result;
}

// Project an individual player's scoring range for THIS game.
//
// Baseline = their recent PPG. Adjustment = how much the opponent gives up
// in their primary zone vs league average (~1.05 ePts). If opponent is
// "leaky" in that zone, tilt the range up; if stingy, down. Output is a
// three-point estimate (low/mid/high) where mid is ~baseline and the band
// widens with higher-volume players (more variance).
// Usage redistribution — when a star teammate is OUT, the remaining
// rotation absorbs his shots, possessions, and stat lines. Empirical
// validation (KD/Sheppard, Edwards/Conley, Embiid/Drummond, see commit
// log for the full study) showed two distinct beneficiary archetypes
// that the original "top 3 by shot volume" heuristic conflates:
//
//   1. ON-BALL VOLUME ABSORBERS — top scorers/creators who already
//      start. Shots come to them; minutes barely budge. Sengun,
//      Maxey, Edgecombe.
//   2. SAME-POSITION BACKUPS — bench guys at the injured star's
//      position who soak up his minutes. Sheppard (G when KD G/F is
//      out), Conley (G when Ant G is out), Drummond (C when Embiid
//      C is out). These were ENTIRELY MISSED by shot-volume ranking
//      because their volume is suppressed precisely when the star
//      plays — exactly the games we're ranking on.
//
// New algorithm:
//   1) Sum absorbed minutes = Σ star.seasonMinutesPerGame × statusWeight,
//      and absorbed impact = Σ impactValue × statusWeight.
//   2) Volume-absorber bucket: top 3 non-injured by shots30d, weighted
//      50/30/20. Boost = absorbed-impact × per-unit rates.
//   3) Position-backup bucket: non-injured players whose position
//      overlaps an injured star's, sorted by season minutes ascending
//      among players with headroom (< 28 MPG season). Top 1 backup
//      gets ~30% of absorbed minutes; top 2 gets ~12%. Backup boost
//      = lifted minutes × player's per-minute production rate.
//   4) Players in both buckets keep only the volume boost — they're
//      already starting and don't have minute headroom.
//
// Returns map of playerId → { points, rebounds, assists, threes,
// minutesLift } boosts. minutesLift drives a per-minute conversion in
// projectAllStats; points/rebounds/assists/threes are direct deltas.
export interface UsageBoost {
  points: number;
  rebounds: number;
  assists: number;
  threes: number;
  // Extra minutes the player is expected to play because a star is
  // out. Translated to per-stat bumps in projectAllStats using the
  // player's per-minute production. Zero for volume absorbers (their
  // minutes don't move; their usage does).
  minutesLift: number;
  reason: string; // e.g. "Sheppard — KD out, backup G"
  // Channel that produced this boost. Useful for tests and the UI
  // rationale (different copy for "minutes lift" vs "shots funneled
  // through him" — same outcome, different mechanism).
  channel: "volume" | "minutes";
}

// Position-overlap test. NBA position strings are coarse: "G", "F", "C",
// or hyphenated combos like "G-F", "F-C", "C-F", "F-G". Two players
// overlap if any single-letter position appears in both. Missing
// positions never overlap (we don't guess).
function positionsOverlap(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const aSet = new Set(a.toUpperCase().split("-"));
  for (const ch of b.toUpperCase().split("-")) if (aSet.has(ch)) return true;
  return false;
}

export function computeUsageRedistribution(
  contributors: TeamContext["topContributors"],
  injuries: Array<{ playerId: string; status: string; firstName: string; lastName: string; position?: string | null }>,
  impactByPlayer: Record<string, number>,
): Record<string, UsageBoost> {
  const out: Record<string, UsageBoost> = {};
  if (contributors.length === 0 || injuries.length === 0) return out;

  const weight = (s: string): number =>
    s === "out" ? 1 : s === "doubtful" ? 0.5 : s === "questionable" ? 0.25 : 0.1;

  const contribById = new Map(contributors.map((c) => [c.playerId, c]));

  // Walk injuries once: tally absorbed impact AND build the list of
  // out-star metadata (positions + minutes) we need for the position-
  // backup pass. Only stars (impact ≥ 25) absorb usage — fringe
  // rotation guys don't move enough volume to matter.
  let totalAbsorbed = 0;
  const outStarNames: string[] = [];
  const outStars: Array<{
    playerId: string;
    lastName: string;
    statusWeight: number;
    impact: number;
    position: string | null | undefined;
    minutesPool: number; // weighted minutes this star contributes to the absorbable pool
  }> = [];
  for (const inj of injuries) {
    const starContrib = contribById.get(inj.playerId);
    // Stored impactValue is sometimes 0 for legitimately high-volume
    // role players (DiVincenzo, etc.) because impact is derived from
    // a separate model that doesn't always populate the column. When
    // that happens, fall back to a shots30d-based proxy so we still
    // count their absorbed usage. Calibrated so a regular rotation
    // player (~200 shots / 30d) clears the 25 threshold via the
    // proxy. Stars with a real impactValue keep theirs (proxy never
    // lowers an existing impact).
    const storedImpact = impactByPlayer[inj.playerId] ?? 0;
    const proxyImpact =
      starContrib && starContrib.shots30d >= 100
        ? starContrib.shots30d / 8
        : 0;
    const impact = Math.max(storedImpact, proxyImpact);
    if (impact < 25) continue;
    const w = weight(inj.status);
    totalAbsorbed += w * impact;
    if (w >= 0.5) outStarNames.push(inj.lastName);
    // Star's typical minutes — prefer the long-term season anchor
    // here. Last-7 may already be 0 if they've been out, and the
    // pool we're redistributing is "minutes they'd play if healthy".
    const starMinutes =
      starContrib?.seasonMinutesPerGame || starContrib?.minutesPerGame || 32;
    outStars.push({
      playerId: inj.playerId,
      lastName: inj.lastName,
      statusWeight: w,
      impact,
      position: inj.position,
      minutesPool: starMinutes * w,
    });
  }
  if (totalAbsorbed < 15) return out; // negligible

  // Convert ELO impact to point/rebound/assist boosts for the volume
  // absorber bucket. Same coefficients as the original implementation —
  // they were calibrated against the global injury-drain math and don't
  // need to move just because we added a second beneficiary channel.
  const totalPointsBoost = totalAbsorbed * 0.04;
  const totalRebBoost = totalAbsorbed * 0.012;
  const totalAstBoost = totalAbsorbed * 0.015;
  const totalThreeBoost = totalAbsorbed * 0.005;

  const injuredIds = new Set(injuries.map((i) => i.playerId));
  const nonInjured = contributors.filter((c) => !injuredIds.has(c.playerId));
  if (nonInjured.length === 0) return out;

  // ---- Bucket 1: volume absorbers (top N by shot volume) -----------------
  // N scales with the size of the absorption pool. With one star out we
  // pick the top 3 — typical research-backed pattern is the #1 option
  // absorbs ~half, #2 a quarter, #3 the remainder. With two-plus stars
  // out (common in playoff / multi-injury scenarios — Edwards +
  // DiVincenzo for MIN), the pool is ~2× larger and a fourth
  // rotation player realistically absorbs meaningful volume too. Top 4
  // with proportionally tighter weights captures the McDaniels-shaped
  // gap where a high-MPG wing is right outside the top 3 by raw shot
  // count but is on the floor for every extra possession when the
  // primary wings are out.
  const absorberCount = outStars.length >= 2 ? 4 : 3;
  const volumeAbsorbers = [...nonInjured]
    .sort((a, b) => b.shots30d - a.shots30d)
    .slice(0, absorberCount);
  const volWeights =
    volumeAbsorbers.length === 1
      ? [1]
      : volumeAbsorbers.length === 2
        ? [0.65, 0.35]
        : volumeAbsorbers.length === 3
          ? [0.5, 0.3, 0.2]
          : [0.4, 0.25, 0.2, 0.15];

  const reasonName =
    outStarNames.length === 0
      ? "Star teammate sidelined"
      : outStarNames.length === 1
        ? `${outStarNames[0]} out`
        : `${outStarNames.slice(0, 2).join(" + ")} out`;

  for (let i = 0; i < volumeAbsorbers.length; i++) {
    const c = volumeAbsorbers[i];
    out[c.playerId] = {
      points: round(totalPointsBoost * volWeights[i], 2),
      rebounds: round(totalRebBoost * volWeights[i], 2),
      assists: round(totalAstBoost * volWeights[i], 2),
      threes: round(totalThreeBoost * volWeights[i], 2),
      minutesLift: 0,
      reason: `${reasonName} — usage absorbed (#${i + 1} option)`,
      channel: "volume",
    };
  }

  // ---- Bucket 2: same-position backups -----------------------------------
  // For each out-star with a known position, find the highest-headroom
  // non-injured teammate at the same position who isn't already a top-3
  // volume absorber. "Headroom" = season MPG well below starter level
  // (< 28). Backup minutes ≈ 30% of absorbed minutes pool to the top
  // backup, 12% to the second. These coefficients fall in the middle of
  // the empirical range (Sheppard +11/36 = 30%, Drummond +18/33 = 55%,
  // Conley +8/35 = 23%) — we deliberately skew low so a single playoff
  // anomaly doesn't over-project, and let the volume bucket pick up
  // any residual.
  const volumeIds = new Set(volumeAbsorbers.map((c) => c.playerId));
  const totalAbsorbedMinutes = outStars.reduce((s, x) => s + x.minutesPool, 0);
  if (totalAbsorbedMinutes <= 0) return out;

  // Candidate backups: non-injured, NOT already volume absorbers, with
  // headroom (< 28 MPG season). Two tiers:
  //   Tier A — position overlaps SOME out-star (Drummond when Embiid is
  //            out, Conley when Edwards is out). Preferred.
  //   Tier B — fallback when Tier A is empty. Some teams have no real
  //            same-position backup at all (Houston has no F backup
  //            behind KD with headroom — the rotation goes small-ball
  //            with more guard minutes). In that case, the highest-MPG
  //            non-volume player is the one who actually absorbs the
  //            minutes empirically. Filter is the same headroom rule.
  const headroomEligible = (c: ContribStub): boolean => {
    const seasonMpg = c.seasonMinutesPerGame || c.minutesPerGame || 0;
    return seasonMpg < 28;
  };
  const sortByHeadroom = (a: ContribStub, b: ContribStub) => {
    const am = a.seasonMinutesPerGame || a.minutesPerGame || 0;
    const bm = b.seasonMinutesPerGame || b.minutesPerGame || 0;
    if (Math.abs(am - bm) > 0.5) return bm - am;
    return b.shots30d - a.shots30d;
  };
  type ContribStub = (typeof nonInjured)[number];

  // Per-minute-rate gate. A deep-bench specialist with a thin role
  // (Tate at 8.8 MPG / ~3 PPG, or any sub-10-MPG cameo) can technically
  // pass the headroom check but would contribute almost nothing if
  // handed extra minutes. We require both a real reference window AND
  // a meaningful per-minute scoring rate before promoting a backup.
  const hasUsableRate = (c: ContribStub): boolean => {
    const refMin = c.minutesLast7 > 0 ? c.minutesLast7 : c.seasonMinutesPerGame;
    if (refMin < 10) return false; // sub-10 MPG sample is too thin to extrapolate
    const refPts = c.baselinePpg > 0 ? c.baselinePpg : c.roughPpg;
    return refPts / refMin > 0.3;
  };

  const tierA = nonInjured
    .filter((c) => !volumeIds.has(c.playerId) && headroomEligible(c))
    .filter((c) => outStars.some((s) => positionsOverlap(c.position, s.position)))
    .filter(hasUsableRate)
    .sort(sortByHeadroom);

  // Tier B — headroom-only pool. Used to fill the #2 backup slot when
  // Tier A only has one player, and as the entire pool when Tier A is
  // empty (no positional backup with a real role, e.g. KD/F out on
  // Houston where the only F backup with headroom is a 9-MPG specialist).
  const tierAIds = new Set(tierA.map((c) => c.playerId));
  const tierB = nonInjured
    .filter((c) => !volumeIds.has(c.playerId) && !tierAIds.has(c.playerId) && headroomEligible(c))
    .filter(hasUsableRate)
    .sort(sortByHeadroom);

  // Compose: top of Tier A first (positional match preferred), then
  // either #2 from Tier A or #1 from Tier B if Tier A only had one.
  const backupCandidates: ContribStub[] = [];
  if (tierA[0]) backupCandidates.push(tierA[0]);
  if (tierA[1]) backupCandidates.push(tierA[1]);
  else if (tierB[0]) backupCandidates.push(tierB[0]);

  const backupTakes = [0.3, 0.12]; // top 1 / top 2 share of absorbed minutes
  for (let i = 0; i < Math.min(backupCandidates.length, 2); i++) {
    const c = backupCandidates[i];
    const minutesLift = totalAbsorbedMinutes * backupTakes[i];
    if (minutesLift < 1.5) continue; // not worth surfacing as a factor

    // Per-minute production. Prefer last-7 (matches our new baseline
    // window); fall back to season. If we have neither, skip — we
    // don't want to invent rates from thin air.
    const refMinutes = c.minutesLast7 > 0 ? c.minutesLast7 : c.seasonMinutesPerGame;
    if (refMinutes <= 0) continue;
    const refPts = c.baselinePpg > 0 ? c.baselinePpg : c.roughPpg;
    const refReb = c.reboundsPerGame;
    const refAst = c.assistsPerGame;
    const refThree = c.threesMadePerGame ?? 0;
    const ptsPerMin = refPts / refMinutes;
    const rebPerMin = refReb / refMinutes;
    const astPerMin = refAst / refMinutes;
    const threePerMin = refThree / refMinutes;

    // The backup doesn't extrapolate at the FULL per-minute rate —
    // backups in expanded roles tend to lose efficiency on the larger
    // workload. 0.85 is a conservative scaling. Empirically Sheppard
    // bumped from ~0.51 → ~0.51 PPG/min so this is mild; safer to
    // under-project than over-project on a small sample.
    const SCALE = 0.85;

    // Find the most relevant out-star for the reason string (the one
    // whose position best overlaps and who has the highest impact).
    const matchingStar =
      outStars
        .filter((s) => positionsOverlap(c.position, s.position))
        .sort((a, b) => b.impact * b.statusWeight - a.impact * a.statusWeight)[0] ??
      outStars[0];

    out[c.playerId] = {
      points: round(minutesLift * ptsPerMin * SCALE, 2),
      rebounds: round(minutesLift * rebPerMin * SCALE, 2),
      assists: round(minutesLift * astPerMin * SCALE, 2),
      threes: round(minutesLift * threePerMin * SCALE, 2),
      minutesLift: round(minutesLift, 1),
      reason: `${matchingStar.lastName} out — backup ${matchingStar.position ?? "rotation"} stepping into +${minutesLift.toFixed(1)} MPG`,
      channel: "minutes",
    };
  }
  return out;
}

// Per-player POINTS projection. Returns low/mid/high in points along with a
// structured `factors` array describing every signal that contributed —
// the UI uses this to show "why this player projects high/low".
//
// All factors are point deltas applied to the baseline PPG. Positive =
// pushes projection up (over lean); negative = pushes down (under lean).
// The mid is baseline + sum of all factor deltas.
function projectPlayerScoring(
  contributor: TeamContext["topContributors"][number],
  opponentDefenseByZone: Record<string, { ePts: number; share: number }>,
  usageBoost?: UsageBoost,
  splitContext?: {
    isHome?: boolean;
    // closeoutOpportunity / eliminationGame removed (May 2026 review):
    // both factor branches that consumed these flags were retired
    // when the V3 audit found rawScale -3 to -6 over 60-75 fires
    // each (wrong-direction signal). The flags still flow through
    // the LLM matchup-payload (see line ~1241 prompt) so the AI
    // summary can still describe closeout/elimination context — that
    // path is fine because the AI is generating prose, not numeric
    // factor deltas.
    rest?: { daysOfRest: number | null; isBackToBack: boolean; isWellRested: boolean };
    impliedTeamTotal?: number;
    teamRecentScoringAvg?: number;
    projectedAbsMargin?: number;
    // Tier-1 audit additions (May 2026):
    // - projectedSignedMargin: this team's perspective. Positive when
    //   this team is favored, negative when underdog. Drives the
    //   asymmetric blowout factor — favorites lose 4Q minutes, but
    //   underdogs often see star usage SPIKE in 12+ deficits as the
    //   team chucks heat-checks (CTG: ~+1.5 PPG for losing-team stars
    //   in 15+ deficit games vs ~−3 PPG for winning-team stars).
    // - paceVsLeague: matchup pace minus league average. Was previously
    //   only fed to non-points stats; the comment claimed pace was
    //   "absorbed by zones" but zones encode efficiency not volume.
    projectedSignedMargin?: number;
    paceVsLeague?: number;
    // Cold-start signal: caller has confirmed there are NO per-pair
    // ridge effects in the TeammateOutEffect table for this player.
    // The ridge layer (`applyTeammateOutEffectsToProjections`) will
    // therefore emit nothing for teammate-out, leaving us with no
    // signal at all unless we fall back to the minutes-redistribution
    // heuristic. When this flag is true AND `usageBoost` is set, we
    // emit the heuristic factor at half-strength as a directional
    // nudge. When false (the common case for established players),
    // the ridge layer owns the signal end-to-end and we skip the
    // heuristic emit to avoid double-counting.
    teammateOutColdStart?: boolean;
  },
): {
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  rationale: string;
  factors: Array<{ label: string; delta: number; detail: string }>;
} {
  const LEAGUE_AVG_EPTS = 1.05;
  const baseline = contributor.baselinePpg > 0 ? contributor.baselinePpg : contributor.roughPpg;
  const factors: Array<{ label: string; delta: number; detail: string }> = [];

  // Factor 1: last-3 acceleration vs last-7 baseline.
  //
  // ⚠ Overlap-aware: last-3 games are NESTED inside last-7, so the
  // same hot/cold games that lift the last-7 median ALSO show up as
  // "acceleration." Without compensation, this double-counts the
  // recent trend (the projection's `baseline` IS the last-7-ish
  // median, then we'd add another nudge in the same direction).
  //
  // Two compensations applied:
  //   1. Threshold raised: was `max(2.0, baseline*0.08)`, now
  //      `max(3.0, baseline*0.12)` — only fires on materially-larger
  //      divergences that survive the overlap noise.
  //   2. Coefficient halved: was 0.3, now 0.15. Roughly 3/7 ≈ 43% of
  //      last-7 IS last-3, so the apparent accel overstates the
  //      true non-overlap trend by ~2×. Halving compensates.
  //
  // For a player with last7=25 / last3=30 (raw accel +5.0):
  //   Old: trendDelta = +5.0 × 0.3 = +1.5 (overcounted vs the
  //        baseline already including last-3's contribution)
  //   New: trendDelta = +5.0 × 0.15 = +0.75 (correctly damped)
  if (contributor.ppgLast7 > 0 && contributor.ppgLast3 > 0) {
    // Blend median + mean for accel detection.
    //
    // Median (existing): outlier-resistant — a 30 → 30 → 13 last-3 has
    // median 30, no signal. Good for baseline projection.
    // Mean: catches outliers — same last-3 has mean 24.3, real cooling
    // signal. Bad for baseline (single bad game shouldn't crater proj)
    // but USEFUL for "is this player trending down" detection.
    //
    // 50/50 blend: median dominates the typical case (no outlier →
    // mean ≈ median, blend = median), but a single outlier shows up
    // as half its raw signal — enough to fire the factor when threshold
    // is crossed. Threshold tightened from max(3.0, baseline*0.12) to
    // max(2.0, baseline*0.08) so smaller swings surface a real signal.
    const accelMedian = contributor.ppgLast3 - contributor.ppgLast7;
    const last3Mean = contributor.recent.points.last3Mean;
    const last7Mean = contributor.recent.points.last7Mean;
    const accelMean =
      last3Mean > 0 && last7Mean > 0 ? last3Mean - last7Mean : accelMedian;
    const accel = 0.5 * accelMedian + 0.5 * accelMean;
    if (Math.abs(accel) >= Math.max(2.0, baseline * 0.08)) {
      // [ASYMMETRIC GATE — V4 backtest audit (May 2026)]
      // For POINTS specifically (this function only emits for points
      // — projectGenericStat handles other stats), the empirical data
      // shows a strong asymmetry:
      //   - "Heating up" (accel > 0): hit rate 0.36, rawScale -2.02
      //     over n=32 — ANTI-signal. SUPPRESSED at source.
      //   - "Cooling off" (accel < 0): hit rate 0.60, real signal but
      //     OVER-FIRES on magnitude. Audit (n=39) showed:
      //       predicted delta avg: -1.17 (factor pulled projection
      //         down by 1.17 PPG when fired)
      //       actual delta avg: -0.12 (actual outcome was nearly flat)
      //     Net: factor over-corrects by ~1 PPG per fire, contributing
      //     to systematic under-projections on players who go off
      //     after a cool stretch (mean reversion bites the factor).
      //     User's "most points projections going under actual" report
      //     traced to this factor on 4 of 8 worst-residual rows
      //     (Banchero, Bridges, Cameron Johnson, D. White).
      //
      //   Fix (May 2026 #2): coefficient 0.15 → 0.05 + cap 0.08 → 0.04.
      //   Same directional signal but the magnitude now matches the
      //   empirical actual-delta of -0.12 instead of overshooting
      //   to -1.17. Aggressively reduce rather than remove because
      //   directional hit rate IS positive (0.60 > 0.50).
      //
      // Note: rebounds + assists Heating up fires (in
      // projectGenericStat) ARE positive signal — rebounds rawScale
      // +4.16 over n=59. So the gate is points-specific. Cooling off
      // emits at reduced magnitude for points; Heating up is fully
      // suppressed.
      const isHeatingUp = accel > 0;
      if (isHeatingUp) {
        // Skip emit. Calibration loop's directional gate would
        // partially shrink this, but at hit-rate 0.36 the right call
        // is suppress-at-source, not lean on the post-hoc shrink.
      } else {
        // Coefficient 0.05 (was 0.15) and cap 4% baseline (was 8%) —
        // see audit comment above for empirical sizing.
        const trendDelta = clamp(accel * 0.05, -baseline * 0.04, baseline * 0.04);
        factors.push({
          label: "Cooling off",
          delta: trendDelta,
          detail: `Last 3: median ${contributor.ppgLast3.toFixed(1)} / mean ${last3Mean.toFixed(1)} PPG vs last 7 median ${contributor.ppgLast7.toFixed(1)} / mean ${last7Mean.toFixed(1)} (blended accel ${accel.toFixed(1)}, overlap-damped, under-projection-corrected).`,
        });
      }
    }
  }

  // Factor 2: opponent defense in primary zone. If the matchup gives the
  // player good looks at his bread-and-butter spot, he scores more.
  if (contributor.primaryZone && opponentDefenseByZone[contributor.primaryZone]) {
    const oppEpts = opponentDefenseByZone[contributor.primaryZone].ePts;
    const eptsDelta = (oppEpts - LEAGUE_AVG_EPTS) / LEAGUE_AVG_EPTS;
    const zoneWeight = contributor.primaryZoneShare;
    const matchupDelta = clamp(baseline * eptsDelta * zoneWeight * 0.5, -2.8, 2.8);
    if (Math.abs(matchupDelta) >= 0.5) {
      const direction =
        eptsDelta > 0.02 ? "leaky" : eptsDelta < -0.02 ? "stingy" : "neutral";
      factors.push({
        label:
          matchupDelta > 0
            ? "Favorable matchup"
            : "Tough matchup",
        delta: matchupDelta,
        detail: `Opponent ${direction} at ${contributor.primaryZone} (${oppEpts.toFixed(2)} ePts allowed vs league ${LEAGUE_AVG_EPTS}). Player takes ${Math.round(contributor.primaryZoneShare * 100)}% of his shots there.`,
      });
    }
  }

  // Factor 3: usage redistribution from injured teammates. Two distinct
  // mechanisms produce a boost — volume absorption (more shots come to
  // an existing starter) and minutes lift (a backup steps into the
  // injured star's role). Same delta target, different rationale copy.
  // Threshold of 0.3 matches the noise floor used elsewhere — was 0.5,
  // which dropped legitimate #3-volume-absorber bumps when a single
  // star is out and silently zeroed out modest absorbers when multiple
  // teammates are out.
  // usageBoost emit — gated to ONLY fire as a cold-start fallback.
  // Audit (May 2026) found the heuristic was double-counting with the
  // ridge `TeammateOutEffect` layer for established players (worse:
  // it has no exposure check while the ridge path does). For players
  // WITH ridge data, we now skip this emit entirely; the per-pair
  // ridge layer owns the signal. For cold-start cases (rookies, mid-
  // season acquisitions, players with no ≥4-out-game pair fits), the
  // ridge layer fires nothing and we'd lose the directional nudge
  // entirely without a fallback. The flag below tells us which we're
  // in. Magnitude is HALVED in the cold-start path because (a) the
  // heuristic still doesn't exposure-check, and (b) the calibration
  // loop will dial in if it's actually under-firing on cold starts.
  if (
    splitContext?.teammateOutColdStart === true &&
    usageBoost &&
    usageBoost.points >= 0.3
  ) {
    const halved = usageBoost.points * 0.5;
    const detail =
      usageBoost.channel === "minutes"
        ? `${usageBoost.reason}. +${usageBoost.minutesLift.toFixed(1)} MPG at his per-minute rate translates to ~${halved.toFixed(1)} extra points (cold-start: half-strength fallback because no per-pair ridge data is available yet for this player).`
        : `${usageBoost.reason}. Adds ~${halved.toFixed(1)} pts (cold-start: half-strength fallback because no per-pair ridge data is available yet).`;
    factors.push({
      label:
        usageBoost.channel === "minutes"
          ? "Minutes lift (teammate out · cold-start)"
          : "Teammate out · cold-start",
      delta: halved,
      detail,
    });
  }

  // Factor 4: minutes-per-game sanity check. Stars play 32-38 minutes;
  // anyone projecting heavy points but only logging 22 mins a night is
  // either coming off the bench or on a minutes restriction. Prefer
  // last-7 minutes (matches the new baseline window) and fall back to
  // last-10 / season if that sample is empty.
  const roleMinutes =
    contributor.minutesLast7 > 0
      ? contributor.minutesLast7
      : contributor.minutesLast10 > 0
        ? contributor.minutesLast10
        : contributor.minutesPerGame;
  if (roleMinutes > 0 && roleMinutes < 28) {
    // Cap projection at minutes × 0.85 PPG-per-minute (approximate league
    // average for high-usage scorers). Effectively reduces the projection
    // for limited-minute players who'd otherwise extrapolate too high.
    const mpgCap = roleMinutes * 0.82;
    if (baseline > mpgCap + 4) {
      const mpgDelta = mpgCap - baseline;
      factors.push({
        label: "Limited minutes",
        delta: mpgDelta * 0.5, // partial weight — don't over-correct
        detail: `Only ${roleMinutes.toFixed(1)} MPG (last 7) — caps upside vs full-time starters.`,
      });
    }
  }

  // Factor 5: vs-this-opponent split. Quoted in points-only here because
  // PPG is the headline scoring projection; sample-regressed so a 2-game
  // streak doesn't blow up the projection. Mirror of the generic-stat
  // version's behavior. Sample threshold raised to 3 (was 2) — 2-game
  // streaks were too noisy and produced false positives where a player
  // had two big games against tonight's opponent for non-repeatable reasons.
  const splits = contributor.splits;
  if (splits?.vsOpponent && splits.vsOpponent.sample >= 3 && baseline > 0) {
    const vs = splits.vsOpponent;
    const vsDelta = vs.points - baseline;
    const w = vs.sample / (vs.sample + 4);
    if (Math.abs(vsDelta) >= Math.max(1.0, baseline * 0.08)) {
      const adj = clamp(vsDelta * 0.4 * w, -baseline * 0.18, baseline * 0.18);
      if (Math.abs(adj) >= 0.4) {
        factors.push({
          label: vsDelta > 0 ? "Owns this matchup" : "Struggles vs this opponent",
          delta: adj,
          detail: `Vs this opponent: ${vs.points.toFixed(1)} PPG over ${vs.sample} games (baseline ${baseline.toFixed(1)}, ${vsDelta > 0 ? "+" : ""}${vsDelta.toFixed(1)}).`,
        });
      }
    }
  }

  // Factor 5.5: 2-way intersection — vs THIS opponent AT this venue.
  //
  // Captures the "vs ATL at HOME averaging 38.2 PRA" type expert
  // conditioning. When a player has played the opponent multiple times
  // at the SAME venue we're projecting tonight (home or road), and
  // their performance there meaningfully diverges from BOTH the broad
  // vs-opponent split AND their general home/road split, that's a
  // signal pure additive single-axis splits would miss.
  //
  // Why fire this on top of the simple vs-opponent and home/road
  // factors? Because the additive sum can mask conjunction effects:
  // a player might be average vs the opponent overall AND average at
  // home, but devastating vs THIS opponent specifically AT home — or
  // the inverse. This factor catches that residual.
  //
  // Heavy Bayesian shrinkage: sample is typically 2-5 games, so we
  // pull hard toward zero. Min sample raised to 4 to avoid micro-
  // sample false positives. The factor only fires when the conjunction
  // delta exceeds the additive delta — i.e., when the 2-way actually
  // adds information beyond the single-axis splits.
  if (splitContext?.isHome != null && splits && baseline > 0) {
    const sameSideVsOpp = splitContext.isHome
      ? splits.vsOpponentHome
      : splits.vsOpponentAway;
    if (sameSideVsOpp && sameSideVsOpp.sample >= 4) {
      const conditionalDelta = sameSideVsOpp.points - baseline;
      // Compare to what additive single-axis splits would predict.
      // If the 2-way is just the sum of (vsOpp residual) + (home/road residual),
      // it's not adding information — skip.
      const vsOppResidual = splits.vsOpponent
        ? splits.vsOpponent.points - baseline
        : 0;
      const venueSplit = splitContext.isHome ? splits.home : splits.away;
      const venueResidual = venueSplit ? venueSplit.points - baseline : 0;
      const additivePrediction = vsOppResidual + venueResidual;
      const incrementalDelta = conditionalDelta - additivePrediction;
      // Fire only when the conjunction adds meaningful info beyond additive.
      // 1.5 PPG threshold ≈ 6% of typical baseline.
      if (Math.abs(incrementalDelta) >= Math.max(1.5, baseline * 0.06)) {
        // Heavy shrinkage on top of the incremental signal — n/(n+8)
        // pulls 4-game samples to ~33% credit, 8-game to 50%.
        const shrink = sameSideVsOpp.sample / (sameSideVsOpp.sample + 8);
        const adj = clamp(
          incrementalDelta * 0.35 * shrink,
          -baseline * 0.10,
          baseline * 0.10,
        );
        if (Math.abs(adj) >= 0.4) {
          const venue = splitContext.isHome ? "at home" : "on the road";
          factors.push({
            label:
              adj > 0
                ? `Owns this matchup ${venue}`
                : `Struggles vs this opponent ${venue}`,
            delta: adj,
            detail:
              `Vs this opponent ${venue}: ${sameSideVsOpp.points.toFixed(1)} PPG over ${sameSideVsOpp.sample} games — ` +
              `${incrementalDelta > 0 ? "+" : ""}${incrementalDelta.toFixed(1)} beyond what single-axis splits predict (shrunk to ${Math.round(shrink * 100)}% confidence).`,
          });
        }
      }
    }
  }

  // Factor 6 — UNIVERSAL home/road advantage (re-introduced May 2026
  // after the V4 backtest correctly killed the per-player Bayesian-
  // blended split version. Home court is one of the most-documented
  // effects in NBA analytics — ~58% home win rate, ~2.5 PPG team
  // total spread — so removing it entirely was overcorrection. The
  // V4 anti-signal came from trying to compute a per-player career
  // home/road delta on noisy 7-12 game samples; that signal got
  // wiped out by team-level form and ended up wrong-direction.
  //
  // The right shape is a UNIVERSAL constant — every home player
  // gets a small bump, every road player a small dampen — with
  // exposure correction so we don't double-count the part of the
  // baseline that already came from home games.
  //
  // Magnitude: team-level home advantage is ~2.5 pts of game total
  // (~1.25 pts on offense). Spread across a 5-man rotation =
  // ~0.25 PPG per player. Conservative starting estimate; the
  // calibration loop will scale up or down based on reconciled data.
  //
  // Exposure: contributor.splits.home.sample / total → fraction of
  // the recent baseline window that was at home. If tonight is home
  // and 5/7 baseline games were home, only the residual 2/7 of the
  // bump applies (the rest is already encoded in the baseline).
  if (splits && splitContext?.isHome != null && baseline > 0) {
    const homeSample = splits.home?.sample ?? 0;
    const awaySample = splits.away?.sample ?? 0;
    const totalSample = homeSample + awaySample;
    if (totalSample >= 4) {
      const homeShare = homeSample / totalSample;
      const HOME_BUMP_PER_GAME = 0.25; // PPG per player; calibration tunes
      // Tonight is home: applied = (1 - homeShare) * bump
      // Tonight is road: applied = -homeShare * bump   (negative; baseline over-counts home)
      const exposureResidual = splitContext.isHome ? 1 - homeShare : -homeShare;
      const adj = HOME_BUMP_PER_GAME * exposureResidual;
      if (Math.abs(adj) >= 0.1) {
        factors.push({
          label: splitContext.isHome ? "Home court (residual)" : "Road dampen (residual)",
          delta: adj,
          detail:
            `Universal home-court ~+0.25 PPG; baseline mix was ${homeSample}H/${awaySample}A so only ` +
            `${(Math.abs(exposureResidual) * 100).toFixed(0)}% of the bump applies as residual.`,
        });
      }
    }
  }

  // Factor 6.5 (REMOVED): "Production scales with minutes" /
  // "Limited on heavy-minute nights" — the per-game heavy/light
  // split factor.
  //
  // REMOVED based on V2 factor-strength audit (Path C, May 2026):
  //   points: rawScale = -1.81 over 66 fires (INVERTED)
  //   pra·points: rawScale = -1.24 (INVERTED)
  //   rebounds: rawScale = -0.75 (INVERTED)
  //   pra·rebounds: rawScale = -10.58 (strongly INVERTED)
  //   assists: rawScale = -2.06 (INVERTED)
  //
  // Consistent across stat AND PRA composites, so this isn't an
  // attribution artifact — the factor is genuinely predicting
  // wrong direction. Hypothesis: heavy-minute games tend to be
  // CLOSE games where defenses tighten and per-minute production
  // falls — the opposite of "more minutes → more stats." The
  // existing "Limited minutes" factor (line 6037) and the
  // calibration-shrunk versions of these factors handle the
  // legitimate minutes-bound capping.
  //
  // Calibration was already zeroing this out (SCALE_MIN=0), but
  // removing it from emit-time eliminates the noise from factor
  // lists shown to users.

  // Factor 7 (REMOVED): "Closeout opportunity" / "Elimination game"
  // playoff context boost.
  //
  // REMOVED based on V3 audit (May 2026):
  //   points: rawScale = -3.29 (Closeout) over 75 fires (INVERTED)
  //   pra·points: rawScale = -3.10 (Closeout) over 75 fires (INVERTED)
  //   points: rawScale = -4.23 (Elimination) over 60 fires (INVERTED)
  //   pra·points: rawScale = -5.89 (Elimination) over 60 fires (INVERTED)
  //
  // The intuition (stars lift volume by 3-5% in closeout/elimination
  // games due to motivation) doesn't replicate empirically. Players
  // tend to score LESS in those games on average — possibly because
  // defenses tighten and pace slows in must-win playoff scenarios.
  // Calibration was zeroing these out anyway (SCALE_MIN=0), but
  // emit-time removal eliminates UI noise.

  // Factor 8: rest. Back-to-backs depress production ~4-6% — that
  // signal is well-supported by the data (older stars + big-minute
  // role players measurably underperform on B2Bs). The "Well-rested"
  // bonus arm was removed: 2-3 days off is the modal NBA schedule,
  // so emitting a +2% bump on any non-B2B baselined the projection
  // upward for almost every game without a corresponding empirical
  // signal. We keep the B2B penalty since the asymmetry is real.
  // Fix 2.6 (May 2026 audit): venue-asymmetric multiplier. Cleaning
  // the Glass + FiveThirtyEight 2017 study: away B2Bs drop scoring
  // 5-7%, home B2Bs only 2-3% (travel + circadian compounding).
  // Previously a flat 4.5% — accurate-on-average but biased home/away.
  // Conservative split: 3.0% home, 5.5% away. Single label preserves
  // calibration history and lets the loop tune the midpoint.
  if (splitContext?.rest && baseline > 0 && splitContext.rest.isBackToBack) {
    const isAway = splitContext.isHome === false;
    const pct = isAway ? 0.055 : 0.030;
    factors.push({
      label: "Back-to-back",
      delta: -baseline * pct,
      detail: `Team played yesterday — ${isAway ? "away" : "home"} B2Bs depress production ~${(pct * 100).toFixed(1)}% (literature: 5-7% away vs 2-3% home from rotation fatigue + travel).`,
    });
  }

  // Factor 9: implied team total vs RECENT (last-10) scoring average.
  // The compared baseline used to be the 200-day season average, which
  // virtually always exceeded Vegas's implied number — so "Low-total
  // game" fired on nearly every projection even when Vegas's number
  // was reasonable for the matchup. Switching to last-10 makes the
  // factor only fire when Vegas genuinely diverges from the team's
  // current scoring environment. Threshold also bumped 4 → 6 so we
  // don't fire on borderline diffs that often show up after rounding.
  if (
    splitContext?.impliedTeamTotal != null &&
    splitContext?.teamRecentScoringAvg != null &&
    splitContext.teamRecentScoringAvg > 0 &&
    baseline > 0
  ) {
    const totalDelta = splitContext.impliedTeamTotal - splitContext.teamRecentScoringAvg;
    if (Math.abs(totalDelta) >= 6) {
      const adj = clamp(baseline * totalDelta * 0.004, -baseline * 0.12, baseline * 0.12);
      if (Math.abs(adj) >= 0.3) {
        factors.push({
          label: totalDelta > 0 ? "High-total game" : "Low-total game",
          delta: adj,
          detail: `Vegas implies ${splitContext.impliedTeamTotal.toFixed(0)} for the team (last-10 avg ${splitContext.teamRecentScoringAvg.toFixed(0)}, ${totalDelta > 0 ? "+" : ""}${totalDelta.toFixed(0)}).`,
        });
      }
    }
  }

  // Factor 10: blowout risk — ASYMMETRIC (Tier-1, May 2026 audit).
  // The prior symmetric form penalized both teams equally; CTG and
  // Inpredictable PBP work shows that's wrong. Favorite stars LOSE
  // 4Q minutes (rotation pulls). Underdog stars actually GAIN ~1-2
  // PPG of empty-calorie heat-check scoring (down 18, take wild
  // shots). With projectedSignedMargin we can now distinguish.
  if (
    splitContext?.projectedAbsMargin != null &&
    splitContext.projectedAbsMargin >= 15 &&
    baseline > 0
  ) {
    const overage = splitContext.projectedAbsMargin - 15;
    const isFavored = (splitContext.projectedSignedMargin ?? 0) > 0;
    // Fix A4 (May 2026 audit): starter-class gate. The reversal in
    // applyContextFactorsToProjections only fires on seasonMpg >= 25;
    // bench scorers (baseline points < 12) used to receive the full
    // -8% blowout-favored hit with no offsetting layer. Use the
    // points baseline as a starter-class proxy: 12 PPG ≈ "in the
    // rotation enough to lose 4Q minutes." Bench guys (baseline < 12)
    // often actually GAIN minutes in blowouts, so suppressing this
    // factor is the right call for them.
    const isStarterClass = baseline >= 12;
    if (isFavored && isStarterClass) {
      // Favorite: rotation pulls. Same magnitude as prior symmetric.
      const adj = -baseline * Math.min(0.08, overage * 0.005);
      if (Math.abs(adj) >= 0.3) {
        factors.push({
          label: "Blowout risk (favored)",
          delta: adj,
          detail: `Projected margin ${splitContext.projectedAbsMargin.toFixed(0)} (favored) — wide gaps mean rotation pulls in the 4th.`,
        });
      }
    } else if (!isFavored && splitContext.projectedSignedMargin != null) {
      // Underdog: heat-check chuck volume up. Smaller and capped at +5%.
      // Fix (May 2026 review): the prior `else if (splitContext.projectedSignedMargin
      // != null)` ALSO fired for FAVORED bench scorers (baseline < 12) —
      // applying a positive "Underdog garbage-time bump" to a player on
      // the favored team. Sign and label both wrong. Gate explicitly on
      // `!isFavored` so only true underdogs receive the bump. Favored
      // bench scorers (who naturally GAIN minutes in blowouts) get
      // neither factor — that's correct because their gain is already
      // captured by the minutes-projection block downstream.
      const adj = baseline * Math.min(0.05, overage * 0.003);
      if (Math.abs(adj) >= 0.3) {
        factors.push({
          label: "Underdog garbage-time bump",
          delta: adj,
          detail: `Projected margin ${splitContext.projectedAbsMargin.toFixed(0)} (trailing) — losing-team primaries chuck heat-checks; ~+1-2 PPG of empty-calorie volume.`,
        });
      }
    }
  }

  // Factor 11 (Tier-1, May 2026): pace adjustment for POINTS.
  // The prior comment claimed pace was "absorbed by the matchup zones,"
  // but zones encode per-shot EFFICIENCY, not shot VOLUME — a 25 PPG
  // scorer in a pace-92 game has fewer attempts regardless of zone
  // efficiency. Gentler coefficient (0.010 vs 0.018 for assists)
  // because some pace effect IS already absorbed via the team-recent-
  // scoring vs implied-team-total factor; this catches the residual.
  if (
    splitContext?.paceVsLeague != null &&
    Math.abs(splitContext.paceVsLeague) >= 1.5 &&
    baseline > 0
  ) {
    const delta = baseline * splitContext.paceVsLeague * 0.010;
    if (Math.abs(delta) >= 0.3) {
      factors.push({
        label: splitContext.paceVsLeague > 0 ? "Fast-paced matchup" : "Slow-paced matchup",
        delta,
        detail: `Matchup pace ${splitContext.paceVsLeague > 0 ? "+" : ""}${splitContext.paceVsLeague.toFixed(1)} vs league — affects shot volume on top of zone efficiency.`,
      });
    }
  }

  const totalDelta = factors.reduce((s, f) => s + f.delta, 0);
  const maxAdjustment = Math.max(3.5, baseline * 0.18);
  const clampedDelta = clamp(totalDelta, -maxAdjustment, maxAdjustment);
  const mid = Math.max(0, baseline + clampedDelta);
  // Variance band: ±18% for stars, ±22% for role players. Tighter than
  // before because real PPG (not shot-makes) is a more reliable baseline.
  const band = baseline > 18 ? 0.18 : 0.22;
  const low = Math.max(0, mid * (1 - band));
  const high = mid * (1 + band);
  const leaning =
    clampedDelta > baseline * 0.04
      ? "over"
      : clampedDelta < -baseline * 0.04
      ? "under"
      : "neutral";
  // Compact one-line rationale (used in template + Claude payload).
  const rationale =
    factors.length === 0
      ? `baseline ${baseline.toFixed(1)} PPG, no significant matchup adjustments`
      : `baseline ${baseline.toFixed(1)} PPG; ${factors.map((f) => `${f.label} ${f.delta >= 0 ? "+" : ""}${f.delta.toFixed(1)}`).join("; ")}`;
  return {
    low: round(low, 1),
    mid: round(mid, 1),
    high: round(high, 1),
    leaning,
    rationale,
    factors,
  };
}

// ---------------------------------------------------------------------------
// Multi-stat projections (rebounds, assists, threes, PRA).
//
// For each non-points stat we apply the same skeleton as the points
// projection: baseline from NBA.com season averages, plus deltas for usage
// redistribution and pace. Non-points stats are noisier and have no
// per-player matchup signal we can lean on (we don't have closest-defender
// data ingested), so the variance band is wider and the only adjustment is
// usage and pace.
//
// PRA = points + rebounds + assists, recomputed from each component
// projection so the line is internally consistent.
// ---------------------------------------------------------------------------

export type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

export interface StatProjection {
  stat: StatKind;
  baseline: number;
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  // Tier-1 (May 2026): the model's pre-anchor mid, BEFORE the
  // multi-book median soft anchor blends `mid` toward sportsbook
  // consensus. Surfaced so the UI can compute and display the
  // model's standalone edge (`rawMid - bookLine`) separately from
  // the displayed/blended mid. Optional for backward compatibility
  // with existing rows; absent when no market signal was available.
  rawMid?: number;
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Per-stat last-N averages so the frontend can show stat-relevant recent
  // numbers (APG / RPG / 3PG) on assist / rebound / three props instead of
  // always-PPG. Computed from per-game logs in buildTeamContext. last7
  // is the new primary baseline window; the others remain for context.
  last10?: number;
  last7?: number;
  last5?: number;
  last3?: number;
  // Sportsbook prop line captured at projection time. When present, admin
  // grading uses this as the actual line; when null/missing the grader
  // falls back to `baseline` and labels it as a baseline proxy. Frozen at
  // pick time so the grading reflects the line the user actually saw,
  // not whatever the line moved to later.
  bookLine?: {
    value: number;
    book: string;
    capturedAt: string;
    // True when this line is the FIRST CAPTURE (pregame snapshot,
    // locked at first analyze). False/absent when it's a fresh
    // post-tipoff value (live in-game line that may have drifted
    // away from the pregame line as players have hot/cold starts).
    // Frontend uses this to color pregame lines in default style and
    // live lines in a distinct (warning) color so the user always
    // knows which number they're looking at.
    isPregame?: boolean;
  } | null;
  // ALL books currently offering this prop (preserved in addition to the
  // single best `bookLine` above). Powers the multi-book consensus
  // signal: if 4 books all sit at 20.5 and the model says 25, that's
  // strong market consensus that 20.5 is the right number; if the books
  // are scattered between 18.5 and 22.5, the market is also unsure and
  // the edge is more contested.
  bookLines?: Array<{ book: string; line: number; oddsAmerican?: number | null }>;
  // First-captured line for this prop (sticky from PlayerPropPrediction
  // snapshot, locked at first prediction time per the calibration
  // workflow). Compared against current `bookLine.value` to detect
  // line MOVEMENT — sharp money moving the line in our direction is a
  // stronger consensus signal than any pundit article.
  firstBookLine?: { value: number; book: string; capturedAt: string } | null;
  // Derived market signal — populated downstream from bookLines /
  // firstBookLine to keep the type self-describing.
  marketSignal?: {
    // Number of books offering this prop and how many sit within ±0.5
    // of the median. High agreement = the market has converged on a
    // line; low agreement = books are scattered, edge less reliable.
    bookCount: number;
    booksAtConsensus: number;
    medianLine: number;
    spread: number; // max - min across books
    // Movement vs first-captured line. Positive = line moved up
    // (favors over); negative = line moved down (favors under). Null
    // when no first-capture snapshot exists yet (cold start).
    movementDelta: number | null;
    // True when line moved IN THE DIRECTION of our pick — sharp
    // money agreeing with the model. False when it moved against us.
    sharpAgreement: boolean | null;
    // Phase 2: expert-pick consensus from scraped public sources
    // (Reddit r/sportsbook daily threads, etc.) processed through
    // Claude to extract structured picks. `expertAgree` = number of
    // independent sources that took the SAME side as the model.
    // `expertDisagree` = sources that took the opposite. Together
    // they let the strength calculator say "model + 3 experts =
    // strong" or "model edges over but 4 experts say under = pass."
    expertAgree?: number;
    expertDisagree?: number;
    expertTopRationale?: string | null;
  } | null;
}

function projectGenericStat(
  stat: StatKind,
  baseline: number,
  options: {
    usageBoost?: number; // points-equivalent boost from redistribution
    // Which channel produced the boost. "volume" = shots funneled
    // through an existing starter; "minutes" = backup stepping into
    // expanded role. Drives a different rationale copy.
    usageBoostChannel?: "volume" | "minutes";
    paceVsLeague?: number; // matchup pace minus league avg (positive = fast)
    bandHigh?: number; // for stars
    bandLow?: number; // for role players
    bandThreshold?: number; // baseline above which we use bandHigh
    // Per-stat last-N averages, used for the "Recent form" factor.
    recent?: { last10: number; last7: number; last5: number; last3: number };
    // Opponent advanced stats — drives rebounding-glass factor.
    opponentReb?: { orebPct: number; drebPct: number };
    // Opponent shot-defense aggregated by zone — drives 3PT defense factor.
    opponentDefenseByZone?: Record<string, { ePts: number; share: number }>;
    // Team's own assist rate (off-team astPct, league avg ~57). Drives the
    // "high-passing offense" factor for assist props.
    teamAstPct?: number;
    // Opponent's turnover rate (NBA-stats tovPct, 0-1 fraction; league
    // avg ~0.13). High values mean the opponent gives the ball away
    // often → more transition + steal-driven assist opportunities for
    // the playmaker. Drives the "Loose-handle opponent" / "Ball-secure
    // opponent" factor below for assist props specifically.
    opponentTovPct?: number;
    // Tier-1 (May 2026): opponent's eFG% / offensive efficiency. For
    // rebounds — bad-offense opponents miss more shots, so more boards
    // are available. Composes multiplicatively with opponentReb (which
    // measures THEIR rebounding %): missed shots they DON'T grab end
    // up on our glass.
    opponentEfgPct?: number;
    // Tier-2 (May 2026 audit): opposing team's primary rebounder
    // for tonight's matchup. Empirically the player's rebound output
    // drops -1 to -1.5 reb/36 in big-on-big matchups when the
    // opposing primary rebounder is on the floor (Wemby vs KAT,
    // Duren vs Mobley, etc.). Effect is position-gated — wings/
    // guards see only -0.18 reb (noise floor). Tested on 207 players
    // x 60 days, t=-3.27 for bigs subset, monotonic dose-response
    // by opp_rebounder.rpg. See `competing rebounder` factor logic
    // in projectGenericStat below.
    opponentPrimaryRebounder?: {
      name: string;
      rpg: number;
      isBig: boolean;
      expectedMinutes: number;
    };
    // Whether THIS player is positionally a big (C / PF / F-C / C-F).
    // Used to gate the competing-rebounder factor — empirical effect
    // is concentrated in big-on-big matchups.
    playerIsBig?: boolean;
    // Player's primary shot zone — used to scale the opponent-3PT factor for
    // a player whose shots aren't mostly from deep.
    threesShareOfDiet?: number; // 0..1 share of FGA that are 3PA
    // Tier-1 (May 2026): primary-zone label so the 3PT factor can pick
    // corner-only vs above-break-only opponent defense rather than the
    // pooled 3PT average. e.g., "Right Corner 3", "Center 3", etc.
    primaryZone?: string | null;
    // Opponent's per-game stat-allowed totals (sum of opposing team's
    // players over the last ~30 days), used for the "matchup is leaky / is
    // tough on this stat" factor.
    opponentAllowed?: { value: number; leagueAvg: number };
    // Player's typical share of his team's stat output, scaled to baseline.
    // Lets us translate "opponent allows X more total APG than league" into
    // an individual player's expected bump given their usage.
    playerShareOfTeamStat?: number; // 0..1
    // Game-context splits derived from this player's recent log. Each carries
    // its own per-stat means + sample size — we read whichever stat we're
    // currently projecting and compare to baseline. Heavily regressed when
    // the sample is small.
    splits?: TeamContext["topContributors"][number]["splits"];
    // (closeoutOpportunity / eliminationGame removed May 2026 — see
    // splitContext type comment in projectPlayerScoring above for the
    // empirical rationale.)
    // Where opponent ranks league-wide on allowing this stat — anchors the
    // "matchup is top-3 leaky on assists" type narrative without re-doing
    // the math. 1 = best defense (toughest), N = worst (most leaky).
    opponentStatRank?: { rank: number; of: number };
    // True when THIS player's team is at home tonight, used together with
    // splits.home / splits.away to apply the home-court factor.
    isHome?: boolean;
    // Rest context for the player's team — drives the back-to-back / well-
    // rested factor. Cappers cite back-to-backs as one of the most reliable
    // depressants on production, especially for older stars and big-minute
    // role players. Pulled from TeamContext.rest.
    rest?: { daysOfRest: number | null; isBackToBack: boolean; isWellRested: boolean };
    // Vegas implied total for this team tonight. When the implied total is
    // well above the team's recent average, expect more team possessions
    // and more individual stat opportunities. Drives the "high-total game"
    // factor. Pulled from projection.impliedTotal split between the two teams.
    impliedTeamTotal?: number;
    // Team's recent-game scoring average — used together with impliedTeamTotal
    // to flag deviations (high-total or low-total game scripts).
    teamRecentScoringAvg?: number;
    // Projected absolute margin in this game. Wide projected margins (15+)
    // mean blowout risk — stars sit the 4th and minutes get capped, which
    // depresses volume props.
    projectedAbsMargin?: number;
    // Tier-1 audit additions (May 2026): see projectPlayerScoring for
    // full rationale on signedMargin.
    projectedSignedMargin?: number;
    // Cold-start fallback signal — see projectPlayerScoring for full
    // rationale. When true AND `usageBoost` is set, emit the heuristic
    // factor at half-strength because the per-pair ridge layer has no
    // data for this player and would otherwise leave them with no
    // teammate-out signal at all.
    teammateOutColdStart?: boolean;
  },
): StatProjection {
  const factors: Array<{ label: string; delta: number; detail: string }> = [];

  // usageBoost emit — gated on cold-start. See projectPlayerScoring
  // for the rationale on why this only fires when the ridge layer has
  // no data for the player. Halved magnitude as a hedge against the
  // heuristic's lack of exposure-checking.
  if (
    options.teammateOutColdStart === true &&
    options.usageBoost &&
    options.usageBoost > 0.05
  ) {
    const halved = options.usageBoost * 0.5;
    factors.push({
      label:
        options.usageBoostChannel === "minutes"
          ? "Minutes lift (teammate out · cold-start)"
          : "Teammate out · cold-start",
      delta: halved,
      detail:
        options.usageBoostChannel === "minutes"
          ? `Backup minutes lift adds ~${halved.toFixed(2)} ${labelFor(stat)} at this player's per-minute rate (cold-start: half-strength fallback because no per-pair ridge data is available yet for this player).`
          : `Usage redistribution adds ~${halved.toFixed(2)} ${labelFor(stat)} (cold-start: half-strength fallback because no per-pair ridge data is available yet).`,
    });
  }

  // Last-3 acceleration vs last-7 baseline.
  // Overlap-aware (see points-version comment): last-3 is nested in
  // last-7, so the apparent accel double-counts the same hot/cold games
  // already pulling the baseline. Coefficient halved (0.3 → 0.15),
  // threshold raised (0.1 → 0.15), cap tightened (12% → 8%).
  if (options.recent && options.recent.last7 > 0 && options.recent.last3 > 0 && baseline > 0) {
    const accel = options.recent.last3 - options.recent.last7;
    const meaningful = Math.max(0.6, baseline * 0.15);
    if (Math.abs(accel) >= meaningful) {
      const adj = clamp(accel * 0.15, -baseline * 0.08, baseline * 0.08);
      factors.push({
        label: accel > 0 ? "Heating up" : "Cooling off",
        delta: adj,
        detail: `Last 3: ${options.recent.last3.toFixed(1)} ${labelFor(stat)} vs last 7 ${options.recent.last7.toFixed(1)} (${accel > 0 ? "+" : ""}${accel.toFixed(1)}, overlap-damped).`,
      });
    }
  }

  // Pace adjustment — for assists especially, a faster game = more
  // possessions = more assists. Rebounds scale modestly. Threes track
  // attempts which scale with pace. Points already absorb pace via the
  // matchup zones, so we leave them alone here.
  if (options.paceVsLeague != null && Math.abs(options.paceVsLeague) >= 1.5) {
    const paceFactor =
      stat === "assists"
        ? 0.018 // ~2% per pace point
        : stat === "rebounds"
        ? 0.012
        : stat === "threes"
        ? 0.015
        : 0;
    if (paceFactor > 0) {
      const delta = baseline * options.paceVsLeague * paceFactor;
      if (Math.abs(delta) >= 0.15) {
        factors.push({
          label: options.paceVsLeague > 0 ? "Fast-paced matchup" : "Slow-paced matchup",
          delta,
          detail: `Matchup pace ${options.paceVsLeague > 0 ? "+" : ""}${options.paceVsLeague.toFixed(1)} vs league. ${stat === "assists" ? "More possessions = more assist opportunities." : stat === "rebounds" ? "More misses = more rebounds available." : "More attempts at this rate."}`,
        });
      }
    }
  }

  // ---- Stat-specific opponent / team factors ----------------------------

  // Rebounds: opponent's offensive rebounding rate tells us how often they
  // crash the glass — when they're high (above league ~28%), our defensive
  // boards opportunities go down. Conversely, a strong opponent defensive
  // rebounding rate (above ~73%) limits the rebounds available off the
  // opponent's misses. NBA's leaguedashteamstats returns these rates as
  // 0–1 fractions, so the league constants live in that same scale.
  if (stat === "rebounds" && options.opponentReb && baseline > 0) {
    const LEAGUE_OREB = 0.28; // fraction
    const LEAGUE_DREB = 0.73;
    const orebDelta = options.opponentReb.orebPct - LEAGUE_OREB;
    const drebDelta = options.opponentReb.drebPct - LEAGUE_DREB;
    // Combine: opponent crashing the offensive glass + opponent dominating
    // their own defensive glass both shrink our rebounds. Coefficients are
    // scaled up since the inputs are now fractions (0.05 typical delta in
    // fraction-space ≈ 5 percentage-points of rebounding rate).
    const combined = -orebDelta * 4 - drebDelta * 6;
    const adj = clamp(combined, -baseline * 0.15, baseline * 0.15);
    if (Math.abs(adj) >= 0.25) {
      const oppDescriptor =
        orebDelta > 0.015
          ? "crashes the offensive glass hard"
          : drebDelta > 0.015
          ? "locks down the defensive glass"
          : orebDelta < -0.015
          ? "soft on the offensive glass"
          : drebDelta < -0.015
          ? "leaks defensive boards"
          : "average on the glass";
      factors.push({
        label: adj > 0 ? "Opponent leaks boards" : "Opponent owns the glass",
        delta: adj,
        detail: `Opponent ${oppDescriptor} (OREB% ${(options.opponentReb.orebPct * 100).toFixed(0)}, DREB% ${(options.opponentReb.drebPct * 100).toFixed(0)}; league ${(LEAGUE_OREB * 100).toFixed(0)}/${(LEAGUE_DREB * 100).toFixed(0)}).`,
      });
    }
  }

  // Competing rebounder factor (May 2026 audit, big-on-big only).
  //
  // Empirical investigation: when the opposing team's primary rebounder
  // is on the floor, this player's rebound output drops in big-on-big
  // matchups. Sample: 207 players × 60 days, t=-3.27, monotonic dose-
  // response by opp_rebounder.rpg. Effect is concentrated in PF/C
  // matchups (Δ=-1.245 reb) and disappears for wings/guards
  // (Δ=-0.18 reb, noise). Position-gated to avoid over-firing.
  //
  // Coefficient: -0.10 reb per RPG above 8 (the league-average bench
  // big), capped at -1.5 reb (the empirical max gap). Gated on
  // `expectedMinutes >= 15` because the dose-response shows ≤5 min
  // is effectively "out".
  if (
    stat === "rebounds" &&
    options.opponentPrimaryRebounder &&
    options.playerIsBig &&
    options.opponentPrimaryRebounder.isBig &&
    options.opponentPrimaryRebounder.expectedMinutes >= 15 &&
    options.opponentPrimaryRebounder.rpg > 8
  ) {
    const opp = options.opponentPrimaryRebounder;
    const rawDelta = -0.10 * (opp.rpg - 8);
    const adj = Math.max(-1.5, rawDelta);
    if (adj <= -0.25) {
      factors.push({
        label: "Competing rebounder",
        delta: adj,
        detail: `${opp.name} (${opp.rpg.toFixed(1)} RPG, projected ${opp.expectedMinutes.toFixed(0)} min) competes for the same boards. Big-on-big matchups empirically lose ~0.1 reb per RPG above 8 (capped at -1.5).`,
      });
    }
  }

  // Tier-1 (May 2026): opponent missed-shot rate → rebounds.
  // A team shooting badly creates more rebound opportunities. League
  // eFG% ~0.54; ±3 pts of eFG% (e.g., 0.51 vs 0.57) yields meaningfully
  // different miss volume. Composes with the OREB%/DREB% factor above:
  // OREB%/DREB% measures rebounding tendency; eFG% measures shot
  // outcomes. Both together capture the rebounding environment more
  // honestly than either alone.
  if (stat === "rebounds" && options.opponentEfgPct != null && baseline > 0) {
    const LEAGUE_EFG = 0.54;
    const efgDelta = options.opponentEfgPct - LEAGUE_EFG;
    // Worse-shooting opponent (negative delta) → more misses → more
    // rebounds available → positive baseline lift. Coefficient set
    // conservatively (×3 on the fraction delta) given this composes
    // with opponentReb.
    const adj = clamp(-efgDelta * baseline * 3, -baseline * 0.10, baseline * 0.10);
    if (Math.abs(adj) >= 0.2) {
      factors.push({
        label: adj > 0 ? "Opp shoots cold (more boards)" : "Opp shoots hot (fewer boards)",
        delta: adj,
        detail: `Opponent eFG% ${(options.opponentEfgPct * 100).toFixed(1)}% vs league ${(LEAGUE_EFG * 100).toFixed(1)}% — ${adj > 0 ? "more misses, more rebounds available" : "fewer misses, tighter rebound supply"}.`,
      });
    }
  }

  // Threes: lean on opponent perimeter defense via the zone-based ePts
  // allowed at 3PT areas. League-average ePts on a 3PA is ~1.05; "leaky"
  // means above 1.10, "stingy" below 1.00.
  // Tier-1 (May 2026): split corner-3 vs above-break-3 zones. Data
  // already in opponentDefenseByZone; previously collapsed into one
  // weighted average. Curry vs corner-specialist face very different
  // defenses (e.g., DET allows 1.18 ePts on corners, 1.02 on above-
  // break). When player's primaryZone identifies them as a corner or
  // above-break shooter, we weight ONLY that zone's defense.
  if (stat === "threes" && options.opponentDefenseByZone && baseline > 0) {
    const isCornerZone = (zone: string) => /corner/i.test(zone);
    const isAboveBreakZone = (zone: string) =>
      /above.break|wing 3|center 3/i.test(zone);
    const isAnyThreeZone = (zone: string) =>
      isCornerZone(zone) || isAboveBreakZone(zone) || /^3pt$|three/i.test(zone);

    // Detect player's primary 3PT region from primaryZone field.
    const primary = options.primaryZone ?? "";
    const playerIsCorner = isCornerZone(primary);
    const playerIsAboveBreak = isAboveBreakZone(primary);

    let weightedEpts = 0;
    let totalShare = 0;
    let zoneTag: "corner" | "above-break" | "all-3pt" = "all-3pt";
    for (const [zone, agg] of Object.entries(options.opponentDefenseByZone)) {
      let qualifies: boolean;
      if (playerIsCorner) {
        qualifies = isCornerZone(zone);
        zoneTag = "corner";
      } else if (playerIsAboveBreak) {
        qualifies = isAboveBreakZone(zone);
        zoneTag = "above-break";
      } else {
        qualifies = isAnyThreeZone(zone);
        zoneTag = "all-3pt";
      }
      if (qualifies && agg.share > 0) {
        weightedEpts += agg.ePts * agg.share;
        totalShare += agg.share;
      }
    }
    // If player's specific zone has too-thin opponent sample, fall
    // back to combined 3PT zones (avoids losing the factor entirely
    // for niche-zone shooters facing teams with shot-distribution gaps).
    if (totalShare < 0.04 && (playerIsCorner || playerIsAboveBreak)) {
      weightedEpts = 0;
      totalShare = 0;
      zoneTag = "all-3pt";
      for (const [zone, agg] of Object.entries(options.opponentDefenseByZone)) {
        if (isAnyThreeZone(zone) && agg.share > 0) {
          weightedEpts += agg.ePts * agg.share;
          totalShare += agg.share;
        }
      }
    }
    if (totalShare > 0.05) {
      const oppThreeEpts = weightedEpts / totalShare;
      const LEAGUE_3PT_EPTS = 1.05;
      const eptsDelta = oppThreeEpts - LEAGUE_3PT_EPTS;
      const dietWeight = options.threesShareOfDiet ?? 0.5;
      const adj = clamp(baseline * eptsDelta * 0.6 * dietWeight, -baseline * 0.18, baseline * 0.18);
      if (Math.abs(adj) >= 0.1) {
        const zoneDesc =
          zoneTag === "corner"
            ? "corner 3PA (player's primary spot)"
            : zoneTag === "above-break"
              ? "above-break 3PA (player's primary spot)"
              : "3PA";
        factors.push({
          label: adj > 0 ? "Leaky 3PT defense" : "Tough 3PT defense",
          delta: adj,
          detail: `Opponent allows ${oppThreeEpts.toFixed(2)} ePts on ${zoneDesc} (league ~${LEAGUE_3PT_EPTS}). ${dietWeight > 0.4 ? "Player's diet is heavily perimeter." : "Modest 3PT volume tempers the impact."}`,
        });
      }
    }
  }

  // Assists: a team that runs a high-assist offense funnels more dimes to
  // its primary playmakers. NBA returns astPct as a 0–1 fraction; league
  // average is ~0.57. Teams above ~0.62 are noticeably ball-movement heavy.
  if (stat === "assists" && options.teamAstPct != null && baseline > 0) {
    const LEAGUE_AST_PCT = 0.57; // fraction
    const astDelta = options.teamAstPct - LEAGUE_AST_PCT;
    const adj = clamp(baseline * astDelta * 0.4, -baseline * 0.12, baseline * 0.12);
    if (Math.abs(adj) >= 0.2) {
      factors.push({
        label: adj > 0 ? "High-passing offense" : "Iso-heavy offense",
        delta: adj,
        detail: `Team astPct ${(options.teamAstPct * 100).toFixed(0)}% vs league ~${(LEAGUE_AST_PCT * 100).toFixed(0)}%. ${adj > 0 ? "More buckets get assisted, lifting playmaker totals." : "Fewer buckets get assisted, dragging dime counts down."}`,
      });
    }
  }

  // Assists: opponent ball security. A loose-handle opponent (high
  // tovPct) gives the playmaker more transition + steal-and-go assist
  // opportunities; a ball-secure opponent compresses half-court assist
  // volume. League average is ~0.13 (13% of opp possessions end in a
  // turnover). Effect size is moderate — capped at ±10% of baseline so
  // it complements rather than dominates the existing matchup factors.
  // Only fires for primary playmakers (baseline >= 3 APG) where the
  // signal is reliable; bench role players have noisy assist baselines
  // that swamp this effect. Direct hit on the user's "team with a ton
  // of assist opportunity" question (May 2026 audit Agent 2 finding
  // — data was already in TeamAdvancedStats.tovPct but never read).
  if (
    stat === "assists" &&
    options.opponentTovPct != null &&
    baseline >= 3
  ) {
    const LEAGUE_TOV_PCT = 0.13;
    const tovDelta = options.opponentTovPct - LEAGUE_TOV_PCT;
    // Coefficient 5.0 maps a 1pp tovPct gap (0.01) to a ~5% baseline
    // shift. 2pp gap (typical extreme team — top vs bottom) → ~10%.
    // Clamp protects against runaway samples or misingested values.
    const adj = clamp(baseline * tovDelta * 5.0, -baseline * 0.1, baseline * 0.1);
    if (Math.abs(adj) >= 0.2) {
      factors.push({
        label: adj > 0 ? "Loose-handle opponent" : "Ball-secure opponent",
        delta: adj,
        detail: `Opp turnover rate ${(options.opponentTovPct * 100).toFixed(1)}% vs league ~${(LEAGUE_TOV_PCT * 100).toFixed(1)}%. ${adj > 0 ? "More transition / steal-and-go opportunities lift the playmaker's assist count." : "Tighter ball security compresses transition assists."}`,
      });
    }
  }

  // Opponent-allowed factor — the most direct "this matchup is generous"
  // signal. We sum what opposing TEAMS are typically scoring/assisting/
  // rebounding against this opponent, compare to league average for that
  // stat, then scale by the player's share of his own team's stat output.
  // A team that allows 30 APG vs league 25, against a player who normally
  // gets 20% of his team's assists, expects ~+1.0 APG bump.
  if (
    options.opponentAllowed &&
    options.opponentAllowed.value > 0 &&
    options.opponentAllowed.leagueAvg > 0 &&
    baseline > 0
  ) {
    const ratio = options.opponentAllowed.value / options.opponentAllowed.leagueAvg;
    const share =
      options.playerShareOfTeamStat != null
        ? Math.max(0.05, Math.min(0.5, options.playerShareOfTeamStat))
        : 0.2; // sensible default if share is unknown
    // Stat-specific dampening so this factor doesn't dominate.
    const weights: Record<string, number> = {
      points: 0.25,
      rebounds: 0.3,
      assists: 0.35,
      threes: 0.3,
      pra: 0.25,
    };
    const w = weights[stat] ?? 0.25;
    // Scale by player's share of their team's stat output, normalized
    // to typical share (0.2). The audit found this multiplier was
    // declared but never applied — a primary playmaker (35% of team
    // assists) and a deep-bench role player (10%) were treated the
    // same when the opponent was leaking assists. Now the primary
    // playmaker sees ~1.75× the bump and the role player sees ~0.5×.
    // Empirically: when an opponent allows +5 APG above league avg,
    // primary playmakers eat a disproportionate share of that — they
    // run more pick-and-roll vs softer help defenses; bench guards
    // don't benefit as much.
    const TYPICAL_SHARE = 0.2;
    const shareScale = share / TYPICAL_SHARE;
    // Cap shareScale at 2.0 so a 40%-of-team-stat player (rare;
    // peak Trae Young / Doncic territory) doesn't blow up the factor.
    const cappedShareScale = Math.min(2.0, shareScale);
    const adj = clamp(
      baseline * (ratio - 1) * w * cappedShareScale,
      -baseline * 0.25,
      baseline * 0.25,
    );
    if (Math.abs(adj) >= Math.max(0.15, baseline * 0.025)) {
      const pct = Math.round((ratio - 1) * 100);
      const direction = ratio > 1 ? "above" : "below";
      factors.push({
        label: ratio > 1 ? "Opponent leaks this stat" : "Opponent stingy on this stat",
        delta: adj,
        detail: `Opponent allows ${options.opponentAllowed.value.toFixed(1)} ${labelFor(stat)} per game (${Math.abs(pct)}% ${direction} league avg ~${options.opponentAllowed.leagueAvg.toFixed(1)}).`,
      });
    }
  }

  // ---- Game-context splits (vs-opponent / home-away / minutes) -----------
  //
  // These match the patterns expert handicappers actually price: how this
  // player has done in this exact matchup, on the road vs at home, and on
  // heavy-minute nights vs limited-minute nights. Each factor is regressed
  // hard against sample size — 3 games is suggestive, 6+ is real signal.
  if (options.splits && baseline > 0) {
    const statKey: keyof PerStatSplit =
      stat === "points"
        ? "points"
        : stat === "rebounds"
        ? "rebounds"
        : stat === "assists"
        ? "assists"
        : stat === "threes"
        ? "threes"
        : "points"; // PRA goes through component projections, never lands here

    // vs THIS opponent — the most powerful split when sample is meaningful.
    // Threshold raised to 3 games (was 2) since 2-game streaks introduced
    // too much noise. Sample regression w = n/(n+4) still fades the signal
    // smoothly: 3 games → 0.43, 6 games → 0.60, 10 games → 0.71.
    const vs = options.splits.vsOpponent;
    if (vs && vs.sample >= 3) {
      const vsValue = vs[statKey] as number;
      const vsDelta = vsValue - baseline;
      const w = vs.sample / (vs.sample + 4);
      const meaningful = Math.max(0.6, baseline * 0.1);
      if (Math.abs(vsDelta) >= meaningful) {
        const adj = clamp(vsDelta * 0.4 * w, -baseline * 0.2, baseline * 0.2);
        if (Math.abs(adj) >= 0.2) {
          factors.push({
            label: vsDelta > 0 ? "Owns this matchup" : "Struggles vs this opponent",
            delta: adj,
            detail: `Vs this opponent: ${vsValue.toFixed(1)} ${labelFor(stat)} over ${vs.sample} games (season ${baseline.toFixed(1)}, ${vsDelta > 0 ? "+" : ""}${vsDelta.toFixed(1)}).`,
          });
        }
      }
    }

    // UNIVERSAL home/road advantage (re-introduced May 2026 after the
    // V4 audit retired the per-player Bayesian-blended version — see
    // detailed rationale on the projectPlayerScoring twin emit site).
    // For non-points stats the magnitude is smaller because the "home
    // advantage" mechanism (referee-call leniency, crowd, no travel
    // fatigue) primarily lifts SHOOTING and FT% — which only flow
    // through to points and threes. Rebounds and assists see ~30-40%
    // as much. Per-stat universal bumps:
    //   points:   0.25 PPG  (handled in projectPlayerScoring above)
    //   threes:   0.07 makes per game  (~0.25 / 3.5 typical baseline)
    //   rebounds: 0.10 per game  (small — boards barely move with venue)
    //   assists:  0.10 per game  (small — passing essentially venue-neutral)
    // Calibration loop will scale empirically.
    if (options.isHome != null) {
      const homeSample = options.splits.home?.sample ?? 0;
      const awaySample = options.splits.away?.sample ?? 0;
      const totalSample = homeSample + awaySample;
      if (totalSample >= 4) {
        const homeShare = homeSample / totalSample;
        const HOME_BUMP_BY_STAT: Record<string, number> = {
          rebounds: 0.10,
          assists: 0.10,
          threes: 0.07,
        };
        const bump = HOME_BUMP_BY_STAT[stat] ?? 0;
        if (bump > 0) {
          const exposureResidual = options.isHome ? 1 - homeShare : -homeShare;
          const adj = bump * exposureResidual;
          if (Math.abs(adj) >= 0.05) {
            factors.push({
              label: options.isHome ? "Home court (residual)" : "Road dampen (residual)",
              delta: adj,
              detail:
                `Universal home-court +${bump.toFixed(2)} ${labelFor(stat)}; baseline mix ${homeSample}H/${awaySample}A so only ` +
                `${(Math.abs(exposureResidual) * 100).toFixed(0)}% of bump applies.`,
            });
          }
        }
      }
    }

    // Minutes-conditional factor REMOVED (May 2026) — see twin
    // removal in projectPlayerScoring above. V2 audit showed this
    // signal predicts wrong direction across all four stats AND
    // their PRA composites with high consistency. The intuition
    // ("more minutes → more stats") doesn't hold empirically; heavy-
    // minute games often correspond to close defensive games where
    // per-minute production drops. Calibration was already shrinking
    // this to 0; removing it eliminates UI noise.
  }

  // Closeout / elimination factor REMOVED — V3 audit showed both
  // sides INVERTED (rawScale -3 to -6) over 60-75 fires each.
  // See points-version above for full reasoning.

  // Rest / back-to-back. The B2B penalty is well-supported (4-6% drop
  // for older stars and high-minute role players); the Well-rested
  // bonus arm was removed because 2-3 days off is the NBA schedule's
  // mode and was inflating most projections without a real signal.
  // Penalty stays asymmetric.
  // Fix 2.6 (May 2026 audit): home/away split — see point-version
  // emit site for rationale. 3.0% home, 5.5% away.
  if (options.rest && baseline > 0 && options.rest.isBackToBack) {
    const isAway = options.isHome === false;
    const pct = isAway ? 0.055 : 0.030;
    const adj = -baseline * pct;
    factors.push({
      label: "Back-to-back",
      delta: adj,
      detail: `Team played yesterday — ${isAway ? "away" : "home"} B2Bs depress production ~${(pct * 100).toFixed(1)}% (literature split: 5-7% away vs 2-3% home).`,
    });
  }

  // High implied team total → more possessions to distribute, lifting
  // volume props. We only emit when the Vegas implied total deviates
  // meaningfully from the team's recent scoring environment.
  if (
    options.impliedTeamTotal != null &&
    options.teamRecentScoringAvg != null &&
    options.teamRecentScoringAvg > 0 &&
    baseline > 0
  ) {
    const totalDelta = options.impliedTeamTotal - options.teamRecentScoringAvg;
    // Threshold bumped 4 → 6 to match the points-version. The
    // teamRecentScoringAvg upstream is now last-10 (was 200-day season
    // average — see comment on `recentPointsForAvg` for the bug story).
    if (Math.abs(totalDelta) >= 6) {
      // Each point of implied-total gain → ~0.4% bump on volume stats.
      // A team projected for 122 vs their 113 average is +9 pts → +3.6%.
      // Threes scale slightly more (more attempts at the rim or open looks
      // come with higher-tempo games).
      const scale = stat === "threes" ? 0.005 : stat === "assists" ? 0.0045 : 0.004;
      const adj = clamp(baseline * totalDelta * scale, -baseline * 0.12, baseline * 0.12);
      if (Math.abs(adj) >= 0.15) {
        factors.push({
          label: totalDelta > 0 ? "High-total game" : "Low-total game",
          delta: adj,
          detail: `Vegas implies ${options.impliedTeamTotal.toFixed(0)} for the team tonight (last-10 avg ${options.teamRecentScoringAvg.toFixed(0)}, ${totalDelta > 0 ? "+" : ""}${totalDelta.toFixed(0)}).`,
        });
      }
    }
  }

  // Game-script / blowout risk — ASYMMETRIC (Tier-1 audit, May 2026).
  // Same correction as the points version: favorite stars lose minutes
  // (−), underdog stars chuck heat-checks (small +). For non-points:
  // ASSISTS drop hardest in late blowouts (no plays needed), THREES
  // moderate, REBOUNDS bounce around regardless. Per-stat coefficients
  // calibrated to CTG garbage-time vs non-garbage-time decay rates.
  if (options.projectedAbsMargin != null && options.projectedAbsMargin >= 15 && baseline > 0) {
    const overage = options.projectedAbsMargin - 15;
    const isFavored = (options.projectedSignedMargin ?? 0) > 0;
    // Fix A4 (May 2026): starter-class gate per stat. Bench guys
    // (low baseline) often gain minutes in blowouts; suppressing
    // is correct for them. Per-stat thresholds calibrated to
    // "in the rotation enough to lose 4Q minutes" levels:
    //   rebounds >= 4 (rotation big or wing crashing the glass)
    //   assists >= 2.5 (rotation guard or playmaking forward)
    //   threes >= 1.0 (rotation 3PT shooter)
    const starterClassThreshold =
      stat === "rebounds" ? 4 : stat === "assists" ? 2.5 : stat === "threes" ? 1.0 : 0;
    const isStarterClass = baseline >= starterClassThreshold;
    if (isFavored && isStarterClass) {
      // Favorite: rotation pulls. Stat-asymmetric scale.
      const scale = stat === "rebounds" ? 0.003 : stat === "assists" ? 0.007 : 0.005;
      const adj = -baseline * Math.min(0.10, overage * scale);
      if (Math.abs(adj) >= 0.2) {
        factors.push({
          label: "Blowout risk (favored)",
          delta: adj,
          detail: `Projected margin ${options.projectedAbsMargin.toFixed(0)} (favored) — ${stat} ${stat === "assists" ? "drop hardest in 4Q (no plays needed)" : stat === "rebounds" ? "barely affected by garbage time" : "moderate decay from rotation pulls"}.`,
        });
      }
    } else if (!isFavored && options.projectedSignedMargin != null) {
      // Underdog: only meaningful upward signal is on threes (heat-check
      // volume) and points; assists/rebounds stay neutral or slightly
      // down (no plays, no boards by stars who get pulled).
      // Fix (May 2026 review): same direction-inversion as the points
      // block — gate on `!isFavored` so favored bench shooters don't
      // accidentally receive the underdog threes bump.
      if (stat === "threes") {
        const adj = baseline * Math.min(0.04, overage * 0.0025);
        if (Math.abs(adj) >= 0.15) {
          factors.push({
            label: "Underdog garbage-time bump",
            delta: adj,
            detail: `Projected margin ${options.projectedAbsMargin.toFixed(0)} (trailing) — losing-team primaries chuck threes; modest +volume.`,
          });
        }
      }
      // assists/rebounds for underdog: no clean signal — skip emit.
    }
  }

  // Monte Carlo simulation — 2000 draws where each factor's delta is
  // perturbed by Gaussian noise scaled to its magnitude, plus a baseline
  // variance term that captures inherent game-to-game volatility for that
  // stat. Outputs are the empirical mean (mid) and 15th/85th percentiles
  // (low/high). This replaces the prior deterministic clamp + linear
  // variance band — under the same factor inputs the new mid is within
  // ~0.1 of the old, but the range is now a real probabilistic interval
  // and adapts to how noisy the factors themselves are.
  //
  // Baseline sigma: Poisson-ish stats with smaller means are noisier in
  // % terms. These were calibrated against historical NBA per-game
  // standard deviations: points ~25%, rebounds ~30%, assists ~38%,
  // threes ~80% (sigma / mean for typical regulars).
  //
  // Threes was 0.55 prior to a May 2026 audit. Empirical sd / mid
  // ratio over n=147 reconciled threes-prop predictions came out at
  // ~0.84 — the model band was 33-50% too narrow, and the lean-
  // detector was committing on only 6% of three-prop projections.
  // Bumped to 0.80 (slightly under the empirical 0.84 to leave a
  // small conservatism buffer). Other stats keep their prior values
  // pending an analogous audit when more reconciled data is in.
  const baselineSigmaShare =
    stat === "rebounds" ? 0.3 :
    stat === "assists" ? 0.38 :
    stat === "threes" ? 0.8 :
    stat === "points" ? 0.25 : 0.3;
  const baselineSigma = Math.max(0.5, baseline * baselineSigmaShare);
  const totalDelta = factors.reduce((s, f) => s + f.delta, 0);
  const mc = monteCarloRange({
    baseline,
    factorDeltas: factors.map((f) => f.delta),
    baselineSigma,
  });
  const mid = mc.mid;
  const low = mc.low;
  const high = mc.high;

  // Stat-aware leaning threshold. The previous flat `max(0.5, 5%)` was
  // too coarse for low-baseline stats: McDaniels at line 1.5 with model
  // 1.1 (a clear 0.4-three edge based on going under in 10/12 recent
  // games) was bucketed as "neutral" because 0.4 < 0.5. For threes,
  // where book lines step in 0.5 increments and a 0.3-three diff is a
  // real statistical edge, the absolute threshold needs to be ~0.25.
  // For points/rebs/asts/PRA, keep the original 0.5 floor — those have
  // larger natural variance and 0.5 absolute is appropriate.
  const leanFloor = stat === "threes" ? 0.25 : 0.5;
  const leanPct = stat === "threes" ? 0.10 : 0.05;
  const leanThreshold = Math.max(leanFloor, baseline * leanPct);
  const leaning =
    totalDelta > leanThreshold
      ? "over"
      : totalDelta < -leanThreshold
      ? "under"
      : "neutral";
  return {
    stat,
    baseline: round(baseline, 1),
    low: round(low, 1),
    mid: round(mid, 1),
    high: round(high, 1),
    leaning,
    factors,
    last10: options.recent ? round(options.recent.last10, 1) : undefined,
    last7: options.recent ? round(options.recent.last7, 1) : undefined,
    last5: options.recent ? round(options.recent.last5, 1) : undefined,
    last3: options.recent ? round(options.recent.last3, 1) : undefined,
  };
}

function labelFor(stat: StatKind): string {
  return stat === "points"
    ? "PPG"
    : stat === "rebounds"
    ? "RPG"
    : stat === "assists"
    ? "APG"
    : stat === "threes"
    ? "3PM"
    : "PRA";
}

// Post-process a StatProjection by applying per-factor corrections
// learned from past reconciled picks. Each factor's delta gets
// multiplied by its empirical scale ("Heating up" overshoots →
// scale 0.4; "Minutes lift" delivers → scale 1.0; "Tough matchup"
// is wrong-signed → scale ≈ 0). The Monte Carlo range is rerun
// with the corrected deltas so low/mid/high reflect the same
// distribution the corrections imply.
//
// The factor's `detail` string is also updated so the rationale
// row tells the reader the correction was applied:
//   "Heating up · ×0.42 from 47 reconciled picks"
//
// Returns the projection with corrected fields. Pure — does not
// mutate the input.
function applyFactorCorrectionsToProjection(
  sp: StatProjection,
  corrections: FactorCorrections | null | undefined,
  // Optional player + archetype context — when provided, the calibration
  // resolver can pick the most-specific (player) tier with enough fires
  // before falling back to archetype/global. When omitted, behavior
  // matches the legacy stat-aware-only resolution.
  playerId?: string | null,
  archetype?: string | null,
): StatProjection {
  if (!corrections || sp.factors.length === 0) return sp;
  const baseline = sp.baseline;
  // Walk the factors. Strip any "· ×X.XX from N picks" suffix off the
  // existing detail before appending the new one so re-applying
  // corrections is idempotent. Resolution is now hierarchical:
  // (player, stat, label) → (archetype, stat, label) → (stat, label)
  // → (label). The most-specific tier with ≥ MIN_FIRES wins.
  const SUFFIX_RE = /\s·\s×[0-9.]+\sfrom\s\d+\spicks?(?:\s\([^)]+\))?$/;
  const correctedFactors = sp.factors.map((f) => {
    const c = resolveCorrection(sp.stat, f.label, corrections, playerId, archetype);
    if (!c || (c.scale === 1 && c.samples === 0)) return f;
    const cleanDetail = (f.detail ?? "").replace(SUFFIX_RE, "");
    const newDelta = f.delta * c.scale;
    const note =
      c.scale === 1
        ? ""
        : ` · ×${c.scale.toFixed(2)} from ${c.samples} pick${c.samples === 1 ? "" : "s"}`;
    return {
      ...f,
      delta: newDelta,
      detail: note ? cleanDetail + note : cleanDetail,
    };
  });
  // Determine baseline sigma the same way projectGenericStat does
  // — we don't have access to the original `baselineSigma` value
  // directly so we recompute it from the stat kind. The numbers
  // match the projectGenericStat block above.
  const baselineSigmaShare =
    sp.stat === "rebounds"
      ? 0.3
      : sp.stat === "assists"
        ? 0.38
        : sp.stat === "threes"
          ? 0.55
          : sp.stat === "points"
            ? 0.25
            : 0.3;
  const baselineSigma = Math.max(0.5, baseline * baselineSigmaShare);
  const mc = monteCarloRange({
    baseline,
    factorDeltas: correctedFactors.map((f) => f.delta),
    baselineSigma,
  });
  const totalDelta = correctedFactors.reduce((s, f) => s + f.delta, 0);
  // Same stat-aware threshold as the projectGenericStat block above —
  // threes get a lower absolute floor (0.25 vs 0.5) because book lines
  // step in 0.5 increments and a 0.3-three edge is a real signal.
  const leanFloor2 = sp.stat === "threes" ? 0.25 : 0.5;
  const leanPct2 = sp.stat === "threes" ? 0.10 : 0.05;
  const leanThreshold2 = Math.max(leanFloor2, baseline * leanPct2);
  const leaning: StatProjection["leaning"] =
    totalDelta > leanThreshold2
      ? "over"
      : totalDelta < -leanThreshold2
        ? "under"
        : "neutral";
  return {
    ...sp,
    factors: correctedFactors,
    low: round(mc.low, 1),
    mid: round(mc.mid, 1),
    high: round(mc.high, 1),
    leaning,
  };
}

// Position helpers for the competing-rebounder factor (May 2026 audit).
// NBA Stats position strings are hyphenated combos: "C", "F-C", "C-F",
// "F", "G-F", "G", etc. We want to identify "bigs" (centers + center-
// adjacent forwards) where the empirical big-on-big rebound-suppression
// effect concentrates. Plain "F" is excluded — too ambiguous (could
// be SF stretching the floor or a stretch-4 boxing out). Anything
// containing "C" qualifies as a big.
function positionIsBig(pos: string | null | undefined): boolean {
  if (!pos) return false;
  return pos.toUpperCase().includes("C");
}

// Pick the opposing team's primary rebounder for tonight: the BIG
// with highest RPG who's projected to play ≥15 min and isn't on the
// out-list. Returns null when no qualifying candidate exists (small
// team, all bigs out, etc.). Drives the "Competing rebounder" factor
// in projectGenericStat above.
function pickPrimaryRebounder(
  oppTopContributors: TeamContext["topContributors"],
  outOpponentIds: Set<string>,
): { name: string; rpg: number; isBig: boolean; expectedMinutes: number } | null {
  const candidates = oppTopContributors.filter(
    (c) =>
      !outOpponentIds.has(c.playerId) &&
      positionIsBig(c.position) &&
      c.minutesPerGame >= 15 &&
      c.reboundsPerGame > 0,
  );
  if (candidates.length === 0) return null;
  // Sort by RPG descending; pick the top.
  candidates.sort((a, b) => b.reboundsPerGame - a.reboundsPerGame);
  const top = candidates[0];
  return {
    name: top.name,
    rpg: top.reboundsPerGame,
    isBig: true,
    expectedMinutes: top.minutesPerGame,
  };
}

// Project all five stats for a single player. Reuses projectPlayerScoring
// for points (which has full matchup-zone logic) and projectGenericStat
// for the simpler stats. The `selfTeamAdvanced` and `opponentAdvanced`
// snapshots feed stat-specific factors (team passing volume → assists,
// opponent rebounding → rebounds, opponent perimeter defense → threes).
export function projectAllStats(
  contributor: TeamContext["topContributors"][number],
  opponentDefenseByZone: Record<string, { ePts: number; share: number }>,
  usageBoost: UsageBoost | undefined,
  matchupPaceVsLeague: number | null,
  ctx?: {
    selfAdvanced?: { astPct?: number | null };
    opponentAdvanced?: {
      orebPct?: number | null;
      drebPct?: number | null;
      // Tier-1 (May 2026): opponent eFG% drives the "missed-shot rate"
      // factor on rebounds. Composes multiplicatively with orebPct/drebPct.
      efgPct?: number | null;
      // Tier-2 (May 2026): opponent tovPct drives the "loose-handle /
      // ball-secure opponent" factor on assists. League avg ~0.13.
      tovPct?: number | null;
    };
    // Tier-2 (May 2026 audit): opposing team's primary rebounder for
    // tonight. Drives the big-on-big "Competing rebounder" factor.
    // Computed via pickPrimaryRebounder() at the call site from the
    // opposing team's topContributors.
    opponentPrimaryRebounder?: {
      name: string;
      rpg: number;
      isBig: boolean;
      expectedMinutes: number;
    };
    // Per-game stats this opponent typically allows (anchors the
    // "matchup is leaky / stingy on this stat" factor in projectGenericStat).
    opponentAllowed?: {
      points: number;
      rebounds: number;
      assists: number;
      threes: number;
      sample: number;
    };
    // Tonight's home/away from THIS player's team perspective. Used together
    // with contributor.splits.home / .away to add the home-court factor.
    isHome?: boolean;
    // (closeoutOpportunity / eliminationGame removed May 2026 — see
    // projectPlayerScoring's splitContext type for rationale.)
    // Rest context for THIS player's team. Drives the back-to-back / well-
    // rested factor on every stat.
    rest?: { daysOfRest: number | null; isBackToBack: boolean; isWellRested: boolean };
    // Vegas implied team total + the team's recent scoring average → drives
    // the high-total / low-total factor (more or fewer possessions tonight).
    impliedTeamTotal?: number;
    teamRecentScoringAvg?: number;
    // Projected absolute margin in this game → drives the blowout-risk
    // factor (wide gaps mean stars sit the 4th).
    projectedAbsMargin?: number;
    // Tier-1 audit (May 2026): signed margin from THIS team's
    // perspective. Positive when this team is favored. Drives the
    // ASYMMETRIC blowout factor — favorites lose 4Q minutes, but
    // underdogs see star usage spike in 12+ deficits (heat-check
    // scoring). Old symmetric blowout penalized both sides equally;
    // CTG data shows underdog stars actually +1-2 PPG in blowouts.
    projectedSignedMargin?: number;
    // Per-factor calibration learned from reconciled past picks. When
    // present, each emitted factor's delta is scaled by the
    // corresponding empirical correction so factors that historically
    // overshoot get shrunk and factors that consistently undershoot
    // get amplified. Null/undefined for cold-start cases — projections
    // run with raw factor weights, no calibration applied.
    factorCorrections?: FactorCorrections | null;
    // Player archetype tag for tier-2 calibration lookup. Computed
    // upstream by classifyArchetype() so we don't recompute per-stat.
    archetype?: string | null;
    // Cold-start signal: caller (analyzeMatchup) checked if this
    // player has ANY rows in TeammateOutEffect for the current
    // out-set. When false, the per-pair ridge layer will fire
    // nothing for teammate-out and we want the heuristic usageBoost
    // to emit at half-strength as a directional fallback.
    teammateOutColdStart?: boolean;
  },
): StatProjection[] {
  const selfAstPct = ctx?.selfAdvanced?.astPct ?? undefined;
  const oppOrebPct = ctx?.opponentAdvanced?.orebPct ?? undefined;
  const oppDrebPct = ctx?.opponentAdvanced?.drebPct ?? undefined;
  const oppEfgPct = ctx?.opponentAdvanced?.efgPct ?? undefined;
  // Opponent turnover rate. NBA-stats `tovPct` is a 0-1 fraction; league
  // average is ~0.13 (13% of possessions end in TO). High-tovPct teams
  // give the playmaker more transition + steal-driven assist
  // opportunities; low-tovPct teams compress half-court assist volume.
  // Direct hit on the user's "playing against a team with a ton of
  // assist opportunity" question — data was already ingested but the
  // factor was never emitted (May 2026 audit Agent 2 finding).
  const oppTovPct = ctx?.opponentAdvanced?.tovPct ?? undefined;
  // League-average per-game team totals — anchors for the opponent-allowed
  // factor. Recalibrate every season but the values are very stable.
  const LEAGUE_AVG_TEAM = {
    points: 114, // PPG league avg
    rebounds: 44,
    assists: 25,
    threes: 13,
  };
  // Only enable opponent-allowed factors when we actually have a sample to
  // average over; rookie teams or fresh seasons can come back with 0 games.
  const oppAllowedFor = (
    statKey: "points" | "rebounds" | "assists" | "threes",
  ): { value: number; leagueAvg: number } | undefined => {
    if (!ctx?.opponentAllowed || ctx.opponentAllowed.sample < 5) return undefined;
    const value = ctx.opponentAllowed[statKey];
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return { value, leagueAvg: LEAGUE_AVG_TEAM[statKey] };
  };
  const points = projectPlayerScoring(contributor, opponentDefenseByZone, usageBoost, {
    isHome: ctx?.isHome,
    rest: ctx?.rest,
    impliedTeamTotal: ctx?.impliedTeamTotal,
    teamRecentScoringAvg: ctx?.teamRecentScoringAvg,
    projectedAbsMargin: ctx?.projectedAbsMargin,
    projectedSignedMargin: ctx?.projectedSignedMargin,
    paceVsLeague: matchupPaceVsLeague ?? undefined,
    teammateOutColdStart: ctx?.teammateOutColdStart,
  });
  const projections: StatProjection[] = [
    {
      stat: "points",
      baseline: round(contributor.baselinePpg > 0 ? contributor.baselinePpg : contributor.roughPpg, 1),
      low: points.low,
      mid: points.mid,
      high: points.high,
      leaning: points.leaning,
      factors: points.factors,
      last10: contributor.recent.points.last10
        ? round(contributor.recent.points.last10, 1)
        : undefined,
      last7: contributor.recent.points.last7
        ? round(contributor.recent.points.last7, 1)
        : undefined,
      last5: contributor.recent.points.last5
        ? round(contributor.recent.points.last5, 1)
        : undefined,
      last3: contributor.recent.points.last3
        ? round(contributor.recent.points.last3, 1)
        : undefined,
    },
  ];

  // Threes share of player's diet — proxy from primary zone if it's a
  // 3PT zone; otherwise use the season threesMadePerGame relative to a
  // typical 5–6 FGA range. Used to scale the opponent-3PT-defense factor.
  const primaryZoneIsThrees =
    typeof contributor.primaryZone === "string" &&
    /3pt|three|above break|corner 3/i.test(contributor.primaryZone);
  const threesShareOfDiet = primaryZoneIsThrees
    ? Math.max(0.5, contributor.primaryZoneShare)
    : Math.min(0.5, (contributor.threesMadePerGame ?? 0) / 6);

  // Only project rebounds / assists / threes when we have NBA.com data
  // (otherwise baselines are 0 and the projection is meaningless).
  if (contributor.reboundsPerGame > 0) {
    projections.push(
      projectGenericStat("rebounds", contributor.reboundsPerGame, {
        usageBoost: usageBoost?.rebounds,
        usageBoostChannel: usageBoost?.channel,
        paceVsLeague: matchupPaceVsLeague ?? undefined,
        recent: contributor.recent.rebounds,
        opponentReb:
          oppOrebPct != null && oppDrebPct != null
            ? { orebPct: oppOrebPct, drebPct: oppDrebPct }
            : undefined,
        // Tier-1: opp eFG% for missed-shot rebound factor.
        opponentEfgPct: oppEfgPct,
        // Tier-2 (May 2026 audit): competing rebounder. Empirically
        // big-on-big rebound-suppression effect of -1 to -1.5 reb
        // when opp primary rebounder is on the floor. Position-gated.
        opponentPrimaryRebounder: ctx?.opponentPrimaryRebounder,
        playerIsBig: positionIsBig(contributor.position),
        opponentAllowed: oppAllowedFor("rebounds"),
        splits: contributor.splits,
        isHome: ctx?.isHome,
        rest: ctx?.rest,
        impliedTeamTotal: ctx?.impliedTeamTotal,
        teamRecentScoringAvg: ctx?.teamRecentScoringAvg,
        projectedAbsMargin: ctx?.projectedAbsMargin,
        projectedSignedMargin: ctx?.projectedSignedMargin,
        teammateOutColdStart: ctx?.teammateOutColdStart,
      }),
    );
  }
  if (contributor.assistsPerGame > 0) {
    projections.push(
      projectGenericStat("assists", contributor.assistsPerGame, {
        usageBoost: usageBoost?.assists,
        usageBoostChannel: usageBoost?.channel,
        paceVsLeague: matchupPaceVsLeague ?? undefined,
        recent: contributor.recent.assists,
        teamAstPct: selfAstPct,
        opponentTovPct: oppTovPct,
        opponentAllowed: oppAllowedFor("assists"),
        splits: contributor.splits,
        isHome: ctx?.isHome,
        rest: ctx?.rest,
        impliedTeamTotal: ctx?.impliedTeamTotal,
        teamRecentScoringAvg: ctx?.teamRecentScoringAvg,
        projectedAbsMargin: ctx?.projectedAbsMargin,
        projectedSignedMargin: ctx?.projectedSignedMargin,
        teammateOutColdStart: ctx?.teammateOutColdStart,
      }),
    );
  }
  if (contributor.threesMadePerGame != null && contributor.threesMadePerGame > 0) {
    projections.push(
      projectGenericStat("threes", contributor.threesMadePerGame, {
        usageBoost: usageBoost?.threes,
        usageBoostChannel: usageBoost?.channel,
        paceVsLeague: matchupPaceVsLeague ?? undefined,
        recent: contributor.recent.threes,
        opponentDefenseByZone,
        threesShareOfDiet,
        // Tier-1: pass primaryZone so the 3PT factor can pick
        // corner-vs-above-break opponent defense.
        primaryZone: contributor.primaryZone ?? null,
        opponentAllowed: oppAllowedFor("threes"),
        splits: contributor.splits,
        isHome: ctx?.isHome,
        rest: ctx?.rest,
        impliedTeamTotal: ctx?.impliedTeamTotal,
        teamRecentScoringAvg: ctx?.teamRecentScoringAvg,
        projectedAbsMargin: ctx?.projectedAbsMargin,
        projectedSignedMargin: ctx?.projectedSignedMargin,
        teammateOutColdStart: ctx?.teammateOutColdStart,
      }),
    );
  }

  // Apply per-factor calibration learned from past reconciled picks
  // BEFORE composing PRA. Each component factor's delta gets multiplied
  // by its empirical scale, then mid/low/high are rebuilt from the
  // corrected deltas via Monte Carlo. Order matters: PRA must inherit
  // calibrated component factors. If we composed PRA first and then
  // calibrated, the per-factor lookup would miss because PRA labels
  // are prefixed ("Points · Heating up" vs the corrections-dictionary
  // key "Heating up"), so PRA would silently keep RAW factor deltas
  // while the points stat used the calibrated ones — which is exactly
  // what produced PRA mids that didn't match points + reb + ast (e.g.
  // Dosunmu PRA showing 35.1 while components summed to 29.8).
  if (ctx?.factorCorrections) {
    for (let i = 0; i < projections.length; i++) {
      projections[i] = applyFactorCorrectionsToProjection(
        projections[i],
        ctx.factorCorrections,
        contributor.playerId,
        ctx.archetype ?? null,
      );
    }
  }

  // Inconsistency band-widening (May 2026 v2 — re-introduced after the
  // V4 backtest correctly killed the V1 mid-lowering version).
  //
  // The V1 factor lowered the MID of spiky players' projections, which
  // was empirical anti-signal (rawScale -0.19, hit-rate 33%): high-CV
  // players were MORE likely to over-perform than to under-perform the
  // model's already-calibrated mid. The mistake was responding to
  // variance with a directional adjustment instead of a UNCERTAINTY
  // adjustment. Spiky players (Pritchard CV ~0.46, Kuminga ~0.42) DO
  // have wider outcome distributions — but that means the BAND should
  // be wider, NOT the mid lower.
  //
  // V2: leave mid untouched, expand low/high outward proportional to
  // how much CV exceeds a "consistent player" floor. This properly
  // reflects "we're less certain about tonight's outcome for spiky
  // players" without biasing the central estimate. Calibration loop
  // will tune the magnitude over time.
  //
  // Per-stat CV thresholds (where "noise" stops and "spike" starts):
  //   points:   0.20    (Jokić ~0.19, McDaniels ~0.19, Pritchard ~0.46)
  //   rebounds: 0.30    (boards more variable than scoring per game)
  //   assists:  0.30    (assists track touches, vary with team flow)
  //   threes:   0.40    (3-makes are zero-inflated; high CV is normal)
  //
  // Widening: each unit of CV above threshold widens the band by ~5%
  // of baseline, capped at 25% of baseline total.
  const INCONSISTENCY_THRESHOLDS: Record<string, number> = {
    points: 0.20,
    rebounds: 0.30,
    assists: 0.30,
    threes: 0.40,
  };
  const INCONSISTENCY_WIDEN_PER_CV = 0.5; // 50% of (CV - threshold) goes to band-widening
  const INCONSISTENCY_MAX_FRAC = 0.25; // never widen more than 25% of baseline
  for (let i = 0; i < projections.length; i++) {
    const sp = projections[i];
    if (sp.stat === "pra") continue; // PRA inherits its band from components
    // Stat-key narrowing: contributor.recent has a shape with named
    // points/rebounds/assists/threes keys, so we explicitly pick by
    // stat rather than dynamic-key-lookup (which doesn't type-check).
    const cv =
      sp.stat === "points"
        ? contributor.recent.points.cvL10
        : sp.stat === "rebounds"
          ? contributor.recent.rebounds.cvL10
          : sp.stat === "assists"
            ? contributor.recent.assists.cvL10
            : sp.stat === "threes"
              ? contributor.recent.threes.cvL10
              : 0;
    const threshold = INCONSISTENCY_THRESHOLDS[sp.stat];
    if (!threshold || cv <= threshold) continue;
    const excess = cv - threshold;
    const widenFrac = Math.min(
      INCONSISTENCY_MAX_FRAC,
      excess * INCONSISTENCY_WIDEN_PER_CV,
    );
    if (widenFrac < 0.03) continue; // sub-noise widening
    const widenAmt = sp.baseline * widenFrac;
    // Expand outward from mid; band stays symmetric around the mid.
    // Don't push low below 0 (counting stats can't go negative).
    const newLow = Math.max(0, sp.low - widenAmt);
    const newHigh = sp.high + widenAmt;
    projections[i] = {
      ...sp,
      low: round(newLow, 1),
      high: round(newHigh, 1),
      // Note: we do NOT push a factor entry for this. The factor list
      // shows MID-shifting deltas, not band-shape adjustments. UI
      // should surface band width separately if desired.
    };
  }

  // PRA = sum of (already-calibrated) points/reb/ast component
  // projections. We compose ranges from the components so the band
  // reflects realistic correlation (high-points nights tend to come
  // with high-assist or high-rebound games for most stars). Pull the
  // calibrated points entry from the projections array — `points` above
  // is the raw projectPlayerScoring output (no baseline field) and
  // pre-dates calibration anyway.
  const calibratedPoints = projections.find((p) => p.stat === "points");
  const reb = projections.find((p) => p.stat === "rebounds");
  const ast = projections.find((p) => p.stat === "assists");
  if (calibratedPoints && reb && ast) {
    projections.push({
      stat: "pra",
      baseline: round(calibratedPoints.baseline + reb.baseline + ast.baseline, 1),
      low: round(calibratedPoints.low + reb.low + ast.low, 1),
      mid: round(calibratedPoints.mid + reb.mid + ast.mid, 1),
      high: round(calibratedPoints.high + reb.high + ast.high, 1),
      leaning:
        // PRA leans whichever direction the components agree on. If they
        // disagree (rare), we mark neutral.
        calibratedPoints.leaning === "over" && reb.leaning !== "under" && ast.leaning !== "under"
          ? "over"
          : calibratedPoints.leaning === "under" && reb.leaning !== "over" && ast.leaning !== "over"
            ? "under"
            : "neutral",
      factors: [
        ...calibratedPoints.factors.map((f) => ({ ...f, label: `Points · ${f.label}` })),
        ...reb.factors.map((f) => ({ ...f, label: `Rebounds · ${f.label}` })),
        ...ast.factors.map((f) => ({ ...f, label: `Assists · ${f.label}` })),
      ],
    });
  }

  return projections;
}

function computeProjection(
  home: TeamContext,
  away: TeamContext,
  homeInj: { playerId: string; status: string }[],
  awayInj: { playerId: string; status: string }[],
  // Per-team opponent-adjusted home-court delta in POINTS, computed
  // upstream by homeCourtResiduals.ts. Stacks on top of the flat
  // HOME_COURT ELO prior so the prior remains the league baseline
  // and per-team residuals only shift teams away from baseline.
  // 0 when no per-team data is available (cold start).
  homeCourtPairDelta: number = 0,
  // True when the game is a playoff matchup (externalId prefix 004).
  // Triggers the playoff-pace deflator inside the totals projection.
  isPlayoff: boolean = false,
): {
  homeWinProb: number;
  homeEloAdj: number;
  awayEloAdj: number;
  impliedMargin: number;
  impliedTotal: number;
  notes: string[];
} {
  // Home-court advantage in ELO points.
  //
  // History (May 2026):
  //   prior: 85 ELO ≈ 3.04 PPG, modeled after FiveThirtyEight's older
  //          (~92 ELO ≈ 3.3 PPG) but reduced for playoff flattening.
  //   now:   62 ELO ≈ 2.21 PPG, regularized empirical estimate.
  //
  // 1,293-game OLS backtest this season showed the empirical home
  // intercept is 1.62 PPG (= 45 ELO) — but single-season SE is ~0.4
  // PPG, too wide to swallow raw. Multi-season prior consensus
  // (FiveThirtyEight RAPTOR post-2017, Kostya Medvedovsky's HCA
  // tracking, Inpredictable's post-2020 NBA HCA work) is 2.1-2.4 PPG.
  // 62 ELO is the regularized midpoint between empirical (45) and
  // multi-season prior (~65), trading a small amount of in-sample
  // fit for stability. Will tune toward the empirical raw as more
  // games accumulate.
  const HOME_COURT = 62;
  const LEAGUE_AVG_TOTAL = 226; // fallback when no scoring data
  const notes: string[] = [];

  // Subtract impact values of OUT players; half-weight for doubtful, quarter
  // for questionable. (Matches lineup-aware ELO weighting.)
  const weight = (s: string): number =>
    s === "out" ? 1 : s === "doubtful" ? 0.5 : s === "questionable" ? 0.25 : 0.1;
  const drain = (team: TeamContext, inj: { playerId: string; status: string }[]): number =>
    inj.reduce((sum, i) => sum + weight(i.status) * (team.impactByPlayer[i.playerId] ?? 0), 0);
  const homeDrain = drain(home, homeInj);
  const awayDrain = drain(away, awayInj);
  if (homeDrain > 0) notes.push(`Home ELO reduced by ~${Math.round(homeDrain)} from injured players.`);
  if (awayDrain > 0) notes.push(`Away ELO reduced by ~${Math.round(awayDrain)} from injured players.`);

  const homeElo = (home.elo ?? 1500) - homeDrain;
  const awayElo = (away.elo ?? 1500) - awayDrain;

  // ELO-based win probability. The chess-standard divisor of 400 is way
  // too gentle for the NBA's volatility — empirically NBA games with a
  // 200-ELO favorite at home have actual win rates around 75-78%, but
  // the chess formula maps that to only ~64%. NBA-empirical divisors
  // land around 280 (used by FiveThirtyEight's calibration on hoops).
  // With 280:
  //   diff=200 → winProb = 1/(1+10^(-200/280)) = 0.838
  //   diff=100 → winProb = 1/(1+10^(-100/280)) = 0.694
  //   diff=50  → winProb = 1/(1+10^(-50/280))  = 0.598
  // These match observed NBA outcomes much better.
  const diff = homeElo + HOME_COURT - awayElo;
  const eloMargin = diff / 28;
  // Regime-aware advanced-stats blend (May 2026 audit fix). For playoff
  // games we Bayesian-blend playoff-scope stats (when ingested) with
  // the RS scopes — closes the +9 pt total over-projection bias caused
  // by RS-only inputs being used to project lower-scoring playoff
  // games. Play-in (`005`) games trip `isPlayoff=true` here too but
  // are NOT in NBA's `Playoffs` SeasonType — so their teams have no
  // playoff-scope rows ingested, and blendPlayoffSnapshot returns null,
  // and the function falls back to RS-only. Edge case handled
  // automatically by the cold-start guard inside blendAdvancedSnapshot.
  const homeAdvStrength = blendAdvancedSnapshot(home.advanced, isPlayoff);

  // NBA-tuned ELO → margin: ~28 ELO points per 1 point of MOV.
  // ELO already encodes win-rate, margin, and (over time) net rating, so
  // stacking all four signals additively double-counts strength. We keep
  // a small form adjustment (captures hot/cold streaks faster than ELO
  // updates) and a tightened net-rating adjustment (captures efficiency
  // signals ELO is slow to absorb), and drop the raw win-pct term entirely.
  const awayAdvStrength = blendAdvancedSnapshot(away.advanced, isPlayoff);
  // Form clip widened ±2 → ±3.5. Audit found the prior clip squashed
  // legitimate 8-game hot/cold streaks (LAT mid-March, OKC mid-Feb)
  // that empirically moved margins by 5-7 pts. Coefficient stays 0.12;
  // only the clip changes, so calibration loop catches over-emission.
  const formMarginAdj = clamp((home.form.avgMargin - away.form.avgMargin) * 0.12, -3.5, 3.5);
  // Net-rating clip widened ±2.5 → ±4. A top-vs-bottom matchup
  // (BOS @ WAS, current netRating gap ~18) now lands at ±3.2 instead
  // of ±2.5; matches what FiveThirtyEight's RAPTOR margin model
  // emits for similar gaps.
  const netRatingAdj =
    homeAdvStrength && awayAdvStrength
      ? clamp((homeAdvStrength.netRating - awayAdvStrength.netRating) * 0.18, -4, 4)
      : 0;
  // Stack the per-team home-court delta on top. The flat HOME_COURT
  // ELO prior (~+3 pts) is already in eloMargin; this adds team-
  // specific deviation from that prior. Capped at ±MAX_DEVIATION (3
  // pts) inside homeCourtResiduals so the worst case is the prior
  // doubles, never gets inverted.
  const impliedMargin =
    eloMargin + formMarginAdj + netRatingAdj + homeCourtPairDelta;
  const homeWinProb = 1 / (1 + Math.exp(-impliedMargin / 5.8));
  const hcaPart =
    Math.abs(homeCourtPairDelta) >= 0.1
      ? `, home-court delta ${homeCourtPairDelta >= 0 ? "+" : ""}${homeCourtPairDelta.toFixed(1)}`
      : "";
  notes.push(
    `Win probability uses blended team strength: ELO margin ${eloMargin.toFixed(1)}, form adjustment ${formMarginAdj >= 0 ? "+" : ""}${formMarginAdj.toFixed(1)}${homeAdvStrength && awayAdvStrength ? `, net-rating adjustment ${netRatingAdj >= 0 ? "+" : ""}${netRatingAdj.toFixed(1)}` : ""}${hcaPart}.`,
  );

  // Implied total — uses NBA.com advanced stats (offensive rating,
  // defensive rating, pace) when available. Falls back to game-total
  // averages if the advanced ingest hasn't run yet.
  //
  // Why the advanced-stats path is better:
  //   - Pace from NBA.com is REAL possessions per 48, not a shot-count
  //     proxy. Tank-team games often slow down in the 4th — true pace
  //     reflects this; shot count doesn't.
  //   - Offensive/defensive ratings are per 100 possessions. They
  //     decouple efficiency from pace, so we don't double-count pace
  //     when projecting a fast vs slow matchup.
  //   - We pull THREE scopes (season, last 15, last 5) and blend, so
  //     hot/cold streaks influence the projection without overfitting
  //     to a single game.
  //
  // Matchup math (the gold-standard formula used by every public
  // analytics site):
  //   matchupPace      = (homePace + awayPace) / 2
  //   homeExpectedEff  = (homeORtg + awayDRtg) / 2  [points / 100 poss]
  //   awayExpectedEff  = (awayORtg + homeDRtg) / 2
  //   total            = (homeExpectedEff + awayExpectedEff) * matchupPace / 100
  //
  // This formula reflects the actual physics of the game: efficiency on
  // each end times the number of possessions. For Spurs/Blazers (both
  // bad defenses, slow pace), the proper math gives a noticeably lower
  // total than averaging raw PPG ever could.

  let impliedTotal = LEAGUE_AVG_TOTAL;
  let usedAdvanced = false;

  const homeAdv = homeAdvStrength;
  const awayAdv = awayAdvStrength;

  if (homeAdv && awayAdv) {
    // Real advanced-stats projection.
    //
    // Tier-1 #2 (May 2026): asymmetric pace blend + offense-defense
    // interaction terms. The prior `(homePace + awayPace) / 2` averages
    // the two team paces — but real NBA tempo is NOT a simple mean.
    // Three corrections, all literature-grounded:
    //
    // (a) DEFENSIVE TEMPO CONTROL. The slower team's defensive scheme
    //     dictates more of the matchup pace than the faster team's
    //     offensive scheme. CTG quantifies this at ~55/45 favoring
    //     the defensive-pace setter. We use defRating as the proxy
    //     for "good defensive scheme" — the better defense (lower
    //     defRating) gets ~55% weight on pace.
    //
    // (b) FAST-OFFENSE × TRANSITION-DENIAL. When fast offense meets
    //     transition-denying defense, the realized pace lands closer
    //     to the slow team. This is captured implicitly by (a) but
    //     amplified when pace gap is large.
    //
    // (c) POSSESSIONS NOT JUST PACE. Pace is per-48-min possession
    //     count; actual possessions in a game ≈ pace × (1 - half-court-
    //     turnover-rate-bump). League-avg matchup gives ~98 possessions
    //     per team per game; high-TO matchups land closer to 95.
    //
    // For v1 we ship (a) and (b) — both implemented through the
    // asymmetric pace blend. (c) requires per-team turnover-rate
    // ingestion which is a separate data backfill.
    const homeDefBetter = homeAdv.defRating <= awayAdv.defRating;
    const betterDefPace = homeDefBetter ? homeAdv.pace : awayAdv.pace;
    const otherPace = homeDefBetter ? awayAdv.pace : homeAdv.pace;
    const paceGap = Math.abs(homeAdv.pace - awayAdv.pace);
    // Weight: 55% to the better-defense team's pace baseline, 45% to
    // the other. When pace gap is wide (>5), bump to 60/40 — the
    // tempo-control effect is stronger when the styles are far apart.
    const defWeight = paceGap > 5 ? 0.60 : 0.55;
    const matchupPace = betterDefPace * defWeight + otherPace * (1 - defWeight);
    const homeExpEff = (homeAdv.offRating + awayAdv.defRating) / 2;
    const awayExpEff = (awayAdv.offRating + homeAdv.defRating) / 2;
    const rawTotal = ((homeExpEff + awayExpEff) * matchupPace) / 100;
    if (paceGap > 3) {
      const dominantSide = homeDefBetter ? "home" : "away";
      notes.push(
        `Asymmetric pace blend: ${defWeight === 0.60 ? "wide gap" : "moderate gap"} (${paceGap.toFixed(1)} pace pts) — ${dominantSide} team's defense gets ${(defWeight * 100).toFixed(0)}% tempo weight (lower defRating ${(homeDefBetter ? homeAdv.defRating : awayAdv.defRating).toFixed(1)} vs ${(homeDefBetter ? awayAdv.defRating : homeAdv.defRating).toFixed(1)}); matchup pace = ${matchupPace.toFixed(1)} (vs naive avg ${((homeAdv.pace + awayAdv.pace) / 2).toFixed(1)}).`,
      );
    }

    const totalScoringDrop = (homeDrain + awayDrain) * 0.04;
    if (totalScoringDrop > 0) {
      notes.push(`Total reduced by ~${totalScoringDrop.toFixed(1)} points from injured scorers.`);
    }
    // Light regression toward league average to stabilize cold-start
    // matchups (early season, tiny samples).
    //
    // History (May 2026):
    //   prior 1: 0.85 raw + 0.15 league_avg, MAX_DEVIATION = 14
    //     Reconciled actual SD = 18.28 vs model SD = 5.51 (3.3×
    //     compression — model couldn't reach extreme totals).
    //   prior 2: 0.92 + 0.08, MAX_DEVIATION = 20.
    //     Predictable band [206, 246]. Better but still binding.
    //   now (May 2026 #2 audit): 0.96 + 0.04, MAX_DEVIATION = 28.
    //     Predictable band [198, 254]. Reconciled actuals span
    //     [182, 253] — this band covers all but the most extreme.
    //     The mean-pull drops from 8% → 4%, letting shootout games
    //     (raw 250+) and defensive grinders (raw <200) actually
    //     surface in predictions. Pairs with the playoff-stats
    //     regime blend (which mechanically shifts playoff raw totals
    //     down ~10 pts) so the looser cap doesn't reintroduce the
    //     +9 over-bias on playoffs.
    //
    // Why this matters for under-predictions specifically: the prior
    // 0.92/0.08 + 20-cap combo pinned shootout predictions at 246,
    // while reality landed at 253. Looser bounds let raw advanced-
    // stats math express the actual scoring environment.
    const blended = rawTotal * 0.96 + LEAGUE_AVG_TOTAL * 0.04 - totalScoringDrop;
    const MAX_DEVIATION = 28;
    const dev = blended - LEAGUE_AVG_TOTAL;
    const clampedDev = Math.max(-MAX_DEVIATION, Math.min(MAX_DEVIATION, dev));
    impliedTotal = LEAGUE_AVG_TOTAL + clampedDev;

    // [Playoff deflator moved out of this branch — see below at the
    //  end of the totals computation so it applies to the recent-
    //  totals and league-avg fallback paths too.]

    // Blowout-deflation compressor. When the projected absolute margin
    // climbs past ~15 pts, real games consistently hit the total ~3-6
    // pts UNDER the raw rating math: starters sit early in Q4, pace
    // collapses, garbage-time tries stop falling. Empirically, NBA
    // games with predicted margin ≥15 finish ~4 pts under their pre-
    // game total; predicted margin ≥20 finishes ~6 pts under.
    // We don't know the final calibrated impliedMargin here yet
    // (calibration happens later), so use the pre-calibration
    // impliedMargin as a proxy. Coefficient is gentle so calibration
    // can dial it in further from reconciled data.
    const projectedAbsMargin = Math.abs(impliedMargin);
    // Tier-1 #3 (May 2026): GARBAGE-TIME SIMULATOR tied to margin
    // distribution. The prior implementation was a step-function that
    // fired only when projectedAbsMargin > 15 with a linear ramp.
    // Better: compute the EXPECTED garbage-time deflation as a
    // probability-weighted integral over the margin distribution.
    //
    // Method: model the actual final margin as Normal(mean=impliedMargin,
    // sd=σ). Empirically σ_margin ≈ 11.5 pts on NBA games (FiveThirtyEight
    // historical + Inpredictable). For each draw of |final_margin|,
    // garbage-time deflation has a smooth response:
    //   |margin| <= 12  → no deflation (close game throughout)
    //   |margin| 12-25  → linear ramp 0 → -5 pts
    //   |margin| > 25   → -5 to -7 pts (capped)
    //
    // The expected deflation = ∫ deflation(m) × pdf(m) dm. Closed-form
    // is messy; we approximate by sampling 11 points across the dist
    // (mean, mean ± 0.5σ, ±1σ, ±1.5σ, ±2σ, ±2.5σ) and trapezoidal-
    // weighting. This gives a SMOOTH deflation response — a game with
    // projected margin 8 (close on average but with real probability
    // of becoming a 20-pt blowout) gets ~1pt of deflation, not zero.
    // Conversely a projected margin of 22 gets less deflation than the
    // step-function would have (some of the distribution lands < 15).
    // σ_margin updated to 13.5 (May 2026): empirical NBA margin SD
    // is 13-14 pts (FiveThirtyEight + Inpredictable historical). 11.5
    // undersamples both extreme-blowout AND close-game tails, which
    // skewed deflation toward medium-margin games. 13.5 produces a
    // smoother integral matching empirical garbage-time frequency.
    const SIGMA_MARGIN = 13.5;
    const garbageZ = [-2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 2.5];
    // Standard normal pdf weights (un-normalized) for trapezoidal sum.
    const garbageW = garbageZ.map((z) => Math.exp(-(z * z) / 2));
    const garbageWSum = garbageW.reduce((a, b) => a + b, 0);
    const deflationFor = (m: number): number => {
      const a = Math.abs(m);
      if (a <= 12) return 0;
      if (a >= 25) return Math.min(7, 5 + (a - 25) * 0.1);
      return ((a - 12) / 13) * 5; // 0 at m=12, 5 at m=25
    };
    let expectedDeflation = 0;
    for (let i = 0; i < garbageZ.length; i++) {
      const sampleMargin = impliedMargin + garbageZ[i] * SIGMA_MARGIN;
      expectedDeflation += deflationFor(sampleMargin) * garbageW[i];
    }
    expectedDeflation /= garbageWSum;
    if (expectedDeflation >= 0.5) {
      impliedTotal -= expectedDeflation;
      notes.push(
        `Garbage-time simulator: projected margin ${impliedMargin.toFixed(1)} ± ${SIGMA_MARGIN.toFixed(1)} → expected deflation ${expectedDeflation.toFixed(1)} pts. Smooth response over the margin distribution rather than a step function.`,
      );
    }
    usedAdvanced = true;

    notes.push(
      `Total uses NBA advanced stats: pace ${matchupPace.toFixed(1)} × eff ${((homeExpEff + awayExpEff) / 2).toFixed(1)}/100 = ${rawTotal.toFixed(1)} raw → ${impliedTotal.toFixed(1)} after regression.`,
    );
  } else if (home.scoring.sampleSize > 0 && away.scoring.sampleSize > 0) {
    // Fallback: anchor on each team's recent game-total average. This is
    // the path we used before NBA.com advanced stats were available.
    const teamEnv = (s: TeamContext["scoring"]): number => {
      if (s.recent5GameTotalAvg > 0) {
        const r10 = s.recentGameTotalAvg > 0 ? s.recentGameTotalAvg : s.recent5GameTotalAvg;
        return s.recent5GameTotalAvg * 0.6 + r10 * 0.4;
      }
      if (s.recentGameTotalAvg > 0) return s.recentGameTotalAvg;
      return s.seasonGameTotalAvg || LEAGUE_AVG_TOTAL;
    };
    const homeEnv = teamEnv(home.scoring);
    const awayEnv = teamEnv(away.scoring);
    const matchupPrior = (homeEnv + awayEnv) / 2;
    const seasonPrior =
      (home.scoring.seasonGameTotalAvg + away.scoring.seasonGameTotalAvg) / 2;
    const blended =
      matchupPrior * 0.7 +
      (seasonPrior > 0 ? seasonPrior : LEAGUE_AVG_TOTAL) * 0.2 +
      LEAGUE_AVG_TOTAL * 0.1;
    const totalScoringDrop = (homeDrain + awayDrain) * 0.04;
    if (totalScoringDrop > 0) {
      notes.push(`Total reduced by ~${totalScoringDrop.toFixed(1)} points from injured scorers.`);
    }
    const adjusted = blended - totalScoringDrop;
    const MAX_DEVIATION = 10;
    const dev = adjusted - blended;
    const clampedDev = Math.max(-MAX_DEVIATION, Math.min(MAX_DEVIATION, dev));
    impliedTotal = blended + clampedDev;
    notes.push(
      `Total uses recent-game-totals fallback (advanced stats not yet ingested): ${home.teamName} ~${homeEnv.toFixed(0)}, ${away.teamName} ~${awayEnv.toFixed(0)}.`,
    );
  } else {
    notes.push("Limited scoring history — total falls back to league average.");
  }
  void usedAdvanced; // tracked in notes; suppress lint warning

  // Playoff regime deflator — applied AFTER the totals branch picks a
  // value from advanced/fallback/league-avg paths.
  //
  // History (May 2026):
  //   Initial: flat -4.5 pts on all playoff games. Was the conservative
  //     end of the historical RS→playoff PPG gap. Closed ~half of the
  //     measured +9.3 pt over-projection on n=18 reconciled games.
  //
  //   Now: ramps DOWN as playoff-scope advanced stats become available.
  //     The blendAdvancedSnapshot regime-aware blend now mechanically
  //     deflates pace/ORtg/DRtg via Bayesian-weighted playoff inputs
  //     (weight = n_playoff / (n_playoff + 8)), so stacking the full
  //     -4.5 on top would over-correct as the bracket progresses. The
  //     deflator scales with (1 - playoff_blend_weight):
  //       Round 1 game 1 (n_playoff=0): full -4.5 (no playoff data)
  //       Mid-round-2 (n_playoff=8): -2.25 (50% blend has shifted half)
  //       Conf finals game 5 (n_playoff=16): -1.5 (67% blend, deflator vestigial)
  //     For play-in (005) games, this still ramps to full -4.5 because
  //     play-in teams have no playoff-scope rows (NBA's Playoffs
  //     SeasonType excludes 005), so n_playoff=0 → full deflator.
  if (isPlayoff) {
    // Use the home team's playoff sample size as the bellwether — both
    // teams in a playoff matchup typically have similar playoff sample
    // counts (same round, same series progression). Falls back to 0
    // when advanced stats not ingested yet (cold start), which gives
    // the full -4.5 protection.
    const homePlayoffGp =
      home.advanced?.playoffsSeason?.gamesPlayed ??
      home.advanced?.playoffsLast15?.gamesPlayed ??
      home.advanced?.playoffsLast5?.gamesPlayed ??
      0;
    const PLAYOFF_PRIOR_K = 8; // matches blendAdvancedSnapshot
    const playoffBlendWeight = homePlayoffGp / (homePlayoffGp + PLAYOFF_PRIOR_K);
    const deflator = 4.5 * (1 - playoffBlendWeight);
    impliedTotal -= deflator;
    notes.push(
      `Playoff regime: total compressed -${deflator.toFixed(1)} pts (playoff stats blend weight ${(playoffBlendWeight * 100).toFixed(0)}%, n=${homePlayoffGp} games). Playoff scoring environment (slower pace, tighter rotations, sharper defense) is now data-driven from the playoff-scope blend; the residual deflator covers what the blend hasn't yet absorbed.`,
    );
  }

  return {
    homeWinProb,
    homeEloAdj: round(homeElo, 0),
    awayEloAdj: round(awayElo, 0),
    impliedMargin,
    impliedTotal,
    notes,
  };
}
