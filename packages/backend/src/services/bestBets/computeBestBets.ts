// Shared "Best Bets" ranking — computes the same curated player-prop and
// game-line list that GET /api/games/best-bets serves. Extracted out of
// the route handler so the daily 2pm CT email job can reuse the exact
// same ranking logic without duplication. The frontend `BestBetsPage`
// and the email therefore can never disagree.
//
// Logic mirrors the original /best-bets handler 1:1 — quality-over-
// quantity gate (strong-edge threshold + ≥1 independent confirmation
// signal), source-weight scoring, blackout-fallback for model-only
// picks when the expert pipeline is down, and the same per-player
// dedupe so a single star doesn't crowd out the slate.

import type { PrismaClient } from "@prisma/client";
import { SOURCE_TIER, type SourceTier } from "../consensus/expertConsensus";
import { getSourceWeights } from "../consensus/expertSourceAccuracy";
import { filterClosedPlayoffSeries } from "../playoffSeries";

export interface BestBet {
  gameId: string;
  gameLabel: string; // e.g. "BOS @ PHI"
  gameDate: string; // ISO
  playerId: string;
  playerName: string;
  headshotUrl: string | null;
  teamAbbr: string;
  stat: string;
  side: "over" | "under";
  bookLine: number;
  bookSource: string;
  modelMid: number;
  modelLow: number;
  modelHigh: number;
  edge: number;
  sharpAgreement: boolean;
  expertAgree: number;
  expertDisagree: number;
  expertTopRationale: string | null;
  score: number;
  rationale: string;
  strengthTier: "strong" | "moderate" | "lean";
}

export interface BestGameBet {
  gameId: string;
  gameLabel: string;
  gameDate: string;
  market: "total" | "spread" | "moneyline";
  side: "over" | "under" | "home" | "away";
  bookLine: number;
  bookSource: string;
  modelValue: number;
  edge: number;
  score: number;
  rationale: string;
}

export interface BestBetsResult {
  data: BestBet[];
  totalQualifying: number;
  gameBets: BestGameBet[];
  totalQualifyingGames: number;
}

// NBA-empirical mapping from team-margin spread to win probability.
// Same divisor of 280 used by the ELO model in computeProjection() —
// matches FiveThirtyEight-style NBA calibration where a 7-point favorite
// at home wins ~76% of the time.
function spreadToWinProb(homeMargin: number): number {
  const eloDiff = homeMargin * 28;
  return 1 / (1 + Math.pow(10, -eloDiff / 280));
}

// Quality thresholds — same as STAT_STRENGTH_BANDS.strong on the
// frontend, kept in lockstep so what the backend serves matches what
// the player-card UI flags as a strong tier.
const STRONG_EDGE: Record<string, number> = {
  points: 4,
  rebounds: 1.6,
  assists: 1.6,
  threes: 0.9,
  pra: 4.5,
};

// Game-line edge thresholds. Total: ≥3 pts vs book is meaningful in NBA.
// Spread: ≥2.5 pts. Moneyline: ≥6% probability gap.
const TOTAL_EDGE = 3;
const SPREAD_EDGE = 2.5;
const MONEYLINE_PROB_EDGE = 0.06;

