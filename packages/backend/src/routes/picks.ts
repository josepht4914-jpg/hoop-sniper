// Per-pick on-demand routes — currently a single "analysis" endpoint
// powering the expandable dropdown on the Today's Best Bets page. We
// generate the long-form paragraph analysis (same writer used in the
// daily digest email) lazily, and return the per-source expert picks
// alongside it so the UI can show "where the articles agree or
// disagree" without a second roundtrip.
//
// Caching: the analysis call is the expensive part (Gemini/Claude
// API). We cache by (gameId, playerId, stat, side) with a 12-hour TTL
// — long enough to survive a slate's worth of clicks but short enough
// to refresh after each daily ingest.
//
// Pre-warm: the same builder is exported as `buildAnalysisEntry` so
// the matchup-analysis pipeline can pre-generate analyses for the top
// edges in each game right after a game's matchupAnalysis is upserted.
// That way when the user clicks the "Analysis" dropdown the response
// is already in cache and renders instantly instead of waiting on a
// 4-8 second Gemini/Claude round-trip.

import { FastifyInstance } from "fastify";
import prisma from "../db";
import { priorFinals } from "../services/analytics/scoreEligibility";
import { forecastMatchesTip, savedVersion, verifiedPropQuote } from "../services/analytics/marketPair";
import { generateLongFormAnalysis } from "../services/ai/longFormAnalysis";
import type { SelectedPick } from "../services/ai/pickTypes";

type StatKey = "points" | "rebounds" | "assists" | "threes" | "pra";
type SideKey = "over" | "under";

const STAT_LABEL: Record<StatKey, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

interface CacheEntry {
  source?: {
    gameDate: string; generatedAt: string; observedAt: string; projectionVersion?: string;
    bookLine: number; bookSource: string; modelLow: number; modelMid: number; modelHigh: number;
  };
  analysis: string;
  provider: string;
  experts: ExpertEntry[];
  relatedExperts: RelatedExpertEntry[];
  expiresAt: number;
}
interface ExpertEntry {
  source: string;
  side: "over" | "under" | "unknown";
  rationale: string | null;
  url: string | null;
  agrees: boolean; // whether this source's side matches the pick's side
  capturedAt: string;
}
// Cross-stat coverage: same player, different stat. Surfaced as
// context only — does NOT count toward the agree/fade tally because
// it's literally a different bet (e.g. expert took Cade UNDER assists
// while the model picked UNDER PRA — they're related-but-not-the-same).
interface RelatedExpertEntry {
  source: string;
  stat: StatKey;
  side: "over" | "under" | "unknown";
  line: number | null;
  rationale: string | null;
  url: string | null;
  capturedAt: string;
}

const TTL_MS = 12 * 60 * 60 * 1000;
// Recheck expert picks and line movement frequently. Persisted prose can
// outlive the memory entry only while its projection and line are current.
const MEMORY_TTL_MS = 60_000;
const FALLBACK_TTL_MS = 30_000;
const cache = new Map<string, CacheEntry>();

function cacheKey(
  gameId: string,
  playerId: string,
  stat: string,
  side: string,
): string {
  return JSON.stringify([gameId, playerId, stat, side]);
}

// Per-pick edge thresholds for the prewarm fan-out. Higher than
// `/best-bets/diag` thresholds because Gemini's free tier is capped
// at 20 requests/day on gemini-2.5-flash-lite — fanning out 8 picks
// × 6 games would exhaust the quota on the first slate refresh of
// the day, which is exactly what happened in production. We only
// prewarm the very strongest edges (where the user is most likely to
// click), and let the rest lazy-generate on first click.
const PREWARM_EDGE_FLOOR: Record<StatKey, number> = {
  points: 4.0,
  rebounds: 1.6,
  assists: 1.6,
  threes: 0.9,
  pra: 4.5,
};
// 3 picks × 6 games = 18 calls/slate refresh, comfortably under the
// 20-rpd free-tier ceiling. If the user upgrades to a paid Gemini
// tier or adds Anthropic credits, this can be bumped back to 8.
const PREWARM_MAX_PER_GAME = 3;
// Inter-call delay enforced GLOBALLY by the prewarm mutex below.
// Gemini free tier is 15 RPM, so 5s between calls = 12 RPM safely
// under cap. Critical: this is a process-wide gap, not per-game,
// because games.ts fires prewarm with `void` (fire-and-forget) and
// can have multiple games' prewarms in flight simultaneously.
// Without the global mutex two concurrent game prewarms would burn
// the rate limit at 24 RPM.
const PREWARM_INTER_CALL_MS = 5000;

