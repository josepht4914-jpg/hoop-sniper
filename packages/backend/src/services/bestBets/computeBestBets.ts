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
import { forecastMatchesTip, identifiedBook, marketPair, savedVersion, verifiedPropQuote } from "../analytics/marketPair";
import type { StatProjection } from "../analytics/matchupAnalyzer";
import { SOURCE_TIER, type SourceTier } from "../consensus/expertConsensus";
import { getSourceWeights } from "../consensus/expertSourceAccuracy";
import { filterClosedPlayoffSeries } from "../playoffSeries";

// Persist the source forecast's clock and version on each pick. An old
// daily snapshot may lack these fields or contain a mix of versions.
interface ForecastSource {
  generatedAt?: string;
  projectionVersion?: string;
  observedAt?: string;
}

export interface BestBet extends ForecastSource {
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

export interface BestGameBet extends ForecastSource {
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
// Spread: ≥2.5 pts.
const TOTAL_EDGE = 3;
const SPREAD_EDGE = 2.5;

// This is a ranking guard, not a probability estimate. Current projections
// report how much variability widened each side of the range. Use 1.5 stat
// units as a conservative screen, without subtracting it from the midpoint.
function hasStrongTierRisk(prop: Record<string, unknown>) {
  const risk = prop.risk as StatProjection["risk"];
  const screen = 1.5 - 1e-9; // Decimal range calculations can round 1.5 down by one ulp.
  if (risk?.injuryReturn || (risk?.blowoutReduction ?? 0) >= screen ||
      (risk?.variabilityWidening ?? 0) >= screen) return true;
  if (risk || !Array.isArray(prop.factors)) return false;
  // Older forecasts only preserved display labels, including prefixed PRA
  // factors and the component breakdown inside a combined minutes cap.
  return prop.factors.some(f => {
    if (typeof f?.label !== "string") return false;
    const label = f.label.replace(/^(?:Points|Rebounds|Assists)\s*·\s*/, "");
    const minutes = label.startsWith("Minutes cap") && typeof f.detail === "string";
    if (label.startsWith("Returning from injury") || (minutes && f.detail.includes("Return ramp"))) return true;
    return typeof f.delta === "number" && Math.abs(f.delta) >= screen &&
      (label === "Blowout risk" || label === "Blowout risk (favored)" ||
       label === "Inconsistency penalty" || (minutes && f.detail.includes("Blowout truncation")));
  });
}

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
  const parts = fmt.formatToParts(now);
  const value = (type: string) => Number(parts.find(p => p.type === type)?.value);
  const day = Date.UTC(value("year"), value("month") - 1, value("day"));
  // 06:00 UTC is 00:00 or 01:00 in Chicago, before either offset change.
  const midnight = (d: number) => new Date(d - ctOffsetMinutes(new Date(d + 6 * 3_600_000)) * 60_000);
  return { dayStart: midnight(day), dayEnd: midnight(day + 86_400_000) };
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

export async function computeBestBets(
  prisma: PrismaClient, now = new Date(), archivedTips?: ReadonlyMap<string, number>,
): Promise<BestBetsResult> {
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
      matchupAnalyses: { take: 1, select: { generatedAt: true, playerProjections: true, modelProjection: true } },
    },
  });
  // Drop "if necessary" Game-N placeholders for series that are
  // already 4-0/4-1/4-2 closed. Without this, MIN@DEN's Game 7
  // placeholder (after MIN swept the series) and ATL@NYK's Game 7
  // (NYK won) would surface in tonight's best-bets list even though
  // the games will never be played.
  const upcoming = (await filterClosedPlayoffSeries(prisma, rawUpcoming, now))
    .filter(g => {
      const priorTip = archivedTips?.get(g.id);
      if (priorTip != null) {
        // Keep the old evidence in the snapshot. A fresh report must
        // explicitly identify the replacement tip, even on legacy data.
        const report = g.matchupAnalyses[0];
        const summary = report?.modelProjection;
        if (g.date <= now || !report || +report.generatedAt <= priorTip ||
            !summary || typeof summary !== "object" || !("issuedTip" in summary) ||
            summary.issuedTip !== g.date.toISOString()) return false;
      }
      return g.date <= now || (g.homeScore == null && g.awayScore == null);
    });
  if (!upcoming.length) {
    return { data: [], gameBets: [], totalQualifying: 0, totalQualifyingGames: 0 };
  }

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
    if (!game || ep.fetchedAt >= game.date || ep.fetchedAt > now ||
        +ep.fetchedAt <= (archivedTips?.get(game.id) ?? 0) ||
        (game.date > now && game.updatedAt > ep.fetchedAt)) continue;
    const key = JSON.stringify([ep.gameId, ep.playerId, ep.stat, ep.line, ep.source]);
    if (seen.has(key)) continue;
    seen.add(key);
    const cur = expertPicksByGameId.get(ep.gameId) ?? [];
    cur.push(ep);
    expertPicksByGameId.set(ep.gameId, cur);
  }

  // Dynamic source weights. Each source has a multiplier based on its
  // empirical hit rate, Bayesian-shrunk so cold-start sources start at
  // neutral 1.0 and only diverge as data accumulates.
  const weightCutoff = new Date(Math.min(+now, ...upcoming.map(g => +g.date)));
  const sourceWeights: Record<string, number> = expertPicksByGameId.size
    ? await getSourceWeights(prisma, weightCutoff) : {};
  const weightFor = (source: string): number => sourceWeights[source] ?? 1.0;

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
    if (!analysis || !(analysis.generatedAt <= now && analysis.generatedAt < game.date) ||
        !forecastMatchesTip(analysis, game, +now)) continue;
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
        const bl = verifiedPropQuote(sp.bookLine, +now, +game.date);
        if (!bl || mid == null || !Number.isFinite(mid) ||
            Date.parse(bl.capturedAt) <= (archivedTips?.get(game.id) ?? 0)) continue;
        const lineValue = bl.value;
        const edgeRaw = mid - lineValue;
        const absEdge = Math.abs(edgeRaw);
        const strongThreshold = STRONG_EDGE[stat];
        // The displayed decimal edge can land one binary ULP below a tier boundary.
        const edgeRatioForTier = absEdge / strongThreshold + 1e-12;
        if (edgeRatioForTier < 1) continue;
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
          edgeRatioForTier >= MODEL_ONLY_MODERATE_RATIO;
        if (!sharpFor && !expertConfirms && !crossConfirms && !modelOnlyEligible) {
          continue;
        }

        // QUALITY GATES — applied only to the STRONG tier classification.
        // A pick that fails these still qualifies as moderate/lean if
        // its edge ratio supports it, but won't be promoted to strong.
        const qualityPass = !hasStrongTierRisk(sp);

        const confirmationCount =
          (sharpFor ? 1 : 0) + (expertConfirms || crossConfirms ? 1 : 0);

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
        // A source may contribute to consensus or a tier-specific bonus, once.
        if (expertConfirms) score += Math.min(1.2, expertAgree * 0.4);
        if (!expertConfirms && crossHighSameW > 0) {
          score += Math.min(0.75, crossHighSameW * 0.25);
        }
        if (!expertConfirms && crossMedSameW > 0) {
          score += Math.min(0.45, crossMedSameW * 0.15);
        }
        if (!expertConfirms && crossConfirms && crossLowSame > crossLowOther) {
          score += Math.min(0.3, crossLowSameW * 0.1);
        }
        const rationaleParts: string[] = [];
        if (modelOnlyEligible && !sharpFor && !expertConfirms && !crossConfirms) {
          rationaleParts.push("⚠ unverified — model-only (no expert coverage for this game)");
        }
        if (sharpFor) rationaleParts.push("line moved with the pick");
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
        if (!expertConfirms && crossConfirms && crossLowSame > 0) {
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
          generatedAt: analysis.generatedAt.toISOString(),
          projectionVersion: savedVersion(p.projectionVersion),
          observedAt: bl.capturedAt,
          gameLabel: `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`,
          gameDate: game.date.toISOString(),
          playerId,
          playerName,
          headshotUrl,
          teamAbbr,
          stat,
          side,
          bookLine: lineValue,
          bookSource: bl.book,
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

  // MatchupPrediction stores genuine spreads and totals. Without a captured
  // moneyline, a spread-derived probability is not a sportsbook quote.
  const gameBets: BestGameBet[] = [];
  const predictions = await prisma.matchupPrediction.findMany({
    where: {
      gameId: { in: upcoming.map((g) => g.id) },
    },
  });
  for (const mp of predictions) {
    const game = gameById.get(mp.gameId);
    if (!game) continue;
    const pair = marketPair(mp, game.matchupAnalyses[0], game.date, now, game.updatedAt);
    if (!pair) continue;
    const priorTip = archivedTips?.get(game.id);
    if (priorTip != null && (Date.parse(pair.observedAt) <= priorTip ||
        pair.generatedAt !== game.matchupAnalyses[0]?.generatedAt.toISOString())) continue;
    const label = `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`;
    if (pair.total != null && pair.total > 0 && identifiedBook(pair.totalBook)) {
      const edge = pair.projectedTotal - pair.total;
      if (Number.isFinite(edge) && Math.abs(edge) >= TOTAL_EDGE) {
        const side: "over" | "under" = edge > 0 ? "over" : "under";
        gameBets.push({
          gameId: game.id,
          gameLabel: label,
          gameDate: game.date.toISOString(),
          market: "total",
          generatedAt: pair.generatedAt,
          projectionVersion: pair.projectionVersion,
          side,
          bookLine: pair.total,
          bookSource: pair.totalBook,
          observedAt: pair.observedAt,
          modelValue: pair.projectedTotal,
          edge,
          score: Math.abs(edge) / TOTAL_EDGE,
          rationale: `Model expects ${pair.projectedTotal.toFixed(1)}, book line ${pair.total.toFixed(1)} — ${Math.abs(edge).toFixed(1)} pts ${side === "over" ? "above" : "below"} the line`,
        });
      }
    }
    if (pair.homeSpread != null && identifiedBook(pair.spreadBook)) {
      const modelHomeMargin = pair.margin;
      const bookHomeMargin = -pair.homeSpread;
      const edge = modelHomeMargin - bookHomeMargin;
      if (Number.isFinite(edge) && Math.abs(edge) >= SPREAD_EDGE) {
        const side: "home" | "away" = edge > 0 ? "home" : "away";
        gameBets.push({
          gameId: game.id,
          gameLabel: label,
          gameDate: game.date.toISOString(),
          market: "spread",
          generatedAt: pair.generatedAt,
          projectionVersion: pair.projectionVersion,
          side,
          bookLine: pair.homeSpread,
          bookSource: pair.spreadBook,
          observedAt: pair.observedAt,
          modelValue: modelHomeMargin,
          edge,
          score: Math.abs(edge) / SPREAD_EDGE,
          rationale: `Model expects home ${modelHomeMargin >= 0 ? "+" : ""}${modelHomeMargin.toFixed(1)} margin, book spread ${pair.homeSpread.toFixed(1)} — model picks ${side === "home" ? game.homeTeam.abbreviation : game.awayTeam.abbreviation} to cover by ${Math.abs(edge).toFixed(1)}`,
        });
      }
    }
  }
  gameBets.sort((a, b) => b.score - a.score);

  // Rank today's upcoming picks separately so an early tip does not
  // consume a slot that belongs to a still-open game.
  function ranked<T extends {gameDate: string}>(rows: T[], limit: number) {
    return [
      ...rows.filter(row => Date.parse(row.gameDate) > +now).slice(0, limit),
      ...rows.filter(row => Date.parse(row.gameDate) <= +now).slice(0, limit),
    ];
  }
  return {
    data: ranked(bets, 25),
    totalQualifying: bets.length,
    gameBets: ranked(gameBets, 10),
    totalQualifyingGames: gameBets.length,
  };
}