// US/Central day window — used to scope best-bets to TONIGHT's
// calendar games per the user's local timezone. Returns
// [dayStart, dayEnd) as UTC instants. Implementation derives the
// offset from Intl so DST transitions are handled correctly.
//
// DST-correctness (May 2026 audit): on the spring-forward day a CT
// calendar day is 23 hours; on fall-back it is 25 hours. The previous
// implementation (`dayEnd = dayStart + 24h`) leaked tomorrow's earliest
// games on spring-forward and dropped today's late games on fall-back.
// Compute dayEnd from TOMORROW's CT calendar date with TOMORROW's
// offset so the window is exactly the span of today's CT calendar
// day, regardless of DST transition.
function easternDayWindow(now: Date): { dayStart: Date; dayEnd: Date } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const todayStr = fmt.format(now);
  const offsetTodayMinutes = ctOffsetMinutes(now);
  const dayStartUtcMs =
    new Date(`${todayStr}T00:00:00Z`).getTime() - offsetTodayMinutes * 60_000;
  // Pick a reference instant 26h after today's CT midnight — guaranteed
  // to land on the next calendar day regardless of DST direction (worst
  // case after fall-back the day is 25h, so 26h still firmly in tomorrow).
  const tomorrowAnchor = new Date(dayStartUtcMs + 26 * 3_600_000);
  const tomorrowStr = fmt.format(tomorrowAnchor);
  const offsetTomorrowMinutes = ctOffsetMinutes(tomorrowAnchor);
  const dayEndUtcMs =
    new Date(`${tomorrowStr}T00:00:00Z`).getTime() - offsetTomorrowMinutes * 60_000;
  return {
    dayStart: new Date(dayStartUtcMs),
    dayEnd: new Date(dayEndUtcMs),
  };
}
function ctOffsetMinutes(at: Date): number {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    timeZoneName: "shortOffset",
  }).format(at);
  const m = s.match(/GMT([+-]\d{1,2})(?::(\d{2}))?/);
  if (m) {
    const hours = parseInt(m[1], 10);
    const mins = m[2] ? parseInt(m[2], 10) : 0;
    return hours * 60 + (hours < 0 ? -mins : mins);
  }
  // DST-aware fallback (May 2026 audit): the prior `return -300` (CDT)
  // was wrong half the year. If Intl's shortOffset format ever drops
  // the GMT prefix, derive the offset by formatting `at` as the local
  // CT clock time and reinterpreting as UTC — the difference IS the
  // current CT offset, DST-correct.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "00";
  // Intl en-CA may render midnight as "24" — normalize to "00".
  const hourRaw = get("hour");
  const hour = hourRaw === "24" ? "00" : hourRaw;
  const isoLocal = `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}Z`;
  const fauxUtcMs = new Date(isoLocal).getTime();
  return Math.round((fauxUtcMs - at.getTime()) / 60_000);
}