// Process-wide serialization for AI-prewarm calls. Every prewarm
// pick goes through `acquirePrewarmSlot()` which awaits the previous
// slot release + 5s wait, so if 6 games are simultaneously prewarming
// their picks fan out at exactly 12 RPM total instead of 6 × 12 = 72.
// Lazy-loaded promise chain — first call returns immediately, each
// subsequent call awaits the prior one's release timer.
let prewarmTail: Promise<void> = Promise.resolve();
async function acquirePrewarmSlot(): Promise<void> {
  const myWait = prewarmTail;
  let release: () => void = () => {};
  const next = new Promise<void>((res) => {
    release = res;
  });
  prewarmTail = myWait.then(() => next);
  await myWait;
  // Schedule the release after the inter-call gap so the NEXT slot
  // doesn't acquire until the rate-limit window has elapsed.
  setTimeout(release, PREWARM_INTER_CALL_MS);
}

// Try to read a non-expired cache entry for a pick. Returns undefined
// when the pick has never been analyzed or the entry has aged out.
function readFreshCache(
  gameId: string,
  playerId: string,
  stat: StatKey,
  side: SideKey,
): CacheEntry | undefined {
  const entry = cache.get(cacheKey(gameId, playerId, stat, side));
  if (entry && entry.expiresAt > Date.now()) return entry;
  if (entry) cache.delete(cacheKey(gameId, playerId, stat, side));
  return undefined;
}

// Build the full CacheEntry for a single pick: pulls the cached
// matchup analysis, locates the player's projection, computes the
// recent-form snapshot, calls generateLongFormAnalysis, attaches the
// expert pick agree/fade payload, and stores the result in the
// module-level cache map. Returns either { ok: true, entry } or
// { ok: false, error } so the caller can decide how to surface the
// failure (HTTP 404 vs prewarm-skip).
//
// `force: true` skips the cache lookup and regenerates from scratch —
// used when prewarming after a fresh matchupAnalysis upsert so the
// dropdown text reflects the new projection numbers.
const inFlight = new Map<string, ReturnType<typeof loadAnalysis>>();
export async function buildAnalysisEntry(
  gameId: string,
  playerId: string,
  stat: StatKey,
  side: SideKey,
  opts: { force?: boolean } = {},
) {
  const key = cacheKey(gameId, playerId, stat, side);
  const pending = inFlight.get(key);
  if (pending) {
    if (!opts.force) return pending;
    // A projection changed while the previous write was in flight. Serialize
    // the refresh so an older response cannot overwrite the new one.
    await pending.catch(() => undefined);
    const refresh = inFlight.get(key);
    if (refresh && refresh !== pending) return refresh;
  }
  if (opts.force) cache.delete(key);
  const task = loadAnalysis(gameId, playerId, stat, side, opts);
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

async function loadAnalysis(
  gameId: string,
  playerId: string,
  stat: StatKey,
  side: SideKey,
  opts: { force?: boolean } = {},
): Promise<
  | { ok: true; entry: CacheEntry; cached: boolean }
  | { ok: false; error: string }
> {
  if (!opts.force) {
    const fresh = readFreshCache(gameId, playerId, stat, side);
    if (fresh) return { ok: true, entry: fresh, cached: true };
  }

  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: {
      date: true, updatedAt: true, homeScore: true, awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: { take: 1, select: { generatedAt: true, playerProjections: true, modelProjection: true } },
    },
  });
  if (!game) return { ok: false, error: "game not found" };

  const analysisRow = game.matchupAnalyses[0];
  const asOf = Date.now();
  if (!analysisRow || !(+analysisRow.generatedAt <= asOf && analysisRow.generatedAt < game.date) ||
      !forecastMatchesTip(analysisRow, game, asOf)) {
    return {
      ok: false,
      error: "no analysis for this game (refresh the matchup page first)",
    };
  }
  const players =
    (analysisRow.playerProjections as unknown as Array<Record<string, unknown>>) ??
    [];
  const player = Array.isArray(players) && players.find(p => p?.playerId === playerId);
  if (!player) return { ok: false, error: "player not in matchup" };

  const projections =
    (player.projections as Array<Record<string, unknown>> | undefined) ?? [];
  const proj = Array.isArray(projections) && projections.find(p => p?.stat === stat);
  if (!proj) return { ok: false, error: "stat not projected for this player" };

  // Validate the original evidence before looking up a paid explanation,
  // loading logs, calling the provider or persisting any text.
  const tip = game.date.getTime();
  const quote = verifiedPropQuote(proj.bookLine, asOf, tip);
  if (!quote) return { ok: false, error: "No verified pregame line available" };
  const bookLine = quote.value;

  const playerName = String(player.name ?? "Player");
  const teamAbbr = String(player.teamAbbr ?? "");
  const headshotUrl = (player.headshotUrl as string | null) ?? null;
  const matchup = `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`;

  const { mid: modelMid, low: modelLow, high: modelHigh } = proj;
  if (typeof modelMid !== "number" || typeof modelLow !== "number" || typeof modelHigh !== "number" ||
      modelLow < 0 || modelLow > modelMid || modelMid > modelHigh) {
    return { ok: false, error: "Invalid projection range" };
  }
  const edge = side === "over" ? modelMid - bookLine : bookLine - modelMid;
  if (![modelMid, modelLow, modelHigh, bookLine].every(Number.isFinite) || edge <= 0) {
    return { ok: false, error: "This projection no longer supports that side. Refresh the board." };
  }
  const edgeMagnitude = Math.abs(edge);
  const strengthTier: "strong" | "moderate" | "lean" =
    edgeMagnitude >= 4 ? "strong" : edgeMagnitude >= 2 ? "moderate" : "lean";
  const factors =
    (proj.factors as Array<{ label: string; delta: number; detail: string }> | undefined) ??
    [];

  const sourceTime = Math.max(+analysisRow.generatedAt, Date.parse(quote.capturedAt));
  const tipped = Date.now() >= tip || game.homeScore != null || game.awayScore != null;
  const stored = !opts.force || tipped
    ? await prisma.pickAnalysis.findUnique({
        where: { gameId_playerId_stat_side: { gameId, playerId, stat, side } },
        select: { generatedAt: true, provider: true, analysis: true },
      }).catch(() => null)
    : null;
  const usedCache = !!(stored && stored.analysis && (stored.provider === "gemini" || stored.provider === "claude")
    && +stored.generatedAt >= sourceTime && +stored.generatedAt <= Date.now() && +stored.generatedAt < tip
    && (tipped || Date.now() - +stored.generatedAt < TTL_MS));
  let analysisText = usedCache ? stored!.analysis : "";
  let analysisProvider = usedCache ? stored!.provider! : "fallback";
  if (!usedCache && tipped) {
    // A historical snapshot can be displayed, but cannot be explained
    // with information collected after the fact.
    analysisText = `Pregame projection for ${playerName}: ${modelMid.toFixed(1)} ${STAT_LABEL[stat]} against a line of ${bookLine}. No pregame write-up was saved.`;
  }
  if (!analysisText) {
    // Stamp the input snapshot, so a newer projection or book capture
    // arriving during generation invalidates the result on subsequent reads.
    const generatedAt = new Date();
    // recentGames + last-N: derive from PlayerGameLog directly (simpler
    // than re-extracting from the projection blob).
    const logs = await prisma.playerGameLog.findMany({
      where: {
        playerId,
        minutes: { gt: 0 },
        game: priorFinals(new Date(Math.min(asOf, tip))),
      },
      orderBy: { game: { date: "desc" } },
      take: 10,
      select: {
        points: true,
        rebounds: true,
        assists: true,
        threesMade: true,
        game: {
          select: {
            date: true,
            homeTeam: { select: { abbreviation: true } },
            awayTeam: { select: { abbreviation: true } },
          },
        },
      },
    });
    const valueOf = (l: (typeof logs)[number]): number => {
      if (stat === "points") return l.points;
      if (stat === "rebounds") return l.rebounds;
      if (stat === "assists") return l.assists;
      if (stat === "threes") return l.threesMade;
      return l.points + l.rebounds + l.assists; // pra
    };
    const recentGames = logs.map((l) => ({
      value: valueOf(l),
      label: l.game.homeTeam.abbreviation === teamAbbr ? `vs ${l.game.awayTeam.abbreviation}` :
        l.game.awayTeam.abbreviation === teamAbbr ? `vs ${l.game.homeTeam.abbreviation}` : "prior team",
    }));
    const avg = (n: number): number | null => {
      if (logs.length < n) return null;
      const slice = logs.slice(0, n);
      return slice.reduce((a, b) => a + valueOf(b), 0) / slice.length;
    };

    const pickPayload: SelectedPick = {
      gameId,
      gameDate: game.date,
      matchup,
      homeTeamAbbr: game.homeTeam.abbreviation,
      awayTeamAbbr: game.awayTeam.abbreviation,
      player: {
        id: playerId,
        name: playerName,
        teamAbbr,
        headshotUrl,
      },
      stat,
      statLabel: STAT_LABEL[stat],
      bookLine,
      bookSource: (proj.bookLine as { book: string } | undefined)?.book ?? "—",
      modelMid,
      modelLow,
      modelHigh,
      side,
      edge,
      edgeMagnitude,
      strengthTier,
      factors,
      last10: avg(10),
      last5: avg(5),
      last3: avg(3),
      recentGames,
    };

    if (Date.now() >= tip) {
      return { ok: false, error: "Game started before analysis. No pregame write-up was generated." };
    }
    try {
      const result = await generateLongFormAnalysis(pickPayload);
      analysisText = result.text;
      analysisProvider = result.provider;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[picks/analysis] generation failed:", (err as Error).message);
      analysisText = `${playerName} ${side.toUpperCase()} ${bookLine.toFixed(1)} ${STAT_LABEL[stat]} — model projects ${modelMid.toFixed(1)} (range ${modelLow.toFixed(1)}–${modelHigh.toFixed(1)}).`;
      analysisProvider = "fallback";
    }
    // Persist the freshly generated analysis. Skip persistence for
    // the bare-bones template fallback — that fires when both AI
    // providers errored, and we don't want to lock in a one-line
    // placeholder forever. The short in-memory TTL on fallbacks
    // handles retry once providers are healthy.
    if (Date.now() >= tip) {
      return { ok: false, error: "Game started during analysis. No pregame write-up was saved." };
    }
    if (analysisProvider !== "fallback" && analysisProvider !== "template") {
      await prisma.pickAnalysis
        .upsert({
          where: {
            gameId_playerId_stat_side: { gameId, playerId, stat, side },
          },
          create: {
            gameId,
            playerId,
            stat,
            side,
            analysis: analysisText,
            provider: analysisProvider,
            generatedAt,
          },
          update: {
            analysis: analysisText,
            provider: analysisProvider,
            generatedAt,
          },
        })
        .catch((err: unknown) => {
          // Failure to persist is non-fatal — the request still
          // succeeds, we just don't get the cache benefit on next
          // call. Log so we can debug.
          // eslint-disable-next-line no-console
          console.warn(
            "[picks/analysis] persist failed:",
            (err as Error).message,
          );
        });
    }
  }

  // Pull expert picks for this player+game so the UI can render the
  // agree/disagree breakdown with each source's rationale.
  const expertPicks = await prisma.expertPick.findMany({
    where: { gameId, playerId, side: { in: ["over", "under"] }, fetchedAt: { lt: game.date, lte: new Date(), ...(!tipped ? { gte: game.updatedAt } : {}) } },
    orderBy: { fetchedAt: "desc" },
    select: {
      source: true,
      side: true,
      line: true,
      rationale: true,
      sourceUrl: true,
      fetchedAt: true,
      stat: true,
    },
  });
  // Same-stat experts — these directly agree/fade the model's pick
  // and feed the agree/fade tally in the UI.
  const experts: ExpertEntry[] = expertPicks
    .filter((e) => e.stat === stat && e.line === bookLine)
    .filter((e, i, all) => all.findIndex(other => other.source === e.source) === i)
    .map((e) => ({
      source: e.source,
      side: (e.side as "over" | "under" | null) ?? "unknown",
      rationale: e.rationale,
      url: e.sourceUrl,
      agrees: e.side === side,
      capturedAt: e.fetchedAt.toISOString(),
    }));

  // Cross-stat experts — same player but different stat. NOT counted
  // as agree/fade (different bet entirely) but surfaced under a
  // separate "Same player, other stats" heading so the user can see
  // that experts ARE writing about this player tonight, just on
  // other markets. Helps when no expert covered the exact (player,
  // stat) combo the model picked but several covered the player.
  const relatedExperts: RelatedExpertEntry[] = expertPicks
    .filter((e) => e.stat && e.stat !== stat)
    .map((e) => ({
      source: e.source,
      stat: e.stat as StatKey,
      side: (e.side as "over" | "under" | null) ?? "unknown",
      line: e.line,
      rationale: e.rationale,
      url: e.sourceUrl,
      capturedAt: e.fetchedAt.toISOString(),
    }));

  const ttl = analysisProvider === "fallback" || analysisProvider === "template"
    ? FALLBACK_TTL_MS : MEMORY_TTL_MS;
  if (cache.size >= 512) cache.delete(cache.keys().next().value!);
  // Keep provenance inside the cached entry. Looking up a new quote
  // when returning cached text would relabel the old explanation.
  const entry: CacheEntry = {
    source: {
      gameDate: game.date.toISOString(), generatedAt: analysisRow.generatedAt.toISOString(),
      observedAt: quote.capturedAt, projectionVersion: savedVersion(player.projectionVersion),
      bookSource: quote.book, bookLine, modelLow, modelMid, modelHigh,
    },
    analysis: analysisText,
    experts,
    relatedExperts,
    provider: analysisProvider,
    expiresAt: tipped ? Date.now() + ttl : Math.min(Date.now() + ttl, tip),
  };
  cache.set(cacheKey(gameId, playerId, stat, side), entry);
  return { ok: true, entry, cached: usedCache };
}