export async function computeBestBets(prisma: PrismaClient, now = new Date()): Promise<BestBetsResult> {
  // Window: ALL of TONIGHT's calendar games — pre-tip, in-progress, AND
  // already-final — until midnight CT rolls over to tomorrow.
  //
  // History:
  //   v1: dayStart - 6h. Bug — leaked yesterday's 7:30 PM CT game at
  //       11 PM CT when its score hadn't been ingested yet.
  //   v2: max(dayStart, now - 30min). Fixed the leak BUT hid every game
  //       30 min after tip — users couldn't see the picks they'd been
  //       tracking once the slate started running.
  //   v3 (May 2026, current): just `dayStart` and `dayEnd`. Today's
  //       games stay visible all day regardless of game state. The
  //       `easternDayWindow` boundaries already protect against
  //       yesterday's leak (yesterday's 7:30 PM is < today's
  //       dayStart at 12:00 AM CT). Tomorrow's games still excluded
  //       (date >= dayEnd).
  //
  // Why showing finished games is correct:
  //   - Daily-recap value: users want to see the picks they had
  //     exposure to all day, not have them disappear at tipoff.
  //   - Pick-tracking foundation: when a "Track this bet" feature
  //     ships, it'll need historical visibility of today's picks.
  //   - Reconciliation transparency: showing settled picks alongside
  //     live ones forces the model to be honest about same-day
  //     outcomes (no quietly hiding the bad picks at tipoff).
  //
  // The `homeScore: null` filter is dropped for the same reason —
  // a finished game's picks are still informationally relevant for
  // the rest of the day.
  // v3.2 (May 2026, REVERTED 4339333's hide-in-progress filter):
  // Per user clarification, the issue wasn't that started games
  // SHOULD be hidden — it was that the picks DISAPPEARED for those
  // games when they went live (likely because sportsbooks pull props
  // at tipoff and the line-driven pick gate drops them without book
  // lines to compare against). Real fix is in the picks pipeline,
  // not the games filter. Show all games on the day's slate
  // regardless of state — pre-tip, in-progress, and final.
  const { dayStart, dayEnd } = easternDayWindow(now);
  const rawUpcoming = await prisma.game.findMany({
    where: {
      date: { gte: dayStart, lt: dayEnd },
    },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: { take: 1, select: { generatedAt: true, playerProjections: true } },
    },
  });
  // Drop "if necessary" Game-N placeholders for series that are
  // already 4-0/4-1/4-2 closed. Without this, MIN@DEN's Game 7
  // placeholder (after MIN swept the series) and ATL@NYK's Game 7
  // (NYK won) would surface in tonight's best-bets list even though
  // the games will never be played.
  const upcoming = await filterClosedPlayoffSeries(prisma, rawUpcoming);

  // Dynamic source weights. Each source has a multiplier based on its
  // empirical hit rate, Bayesian-shrunk so cold-start sources start at
  // neutral 1.0 and only diverge as data accumulates.
  const sourceWeights = await getSourceWeights(prisma);
  const weightFor = (source: string): number => sourceWeights[source] ?? 1.0;

  // Compare the same player, stat and exact line as the pick detail
  // endpoint. A vote on another threshold can imply the opposite side.
  const gameById = new Map(upcoming.map((g) => [g.id, g]));
  const allExpertPicks = await prisma.expertPick.findMany({
    where: {
      gameId: { in: [...gameById.keys()] },
      playerId: { not: null },
      side: { in: ["over", "under"] },
      line: { not: null },
      fetchedAt: { lte: now },
    },
    select: { gameId: true, playerId: true, side: true, line: true,
      stat: true, source: true, rationale: true, fetchedAt: true },
    orderBy: { fetchedAt: "desc" },
  });
  const expertPicksByGameId = new Map<string, typeof allExpertPicks>();
  const seen = new Set<string>();
  for (const ep of allExpertPicks) {
    if (!ep.gameId || !ep.playerId || !ep.stat || !Number.isFinite(ep.line) ||
        (ep.side !== "over" && ep.side !== "under")) continue;
    const game = gameById.get(ep.gameId);
    if (!game || ep.fetchedAt >= game.date || ep.fetchedAt > now) continue;
    const key = JSON.stringify([ep.gameId, ep.playerId, ep.stat, ep.line, ep.source]);
    if (seen.has(key)) continue;
    seen.add(key);
    const cur = expertPicksByGameId.get(ep.gameId) ?? [];
    cur.push(ep);
    expertPicksByGameId.set(ep.gameId, cur);
  }

  type CrossSide = {
    highOver: number; highUnder: number;
    medOver: number; medUnder: number;
    lowOver: number; lowUnder: number;
    highOverW: number; highUnderW: number;
    medOverW: number; medUnderW: number;
    lowOverW: number; lowUnderW: number;
    reasons: Partial<Record<"over" | "under", { text: string; tier: SourceTier }>>;
  };

  const bets: BestBet[] = [];
  for (const game of upcoming) {
    const analysis = game.matchupAnalyses[0];
    // Older caches can contain a retrospective analysis. Never turn
    // it into a published pregame pick after the score is known.
    if (!analysis || analysis.generatedAt >= game.date) continue;
    const players = (analysis.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    // Keyed by player, stat and line — per-stat aggregation, not
    // cross-stat. The map name "crossSide" stays because the per-source
    // aggregation across tiers still spans the (player, stat) tuple.
    const playerCrossSide = new Map<string, CrossSide>();
    const expertPicks = expertPicksByGameId.get(game.id) ?? [];
    for (const ep of expertPicks) {
      if (!ep.playerId) continue;
      const tier = SOURCE_TIER[ep.source] ?? "low";
      const w = weightFor(ep.source);
      const key = JSON.stringify([ep.playerId, ep.stat, ep.line]);
      const cur =
        playerCrossSide.get(key) ?? {
          highOver: 0, highUnder: 0, medOver: 0, medUnder: 0, lowOver: 0, lowUnder: 0,
          highOverW: 0, highUnderW: 0, medOverW: 0, medUnderW: 0, lowOverW: 0, lowUnderW: 0,
          reasons: {} as CrossSide["reasons"],
        };
      const isOver = ep.side === "over";
      if (tier === "high") {
        if (isOver) { cur.highOver++; cur.highOverW += w; }
        else        { cur.highUnder++; cur.highUnderW += w; }
      } else if (tier === "medium") {
        if (isOver) { cur.medOver++; cur.medOverW += w; }
        else        { cur.medUnder++; cur.medUnderW += w; }
      } else {
        if (isOver) { cur.lowOver++; cur.lowOverW += w; }
        else        { cur.lowUnder++; cur.lowUnderW += w; }
      }
      const rank = (t: SourceTier) => (t === "high" ? 3 : t === "medium" ? 2 : 1);
      const direction = isOver ? "over" : "under";
      const prior = cur.reasons[direction];
      if (ep.rationale && (!prior || rank(tier) > rank(prior.tier))) {
        cur.reasons[direction] = { text: ep.rationale, tier };
      }
      playerCrossSide.set(key, cur);
    }

    for (const p of players) {
      const playerId = typeof p.playerId === "string" ? p.playerId : null;
      const playerName = typeof p.name === "string" ? p.name : null;
      const teamAbbr = typeof p.teamAbbr === "string" ? p.teamAbbr : "";
      const headshotUrl = typeof p.headshotUrl === "string" ? p.headshotUrl : null;
      if (!playerId || !playerName) continue;
      const stats = Array.isArray(p.projections)
        ? (p.projections as Array<Record<string, unknown>>)
        : [];
      for (const sp of stats) {
        const stat = typeof sp.stat === "string" ? sp.stat : null;
        if (!stat || !STRONG_EDGE[stat]) continue;
        const mid = typeof sp.mid === "number" ? sp.mid : null;
        const bl = sp.bookLine as
          | { value?: unknown; book?: unknown; capturedAt?: string }
          | null
          | undefined;
        if (!bl || typeof bl.value !== "number" || mid == null) continue;
        if (bl.capturedAt != null) {
          const capturedAt = Date.parse(bl.capturedAt);
          if (!Number.isFinite(capturedAt) || capturedAt >= +game.date || capturedAt > +now) continue;
        }
        const lineValue = bl.value;
        const edgeRaw = mid - lineValue;
        const absEdge = Math.abs(edgeRaw);
        const strongThreshold = STRONG_EDGE[stat];
        if (absEdge < strongThreshold) continue;
        const ms = sp.marketSignal as Record<string, unknown> | null | undefined;
        const sharpFor = ms?.sharpAgreement === true;
        if (ms?.sharpAgreement === false) continue;
        const side: "over" | "under" = edgeRaw > 0 ? "over" : "under";
        const cross = playerCrossSide.get(JSON.stringify([playerId, stat, lineValue]));
        const crossHighSame = cross ? (side === "over" ? cross.highOver : cross.highUnder) : 0;
        const crossHighOther = cross ? (side === "over" ? cross.highUnder : cross.highOver) : 0;
        const crossMedSame = cross ? (side === "over" ? cross.medOver : cross.medUnder) : 0;
        const crossMedOther = cross ? (side === "over" ? cross.medUnder : cross.medOver) : 0;
        const crossLowSame = cross ? (side === "over" ? cross.lowOver : cross.lowUnder) : 0;
        const crossLowOther = cross ? (side === "over" ? cross.lowUnder : cross.lowOver) : 0;
        const crossHighSameW = cross ? (side === "over" ? cross.highOverW : cross.highUnderW) : 0;
        const crossMedSameW = cross ? (side === "over" ? cross.medOverW : cross.medUnderW) : 0;
        const crossLowSameW = cross ? (side === "over" ? cross.lowOverW : cross.lowUnderW) : 0;

        const editorialSame = crossHighSame + crossMedSame;
        const editorialOther = crossHighOther + crossMedOther;

        const expertAgree = editorialSame + crossLowSame;
        const expertDisagree = editorialOther + crossLowOther;
        if (editorialOther >= 2 && editorialOther > editorialSame) continue;
        if (expertDisagree >= 2 && expertDisagree > expertAgree) continue;

        const expertConfirms = expertAgree >= 2 && expertAgree > expertDisagree;
        const crossConfirms = editorialSame >= 1 && editorialSame > editorialOther;
        // These are heuristic edge thresholds, not empirical win rates.
        const STRONG_EDGE_RATIO = 1.8;      // was 1.6 (pre-today) → bumped 2.5 (overshoot) → 1.8 realistic
        const MODERATE_EDGE_RATIO = 1.3;    // was 1.2 → bumped 1.5 (overshoot) → 1.3 realistic
        const LEAN_EDGE_RATIO = 1.05;       // small but real edge floor
        const MODEL_ONLY_MODERATE_RATIO = 1.2;  // moderate tier when expert silent
        const modelOnlyExpertSilent = expertPicks.length === 0;
        // Eligibility tier — anything from moderate-ratio up qualifies
        // as a model-only pick; the strong-vs-moderate classification
        // happens in the tier-resolution block below.
        const modelOnlyEligible =
          modelOnlyExpertSilent &&
          absEdge / strongThreshold >= MODEL_ONLY_MODERATE_RATIO;
        if (!sharpFor && !expertConfirms && !crossConfirms && !modelOnlyEligible) {
          continue;
        }

        // QUALITY GATES — applied only to the STRONG tier classification.
        // A pick that fails these still qualifies as moderate/lean if
        // its edge ratio supports it, but won't be promoted to strong.
        // Inspect the projection's factor list for known noise sources
        // that historically correlate with prop misses.
        const factorsArr = Array.isArray(sp.factors)
          ? (sp.factors as Array<{ label?: string; delta?: number }>)
          : [];
        const hasInjuryReturn = factorsArr.some(
          (f) => typeof f.label === "string" && f.label.startsWith("Returning from injury"),
        );
        const blowoutSeverity = factorsArr.find((f) => f.label === "Blowout risk")?.delta;
        const severeBlowout =
          typeof blowoutSeverity === "number" && Math.abs(blowoutSeverity) >= 1.5;
        // CV — high variance players blow up tight margins. The
        // projection JSON exposes recent CV per stat at the player
        // level (not on each prop), so we approximate from inconsistency
        // penalty firing: if Inconsistency penalty fires substantially,
        // the player's been spiky → drop from strong.
        const inconsistencyPenalty = factorsArr.find(
          (f) => f.label === "Inconsistency penalty",
        )?.delta;
        const highVariance =
          typeof inconsistencyPenalty === "number" &&
          Math.abs(inconsistencyPenalty) >= 1.5;
        const qualityPass = !hasInjuryReturn && !severeBlowout && !highVariance;

        const confirmationCount =
          (sharpFor ? 1 : 0) + (expertConfirms || crossConfirms ? 1 : 0);
        const edgeRatioForTier = absEdge / strongThreshold;
        // A source outage cannot promote an unconfirmed projection.
        const meetsStrongTier =
          edgeRatioForTier >= STRONG_EDGE_RATIO && confirmationCount >= 2 && qualityPass;
        // MODERATE: edge ≥ 1.3× AND 1+ confirmation, OR model-only
        // edge ≥ 1.2× with no expert coverage. The model-only path
        // here means a thin slate still surfaces real edges instead
        // of the page going empty when experts haven't written about
        // tonight's matchups yet.
        const meetsModerateTier =
          (edgeRatioForTier >= MODERATE_EDGE_RATIO && confirmationCount >= 1) ||
          (modelOnlyExpertSilent && edgeRatioForTier >= MODEL_ONLY_MODERATE_RATIO);
        // LEAN: edge ≥ 1.05× (small but real) regardless of
        // confirmation count.
        const meetsLeanTier = edgeRatioForTier >= LEAN_EDGE_RATIO;
        // Drop the pick entirely if it doesn't meet at least lean.
        // This is the bar that distinguishes "real edge" from "stat-
        // line noise" — picks below 1.15× the strong threshold are
        // not worth showing.
        if (!meetsStrongTier && !meetsModerateTier && !meetsLeanTier) continue;

        const edgeRatio = absEdge / strongThreshold;
        let score = edgeRatio;
        if (sharpFor) score += 0.5;
        score += Math.min(1.2, expertAgree * 0.4);
        if (!expertConfirms && crossHighSameW > 0) {
          score += Math.min(0.75, crossHighSameW * 0.25);
        }
        if (crossMedSameW > 0) {
          score += Math.min(0.45, crossMedSameW * 0.15);
        }
        if ((expertConfirms || crossConfirms) && crossLowSame > crossLowOther) {
          score += Math.min(0.3, crossLowSameW * 0.1);
        }
        const rationaleParts: string[] = [];
        if (modelOnlyEligible && !sharpFor && !expertConfirms && !crossConfirms) {
          rationaleParts.push("⚠ unverified — model-only (no expert coverage for this game)");
        }
        if (sharpFor) rationaleParts.push("sharp money agrees");
        if (expertConfirms) {
          rationaleParts.push(`${expertAgree} source${expertAgree > 1 ? "s" : ""} on ${stat}`);
        } else if (crossHighSame > 0) {
          rationaleParts.push(
            `${crossHighSame} editorial source${crossHighSame > 1 ? "s" : ""} supporting the ${side}`,
          );
        } else if (crossMedSame > 0) {
          rationaleParts.push(
            `${crossMedSame} aggregator source${crossMedSame > 1 ? "s" : ""} supporting the ${side}`,
          );
        }
        if ((expertConfirms || crossConfirms) && crossLowSame > 0) {
          rationaleParts.push(`${crossLowSame} crowd echo`);
        }
        const rationale = rationaleParts.join(" + ");
        // Tier classification using the gates computed above. Strong
        // requires high edge + dual confirmation + quality pass.
        // Moderate requires medium edge + 1 confirmation. Lean is
        // the floor (edge ≥1.15× the strong threshold).
        const strengthTier: "strong" | "moderate" | "lean" = meetsStrongTier
          ? "strong"
          : meetsModerateTier
            ? "moderate"
            : "lean";
        bets.push({
          gameId: game.id,
          gameLabel: `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`,
          gameDate: game.date.toISOString(),
          playerId,
          playerName,
          headshotUrl,
          teamAbbr,
          stat,
          side,
          bookLine: lineValue,
          bookSource: typeof bl.book === "string" ? bl.book : "unknown",
          modelMid: mid,
          modelLow: typeof sp.low === "number" ? (sp.low as number) : mid,
          modelHigh: typeof sp.high === "number" ? (sp.high as number) : mid,
          edge: edgeRaw,
          sharpAgreement: sharpFor,
          expertAgree,
          expertDisagree,
          expertTopRationale: cross?.reasons[side]?.text ?? null,
          score,
          rationale,
          strengthTier,
        });
      }
    }
  }

  // Sort: STRONG tier first, MODERATE next, LEAN last. Within each tier,
  // sort by composite score so signal stack still breaks ties.
  const tierRank = (t: "strong" | "moderate" | "lean") =>
    t === "strong" ? 3 : t === "moderate" ? 2 : 1;
  bets.sort((a, b) => {
    const dt = tierRank(b.strengthTier) - tierRank(a.strengthTier);
    if (dt !== 0) return dt;
    return b.score - a.score;
  });

  // Per-player condensation: cap at top 2 highest-scoring picks per
  // player so a single star doesn't crowd out the slate.
  const PER_PLAYER_LIMIT = 2;
  {
    const seenByPlayer = new Map<string, number>();
    const condensed: typeof bets = [];
    for (const b of bets) {
      const c = seenByPlayer.get(b.playerId) ?? 0;
      if (c >= PER_PLAYER_LIMIT) continue;
      seenByPlayer.set(b.playerId, c + 1);
      condensed.push(b);
    }
    bets.length = 0;
    bets.push(...condensed);
  }

  // Game-level bets — totals, spreads, moneylines.
  const gameBets: BestGameBet[] = [];
  const predictions = await prisma.matchupPrediction.findMany({
    where: {
      gameId: { in: upcoming.map((g) => g.id) },
      OR: [{ bookTotal: { not: null } }, { bookSpreadHome: { not: null } }],
    },
  });
  for (const mp of predictions) {
    const game = gameById.get(mp.gameId);
    if (!game || mp.predictedAt >= game.date ||
        (mp.bookCapturedAt != null && mp.bookCapturedAt >= game.date)) continue;
    const label = `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`;
    if (mp.bookTotal != null) {
      const edge = mp.calibratedTotal != null
        ? mp.calibratedTotal - mp.bookTotal
        : mp.predictedTotal - mp.bookTotal;
      if (Math.abs(edge) >= TOTAL_EDGE) {
        const side: "over" | "under" = edge > 0 ? "over" : "under";
        gameBets.push({
          gameId: game.id,
          gameLabel: label,
          gameDate: game.date.toISOString(),
          market: "total",
          side,
          bookLine: mp.bookTotal,
          bookSource: mp.bookTotalBook ?? "book",
          modelValue:
            mp.calibratedTotal != null ? mp.calibratedTotal : mp.predictedTotal,
          edge,
          score: Math.abs(edge) / TOTAL_EDGE,
          rationale: `Model expects ${(mp.calibratedTotal ?? mp.predictedTotal).toFixed(1)}, book line ${mp.bookTotal.toFixed(1)} — ${Math.abs(edge).toFixed(1)} pts ${side === "over" ? "above" : "below"} the line`,
        });
      }
    }
    if (mp.bookSpreadHome != null) {
      const modelHomeMargin =
        mp.calibratedHomeMargin != null ? mp.calibratedHomeMargin : mp.predictedHomeMargin;
      const bookHomeMargin = -mp.bookSpreadHome;
      const edge = modelHomeMargin - bookHomeMargin;
      if (Math.abs(edge) >= SPREAD_EDGE) {
        const side: "home" | "away" = edge > 0 ? "home" : "away";
        gameBets.push({
          gameId: game.id,
          gameLabel: label,
          gameDate: game.date.toISOString(),
          market: "spread",
          side,
          bookLine: mp.bookSpreadHome,
          bookSource: mp.bookSpreadBook ?? "book",
          modelValue: modelHomeMargin,
          edge,
          score: Math.abs(edge) / SPREAD_EDGE,
          rationale: `Model expects home ${modelHomeMargin >= 0 ? "+" : ""}${modelHomeMargin.toFixed(1)} margin, book spread ${mp.bookSpreadHome.toFixed(1)} — model picks ${side === "home" ? game.homeTeam.abbreviation : game.awayTeam.abbreviation} to cover by ${Math.abs(edge).toFixed(1)}`,
        });
      }
    }
    if (mp.bookSpreadHome != null) {
      const bookImpliedHomeProb = spreadToWinProb(-mp.bookSpreadHome);
      // Derive the win prob from the CALIBRATED home margin (same
      // signal the UI displays via projection.homeWinProb). The DB
      // only stores `predictedHomeWinProb` — there's no
      // `calibratedHomeWinProb` column — so for years the moneyline
      // picker silently used the RAW pre-calibration value while
      // totals + spreads used the calibrated values. That's why
      // the ML pick could recommend MIN even when the displayed
      // win prob said Spurs 90%: those were two different numbers.
      // Recomputing from calibratedHomeMargin (when available)
      // re-aligns the ML pick with what the UI claims.
      const calibratedMargin =
        mp.calibratedHomeMargin != null
          ? mp.calibratedHomeMargin
          : mp.predictedHomeMargin;
      const modelHomeProb =
        mp.calibratedHomeMargin != null
          ? spreadToWinProb(calibratedMargin)
          : mp.predictedHomeWinProb;
      const probEdge = modelHomeProb - bookImpliedHomeProb;
      if (Math.abs(probEdge) >= MONEYLINE_PROB_EDGE) {
        const side: "home" | "away" = probEdge > 0 ? "home" : "away";
        const modelChosenProb =
          side === "home" ? modelHomeProb : 1 - modelHomeProb;
        const bookChosenProb =
          side === "home" ? bookImpliedHomeProb : 1 - bookImpliedHomeProb;
        gameBets.push({
          gameId: game.id,
          gameLabel: label,
          gameDate: game.date.toISOString(),
          market: "moneyline",
          side,
          bookLine: bookChosenProb,
          bookSource: mp.bookSpreadBook ?? "implied",
          modelValue: modelChosenProb,
          edge: probEdge,
          score: Math.abs(probEdge) / MONEYLINE_PROB_EDGE,
          rationale: `Model gives ${side === "home" ? game.homeTeam.abbreviation : game.awayTeam.abbreviation} ${(modelChosenProb * 100).toFixed(0)}% win prob vs spread-implied ${(bookChosenProb * 100).toFixed(0)}%`,
        });
      }
    }
  }
  gameBets.sort((a, b) => b.score - a.score);

  return {
    data: bets.slice(0, 25),
    totalQualifying: bets.length,
    gameBets: gameBets.slice(0, 10),
    totalQualifyingGames: gameBets.length,
  };
}