// Pre-warm every meaningful pick on a single game. Walks the saved
// matchupAnalysis row, picks every (player, stat, side) where the
// edge clears PREWARM_EDGE_FLOOR, and runs buildAnalysisEntry for each
// in serial (so we don't fan out N concurrent Gemini calls per game).
//
// Concurrency note: the caller (games.ts prewarmMatchupAnalyses) runs
// at most PREWARM_CONCURRENCY=2 games at a time, so this serial inner
// loop bounds total in-flight Gemini calls to 2. A typical 6-game
// slate completes in ~60-90s end-to-end with the existing provider
// chain (Gemini ≈ 4s/pick).
//
// Force: pass `force: true` after a matchupAnalysis re-upsert so we
// regenerate text against the new projection numbers.
export async function prewarmGameAnalysisCache(
  gameId: string,
  opts: { force?: boolean } = {},
): Promise<{ scanned: number; warmed: number; skipped: number }> {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: {
      id: true,
      matchupAnalyses: {
        take: 1,
        orderBy: { generatedAt: "desc" },
        select: { playerProjections: true },
      },
    },
  });
  if (!game || game.matchupAnalyses.length === 0) {
    return { scanned: 0, warmed: 0, skipped: 0 };
  }

  // Build the candidate (player, stat, side, |edge|) list, then keep
  // only the top PREWARM_MAX_PER_GAME by edge magnitude. Without this
  // cap a 12-player roster × 5 stats × 2 sides = 120 picks per game,
  // most of them with no edge — wasteful prewarm budget.
  type Candidate = {
    playerId: string;
    stat: StatKey;
    side: SideKey;
    edgeMag: number;
  };
  const candidates: Candidate[] = [];

  const players = Array.isArray(game.matchupAnalyses[0].playerProjections)
    ? (game.matchupAnalyses[0].playerProjections as Array<Record<string, unknown>>)
    : [];
  for (const p of players) {
    const playerId = typeof p.playerId === "string" ? p.playerId : null;
    if (!playerId) continue;
    const projList = Array.isArray(p.projections)
      ? (p.projections as Array<Record<string, unknown>>)
      : [];
    for (const sp of projList) {
      const stat = typeof sp.stat === "string" ? (sp.stat as StatKey) : null;
      if (!stat || !PREWARM_EDGE_FLOOR[stat]) continue;
      const mid = typeof sp.mid === "number" ? sp.mid : null;
      const bl = sp.bookLine as { value?: unknown } | null | undefined;
      if (!bl || typeof bl.value !== "number" || mid == null) continue;
      const edge = mid - bl.value;
      const edgeMag = Math.abs(edge);
      if (edgeMag < PREWARM_EDGE_FLOOR[stat]) continue;
      const side: SideKey = edge > 0 ? "over" : "under";
      candidates.push({ playerId, stat, side, edgeMag });
    }
  }

  // Keep top N by edge magnitude.
  candidates.sort((a, b) => b.edgeMag - a.edgeMag);
  const top = candidates.slice(0, PREWARM_MAX_PER_GAME);

  let warmed = 0;
  let skipped = 0;
  for (const c of top) {
    // Skip if already-fresh and not forced — this protects against
    // redundant work when the upcoming endpoint re-fires prewarm
    // multiple times in the same minute.
    if (!opts.force && readFreshCache(gameId, c.playerId, c.stat, c.side)) {
      skipped++;
      continue;
    }
    // Acquire the global rate-limit slot BEFORE the AI call so even
    // if 6 games' prewarms are firing concurrently (games.ts fans
    // them out fire-and-forget), all calls serialize through one
    // 12-RPM queue.
    await acquirePrewarmSlot();
    try {
      const r = await buildAnalysisEntry(gameId, c.playerId, c.stat, c.side, {
        force: opts.force,
      });
      if (r.ok) warmed++;
      else skipped++;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(
        `[prewarm-analysis] ${gameId}/${c.playerId}/${c.stat}/${c.side} failed:`,
        (e as Error).message,
      );
      skipped++;
    }
  }
  return { scanned: candidates.length, warmed, skipped };
}

export async function picksRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/picks/analysis?gameId=&playerId=&stat=&side=
  // Returns { analysis: string, experts: ExpertEntry[], cached: bool }
  //
  // Public and rate-limited by IP. Each generation can fire a
  // Gemini/Claude call (~4-8s + tokens billed). The per-pick TTL
  // cache absorbs repeat clicks, but a malicious user could rotate
  // gameId/playerId combos to force generations. 30 / minute / user
  // is more than enough for a real session (you'd be skimming about
  // every 2 seconds, which is faster than humans read prose) and
  // cuts off enumeration attacks dead.
  app.get<{
    Querystring: {
      gameId?: string;
      playerId?: string;
      stat?: StatKey;
      side?: SideKey;
    };
  }>("/analysis", {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: "1 minute",
        keyGenerator: (req: import("fastify").FastifyRequest) => req.ip,
      },
    },
  }, async (req, reply) => {
    const { gameId, playerId, stat, side } = req.query;
    if (!gameId || !playerId || !stat || !side) {
      reply.code(400);
      return { error: "missing gameId/playerId/stat/side" };
    }

    if (typeof gameId !== "string" || typeof playerId !== "string" ||
        typeof stat !== "string" || !Object.hasOwn(STAT_LABEL, stat) ||
        (side !== "over" && side !== "under")) {
      reply.code(400);
      return { error: "invalid gameId/playerId/stat/side" };
    }
    const result = await buildAnalysisEntry(gameId, playerId, stat, side);
    if (!result.ok) {
      // Map "not found" style errors to 404, leave anything else as 500.
      reply.code(404);
      return { error: result.error, message: result.error };
    }
    return {
      source: result.entry.source,
      analysis: result.entry.analysis,
      provider: result.entry.provider,
      experts: result.entry.experts,
      relatedExperts: result.entry.relatedExperts,
      cached: result.cached,
    };
  });
}
