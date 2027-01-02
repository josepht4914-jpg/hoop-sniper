import { FastifyInstance } from "fastify";
import { forecastMatchesTip, identifiedBook, marketPair, verifiedPropQuote } from "../services/analytics/marketPair";
import { requireAdminToken } from "../services/auth/adminToken";
import prisma from "../db";
import { ingestPlayerGameLogs } from "../services/ingest/nbaPlayerGameLogs";
import { getPlayerPropAccuracySummary, recordedPropLean } from "../services/analytics/playerPropCalibration";
import {
  fetchExpertConsensus,
  getRecentSourceHealth,
  getSourceHealthSummary,
} from "../services/consensus/expertConsensus";
import { isMissingTableError } from "../services/util/schemaErrors";
import { clearGameCaches } from "./games";
import { writeSnapshot } from "../services/bestBets/bestBetsSnapshot";

type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

interface SavedProp {
  leaning?: string | null;
  stat: StatKind;
  low: number;
  mid: number;
  high: number;
  bookLine?: { value: number; book: string; capturedAt: string } | null;
}

interface SelectedProp {
  dnp?: boolean;
  leaning: ReturnType<typeof recordedPropLean>;
  playerId: string;
  name: string;
  teamAbbr: string | null;
  stat: StatKind;
  low: number;
  mid: number;
  high: number;
  line: number;
  book: string;
}

function validProjection(stat: string, low: number, mid: number, high: number): stat is StatKind {
  return Object.prototype.hasOwnProperty.call(STAT_GRADING, stat) &&
    [low, mid, high].every(Number.isFinite) && low <= mid && mid <= high;
}

// The original forecast and its quote are one observation. The latest
// analysis may supply a name and team, or a missing market, but must
// never replace a locked forecast's midpoint, range or recommendation.
function selectPlayerProps(
  locked: SelectedProp[], analysis: unknown, tip: Date,
): SelectedProp[] {
  type SavedPlayer = { playerId: string; name: string; teamAbbr?: string; projections?: SavedProp[] };
  const selections = new Map<string, SelectedProp>();
  const metadata = new Map<string, SavedPlayer>();
  for (const p of (Array.isArray(analysis) ? analysis : []) as SavedPlayer[]) {
    if (!p?.playerId) continue;
    metadata.set(p.playerId, p);
    if (!Array.isArray(p.projections)) continue;
    for (const sp of p.projections) {
      const quote = verifiedPropQuote(sp?.bookLine, Date.now(), +tip);
      if (!quote || !validProjection(sp.stat, sp.low, sp.mid, sp.high)) continue;
      selections.set(p.playerId + "::" + sp.stat, {
        playerId: p.playerId, name: p.name, teamAbbr: p.teamAbbr ?? null, stat: sp.stat,
        low: sp.low, mid: sp.mid, high: sp.high, line: quote.value, book: quote.book,
        leaning: recordedPropLean(sp.leaning, sp.mid, quote.value),
      });
    }
  }
  for (const pick of locked) {
    const player = metadata.get(pick.playerId);
    selections.set(pick.playerId + "::" + pick.stat, {
      ...pick, name: player?.name ?? pick.name, teamAbbr: player?.teamAbbr ?? null,
    });
  }
  return [...selections.values()];
}

// Per-stat thresholds for the distance from the actual captured line.
const STAT_GRADING: Record<
  StatKind,
  { strong: number; moderate: number; tight: number; close: number; label: string }
> = {
  points: { strong: 2, moderate: 1, tight: 3, close: 6, label: "PTS" },
  rebounds: { strong: 1, moderate: 0.5, tight: 2, close: 4, label: "REB" },
  assists: { strong: 1, moderate: 0.5, tight: 2, close: 3.5, label: "AST" },
  threes: { strong: 0.6, moderate: 0.3, tight: 1, close: 2, label: "3PM" },
  pra: { strong: 2.5, moderate: 1.5, tight: 4, close: 8, label: "PRA" },
};

function actualForStat(
  stat: StatKind,
  log: { points: number; rebounds: number; assists: number; threesMade: number },
): number {
  switch (stat) {
    case "points": return log.points;
    case "rebounds": return log.rebounds;
    case "assists": return log.assists;
    case "threes": return log.threesMade;
    case "pra": return log.points + log.rebounds + log.assists;
  }
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  // Auth (July 2026): the site is free and account-less, so admin
  // routes gate on the shared ADMIN_TOKEN secret sent via the
  // x-admin-token header. Fail-closed: 503 when the env var is unset.
  app.addHook("preHandler", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!(await requireAdminToken(req, reply))) return;
  });

  // GET /api/admin/prop-accuracy — rolling player-prop calibration
  // summary. Reads PlayerPropPrediction rows reconciled in the last
  // `lookbackDays` (default 60), groups by stat and by factor, and
  // returns hit rates + biases. The admin tab uses this to show the
  // operator which stats / factors are calibrated and which need
  // attention. Cold-start (zero reconciled rows) returns empty arrays
  // — that's the expected state until a few games have finished and
  // the cron has populated actuals.
  app.get("/prop-accuracy", async (request) => {
    const { lookbackDays } = request.query as { lookbackDays?: string };
    const days = Math.min(Math.max(parseInt(lookbackDays ?? "60", 10) || 60, 7), 365);
    const summary = await getPlayerPropAccuracySummary(prisma, { lookbackDays: days });
    return { data: summary, meta: { lookbackDays: days } };
  });

  // --- Players CRUD ---
  app.get("/players", async (request) => {
    const { page = "1", limit = "50" } = request.query as { page?: string; limit?: string };
    const take = Math.min(parseInt(limit, 10) || 50, 200);
    const skip = (Math.max(parseInt(page, 10) || 1, 1) - 1) * take;
    const [data, total] = await Promise.all([
      prisma.player.findMany({ skip, take, include: { team: true }, orderBy: { lastName: "asc" } }),
      prisma.player.count(),
    ]);
    return { data, total };
  });

  app.post("/players", async (request) => {
    const body = request.body as {
      externalId: string;
      firstName: string;
      lastName: string;
      teamId?: string;
      position?: string;
      jersey?: number;
    };
    const player = await prisma.player.create({ data: body });
    return { data: player };
  });

  app.put<{ Params: { id: string } }>("/players/:id", async (request, reply) => {
    const { id } = request.params;
    const body = request.body as Partial<{
      firstName: string;
      lastName: string;
      teamId: string;
      position: string;
      jersey: number;
    }>;
    try {
      const player = await prisma.player.update({ where: { id }, data: body });
      return { data: player };
    } catch {
      return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
    }
  });

  app.delete<{ Params: { id: string } }>("/players/:id", async (request, reply) => {
    try {
      await prisma.player.delete({ where: { id: request.params.id } });
      return { success: true };
    } catch {
      return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
    }
  });

  // --- Teams CRUD ---
  app.get("/teams", async () => {
    const data = await prisma.team.findMany({ orderBy: { name: "asc" } });
    return { data, total: data.length };
  });

  app.post("/teams", async (request) => {
    const body = request.body as { externalId: string; name: string; abbreviation: string; conference?: string; division?: string };
    const team = await prisma.team.create({ data: body });
    return { data: team };
  });

  // --- Games CRUD ---
  app.get("/games", async (request) => {
    const { page = "1", limit = "50" } = request.query as { page?: string; limit?: string };
    const take = Math.min(parseInt(limit, 10) || 50, 200);
    const skip = (Math.max(parseInt(page, 10) || 1, 1) - 1) * take;
    const [data, total] = await Promise.all([
      prisma.game.findMany({ skip, take, include: { homeTeam: true, awayTeam: true }, orderBy: { date: "desc" } }),
      prisma.game.count(),
    ]);
    return { data, total };
  });

  app.post("/games", async (request) => {
    const body = request.body as {
      externalId: string;
      date: string;
      homeTeamId: string;
      awayTeamId: string;
      homeScore?: number;
      awayScore?: number;
      season?: string;
    };
    const game = await prisma.game.create({ data: { ...body, date: new Date(body.date) } });
    return { data: game };
  });

  // --- Recent Picks vs Results ---
  // GET /api/admin/results?days=7
  // Returns each completed game in the window with: model's predicted total
  // and margin, the actual final score, whether each pick "hit", and per-
  // player projections vs actual points scored. Used by the admin panel's
  // "Recent Picks" section to grade the model's accuracy.
  app.get("/results", async (request) => {
    const { days } = request.query as { days?: string };
    const windowDays = Math.min(Math.max(parseInt(days ?? "7", 10) || 7, 1), 60);
    const sinceWindow = new Date(Date.now() - windowDays * 86_400_000);
    // Anchor to the calibration reset date — same cutoff used by the
    // calibration loop. Pre-reset predictions used factor logic that
    // no longer fires (Closeout/Elimination/Production-scales-with-
    // minutes) or fires differently. We keep them in the database for
    // history but exclude from the displayed W/L + Total O/U counter
    // so the score reflects only the post-overhaul model.
    const RESET_DATE = new Date("2026-05-05T00:00:00Z");
    const since = sinceWindow > RESET_DATE ? sinceWindow : RESET_DATE;

    const games = await prisma.game.findMany({
      where: {
        date: { gte: since },
        homeScore: { not: null },
        awayScore: { not: null },
      },
      orderBy: { date: "desc" },
      include: {
        homeTeam: { select: { id: true, name: true, abbreviation: true } },
        awayTeam: { select: { id: true, name: true, abbreviation: true } },
        // Only what the grading below reads. predictions[0] feeds the
        // total/spread/moneyline rows; matchupAnalyses[0] contributes
        // playerProjections (the per-stat entries being graded) and
        // generatedAt (the pre-tipoff check that rejects drifted
        // in-game bookLines). Everything else on those rows — the
        // calibration context features, the four tendencies blobs —
        // is dead weight for this endpoint.
        predictions: {
          select: {
            predictedTotal: true,
            predictedHomeMargin: true,
            predictedAt: true,
            calibratedTotal: true,
            calibratedHomeMargin: true,
            bookTotal: true,
            bookTotalBook: true,
            bookCapturedAt: true,
            bookSpreadHome: true,
            bookSpreadBook: true,
          },
        },
        matchupAnalyses: {
          take: 1,
          orderBy: { generatedAt: "desc" },
          select: { playerProjections: true, modelProjection: true, generatedAt: true },
        },
      },
    });

    // Pre-load the relevant player game logs so we don't N+1.
    const gameIds = games.map((g) => g.id);
    const allLogs = await prisma.playerGameLog.findMany({
      where: { gameId: { in: gameIds } },
      select: {
        playerId: true,
        gameId: true,
        points: true,
        rebounds: true,
        assists: true,
        threesMade: true,
        minutes: true,
      },
    });
    const logByGamePlayer = new Map<string, (typeof allLogs)[number]>();
    for (const l of allLogs) logByGamePlayer.set(`${l.gameId}::${l.playerId}`, l);

    // Fetch only the original quoted bands, plus a display name in case
    // the analyzer has replaced or dropped the corresponding player.
    const gameTipoffById = new Map(games.map(g => [g.id, g.date]));
    const propPredictions = await prisma.playerPropPrediction.findMany({
      where: { gameId: { in: gameIds }, bookLine: { gt: 0 } },
      select: {
        gameId: true, playerId: true, stat: true, bookLine: true, bookLineSource: true,
        predictedAt: true, predictedLow: true, predictedMid: true, predictedHigh: true, leaning: true, dnp: true, reconciledAt: true,
        player: { select: { firstName: true, lastName: true } },
      },
    });
    const lockedByGame = new Map<string, SelectedProp[]>();
    for (const p of propPredictions) {
      const tip = gameTipoffById.get(p.gameId);
      if (!tip || p.leaning === "void" || !(p.predictedAt < tip) || !identifiedBook(p.bookLineSource) || p.bookLine == null ||
          !Number.isFinite(p.bookLine) || p.bookLine <= 0 ||
          !validProjection(p.stat, p.predictedLow, p.predictedMid, p.predictedHigh)) continue;
      const rows = lockedByGame.get(p.gameId) ?? [];
      rows.push({
        playerId: p.playerId, stat: p.stat,
        name: [p.player.firstName, p.player.lastName].join(" ").trim(), teamAbbr: null,
        low: p.predictedLow, mid: p.predictedMid, high: p.predictedHigh,
        dnp: p.dnp === true && !!p.reconciledAt,
        line: p.bookLine, book: p.bookLineSource,
        leaning: recordedPropLean(p.leaning, p.predictedMid, p.bookLine),
      });
      lockedByGame.set(p.gameId, rows);
    }

    const asOf = new Date();
    const rows = games.filter(g => +g.date < +asOf && (g.homeScore ?? 0) > 0 &&
      (g.awayScore ?? 0) > 0 && g.homeScore !== g.awayScore).map((g) => {
      const homeScore = g.homeScore ?? 0;
      const awayScore = g.awayScore ?? 0;
      const actualTotal = homeScore + awayScore;
      const actualHomeMargin = homeScore - awayScore;
      const actualHomeWon = homeScore > awayScore;

      // A moved tip invalidates the accompanying legacy rows as well.
      // Those tables do not carry an independent issuedTip.
      const report = g.matchupAnalyses[0];
      const moved = report && !forecastMatchesTip(report, g, +asOf);
      const analysis = !moved && report && report.generatedAt < g.date ? report : undefined;
      const pred = moved ? undefined : g.predictions.find(p => p.predictedAt < g.date);
      const pair = pred && marketPair(pred, analysis, g.date, asOf);
      const totalRow = pair && identifiedBook(pair.totalBook) && pair.total != null &&
          Number.isFinite(pair.total) && pair.total > 0 && Number.isFinite(pair.projectedTotal)
        ? buildTotalRow(pair.projectedTotal, actualTotal, pair.total)
        : null;
      const margin = pair?.margin ?? pred?.calibratedHomeMargin ?? pred?.predictedHomeMargin;
      const spreadRow = margin != null && Number.isFinite(margin)
        ? buildSpreadRow(
            margin, actualHomeMargin, g.homeTeam.abbreviation, g.awayTeam.abbreviation,
            pair?.homeSpread, pair && identifiedBook(pair.spreadBook) ? pair.spreadBook : null,
          )
        : null;
      // The prediction table stores raw training probabilities. Grade only
      // the forecast actually displayed on the saved pregame matchup.
      const published = analysis?.modelProjection as { homeWinProb?: unknown } | null;
      const probability = published?.homeWinProb;
      const moneylineRow = pred && typeof probability === "number" &&
          probability >= 0 && probability <= 1 && probability !== 0.5
        ? buildMoneylineRow(
            probability,
            actualHomeWon,
            g.homeTeam.abbreviation,
            g.awayTeam.abbreviation,
          )
        : null;

      const players = selectPlayerProps(
        moved ? [] : lockedByGame.get(g.id) ?? [], analysis?.playerProjections, g.date,
      ).map(p => {
        const log = logByGamePlayer.get(g.id + "::" + p.playerId);
        const cfg = STAT_GRADING[p.stat];
        const edge = p.mid - p.line;
        const absEdge = Math.abs(edge);
        const lean = p.leaning;
        const base = {
          playerId: p.playerId, name: p.name, teamAbbr: p.teamAbbr,
          stat: p.stat, statLabel: cfg.label, modelLow: p.low, modelMid: p.mid,
          modelHigh: p.high, modelLeaning: lean, hadRealLine: true,
        };
        if (!log) return { ...base, actualPoints: null, hit: p.dnp ? "dnp" : null, gradedAgainstBaseline: null };
        const actual = actualForStat(p.stat, log);
        if (!(log.minutes > 0)) {
          return { ...base, actualPoints: actual, hit: "dnp", gradedAgainstBaseline: null };
        }
        const hit = actual > p.high ? "above" : actual < p.low ? "below" : "in_range";
        if (lean === "neutral" || !Number.isFinite(actual)) {
          return { ...base, actualPoints: actual, hit, gradedAgainstBaseline: null };
        }
        const result = actual === p.line ? "push" :
          (actual > p.line) === (lean === "over") ? "won" : "lost";
        const strength: "lean" | "moderate" | "strong" =
          absEdge >= cfg.strong ? "strong" : absEdge >= cfg.moderate ? "moderate" : "lean";
        return {
          ...base, actualPoints: actual, hit,
          gradedAgainstBaseline: {
            line: p.line, lean, result, strength, edge: round1(edge), lineSource: "book", lineBook: p.book,
          },
        };
      })
        // Sort by:
        //   1. Players the model actually picked (had a real lean)
        //   2. Within those, by strength: strong → moderate → lean
        //   3. Within strength, by absolute edge magnitude
        //   4. Everything else (no lean / DNP) at the bottom in API order
        .sort((a, b) => {
          const aHas = a.gradedAgainstBaseline != null ? 1 : 0;
          const bHas = b.gradedAgainstBaseline != null ? 1 : 0;
          if (aHas !== bHas) return bHas - aHas;
          if (a.gradedAgainstBaseline && b.gradedAgainstBaseline) {
            const tier = { strong: 3, moderate: 2, lean: 1 } as const;
            const ta = tier[a.gradedAgainstBaseline.strength];
            const tb = tier[b.gradedAgainstBaseline.strength];
            if (ta !== tb) return tb - ta;
            return Math.abs(b.gradedAgainstBaseline.edge) - Math.abs(a.gradedAgainstBaseline.edge);
          }
          return 0;
        });

      return {
        gameId: g.id,
        date: g.date,
        home: { abbreviation: g.homeTeam.abbreviation, name: g.homeTeam.name },
        away: { abbreviation: g.awayTeam.abbreviation, name: g.awayTeam.name },
        finalScore: { home: homeScore, away: awayScore, total: actualTotal },
        actuals: { actualTotal, actualHomeMargin, actualHomeWon },
        total: totalRow,
        spread: spreadRow,
        // Preserve the historical line for inspection without claiming
        // that a revised model made a pick when the line was available.
        unpairedSpread: !spreadRow?.ats && pred?.bookSpreadHome != null &&
          Number.isFinite(pred.bookSpreadHome) && identifiedBook(pred.bookSpreadBook)
          ? { line: pred.bookSpreadHome, book: pred.bookSpreadBook }
          : null,
        moneyline: moneylineRow,
        players,
        hadPrediction: !!pred,
      };
    });

    return { data: rows, windowDays };
  });

  // POST /api/admin/results/refresh — pull NBA.com player game logs for
  // the requested window so the results page has fresh actuals to grade
  // against. Defaults to the last 3 days.
  app.post("/results/refresh", async (request) => {
    const { days } = request.body as { days?: number } | null ?? {};
    const windowDays = Math.min(Math.max(days ?? 3, 1), 30);
    const dateFrom = new Date(Date.now() - windowDays * 86_400_000);
    const result = await ingestPlayerGameLogs({ dateFrom });
    return { data: result };
  });

  // POST /api/admin/expert-consensus/refresh — scrape public sources
  // (Reddit r/sportsbook, etc.), feed each match-relevant comment
  // through Claude to extract structured prop picks, and persist to
  // expert_picks. Either pass a single gameId to refresh that game, or
  // omit it to refresh all upcoming games in the next 24h.
  //
  // The result of THIS call doesn't affect the projection until the
  // next analyzeMatchup run — which reads expert_picks via
  // loadExpertAgreement(). Callers typically run this 30-60 min before
  // tipoff once published consensus has settled.
  app.post("/expert-consensus/refresh", async (request) => {
    const { gameId } = (request.body as { gameId?: string } | null) ?? {};
    let gameIds: string[];
    if (gameId) {
      gameIds = [gameId];
    } else {
      // Game has no `isFinal` flag — use the convention that an
      // unscored game is upcoming/in-progress (homeScore is null).
      const upcoming = await prisma.game.findMany({
        where: {
          date: {
            gte: new Date(),
            lte: new Date(Date.now() + 24 * 3600 * 1000),
          },
          homeScore: null,
        },
        select: { id: true },
      });
      gameIds = upcoming.map((g) => g.id);
    }
    const summary: Array<{
      gameId: string;
      scanned: number;
      picksExtracted: number;
      picksMatched: number;
      picksWritten: number;
      errors: string[];
    }> = [];
    for (const gid of gameIds) {
      const r = await fetchExpertConsensus(prisma, gid);
      summary.push({ gameId: gid, ...r });
    }
    return { data: summary };
  });

  // GET /api/admin/expert-consensus/:gameId — read what we've stored
  // for one game. Useful for verifying the extraction was sane before
  // letting it influence pick strength.
  app.get<{ Params: { gameId: string } }>(
    "/expert-consensus/:gameId",
    async (request) => {
      const rows = await prisma.expertPick.findMany({
        where: { gameId: request.params.gameId },
        orderBy: { fetchedAt: "desc" },
      });
      return { data: rows };
    },
  );

  // GET /api/admin/scraper-health — per-source health for the expert
  // consensus pipeline. Without this every silent scraper failure
  // (Cloudflare 403, HTML restructure, parser regression) just leads
  // to fewer picks in Best Bets with no signal that anything broke.
  //
  // Response combines two signals:
  //   1. Recent ring-buffer entries — last N (source, gameId) fetches
  //      with the slice/pick/error counts captured per-source. Lets
  //      the operator see "covers.com fired 6 fetches in last 24h, 0
  //      slices each, no error → page structure changed silently".
  //   2. Per-day per-source pick yield from ExpertPick — backstop signal
  //      that survives process restarts (the ring buffer doesn't).
  //
  // Optional ?lookbackHours=N tailors the window.
  app.get<{ Querystring: { lookbackHours?: string } }>(
    "/scraper-health",
    async (request) => {
      const lookbackHours = Math.min(
        Math.max(1, parseInt(request.query.lookbackHours ?? "24", 10) || 24),
        168, // cap at 7 days — beyond that the ring buffer overflows anyway
      );
      const lookbackMs = lookbackHours * 60 * 60 * 1000;
      const summary = getSourceHealthSummary(lookbackMs);
      const recent = getRecentSourceHealth(50);
      // DB-side per-source pick-yield aggregation. This survives
      // process restarts and gives a longer-window view than the
      // in-memory ring buffer.
      const cutoff = new Date(Date.now() - lookbackMs);
      const dbYieldRows = await prisma.expertPick.groupBy({
        by: ["source"],
        where: { fetchedAt: { gte: cutoff } },
        _count: { _all: true },
      });
      const dbYield: Record<string, number> = {};
      for (const r of dbYieldRows) dbYield[r.source] = r._count._all;
      // Also count picks WITH playerId resolved — diagnoses whether
      // the resolver is dropping a lot of picks (separate from the
      // scraper failing to fetch).
      const dbResolvedRows = await prisma.expertPick.groupBy({
        by: ["source"],
        where: { fetchedAt: { gte: cutoff }, NOT: { playerId: null } },
        _count: { _all: true },
      });
      const dbResolved: Record<string, number> = {};
      for (const r of dbResolvedRows) dbResolved[r.source] = r._count._all;
      // Build the union of source names seen in either signal so
      // sources with zero ring activity but historical pick yield
      // still show up (and vice versa).
      const allSources = new Set<string>([
        ...summary.map((s) => s.source),
        ...Object.keys(dbYield),
      ]);
      const merged = [...allSources].map((name) => {
        const inRing = summary.find((s) => s.source === name);
        return {
          source: name,
          // Ring buffer signals (intra-process)
          fetches: inRing?.fetches ?? 0,
          totalSlices: inRing?.totalSlices ?? 0,
          totalPicksExtracted: inRing?.totalPicksExtracted ?? 0,
          totalPicksWritten: inRing?.totalPicksWritten ?? 0,
          errors: inRing?.errors ?? 0,
          recentErrorSamples: inRing?.recentErrorSamples ?? [],
          lastFetchTs: inRing?.lastFetchTs ?? null,
          // DB signals (cross-restart)
          dbPickYield: dbYield[name] ?? 0,
          dbResolvedPickYield: dbResolved[name] ?? 0,
        };
      });
      // Sort by DB pick yield descending so the most-productive
      // sources surface first.
      merged.sort((a, b) => b.dbPickYield - a.dbPickYield);
      return {
        data: {
          lookbackHours,
          generatedAt: new Date().toISOString(),
          sources: merged,
          recentEntries: recent,
        },
      };
    },
  );

  // POST /api/admin/best-bets/recompute-snapshot — refresh open picks on
  // today's daily_best_bet_snapshots row with a freshly-computed
  // ranking. Use when injury news drops late and the 2pm scheduler's
  // snapshot is now wrong. Does NOT fire socials/email — just refreshes
  // what the BestBetsPage reads. Returns the new pick + game-bet
  // counts so the admin UI can confirm what landed.
  app.post("/best-bets/recompute-snapshot", async () => {
    const out = await writeSnapshot(prisma, "admin-recompute", {
      logger: app.log,
    });
    clearGameCaches();
    return {
      data: {
        slateDate: out.slateDate,
        pickCount: out.result.data.length,
        gameBetCount: out.result.gameBets.length,
        schemaMissing: out.schemaMissing ?? false,
      },
    };
  });

  // --- Subscribers (email gate) ---
  // GET /api/admin/subscribers — full list of captured emails sorted by
  // most-recently-seen first, so retention follow-ups happen in the order
  // people are most likely to engage. Lightweight: no pagination yet,
  // we'll add it when the list grows past a few hundred.
  app.get("/subscribers", async () => {
    const subs = await prisma.subscriber.findMany({
      orderBy: { lastSeenAt: "desc" },
      select: {
        id: true,
        email: true,
        firstSeenAt: true,
        lastSeenAt: true,
        visits: true,
        source: true,
      },
    });
    const total = subs.length;
    const last24h = subs.filter(
      (s) => Date.now() - s.firstSeenAt.getTime() < 24 * 60 * 60 * 1000,
    ).length;
    const last7d = subs.filter(
      (s) => Date.now() - s.firstSeenAt.getTime() < 7 * 24 * 60 * 60 * 1000,
    ).length;
    const returning = subs.filter((s) => s.visits > 1).length;
    return { data: { subscribers: subs, totals: { total, last24h, last7d, returning } } };
  });

  // --- Shots CRUD ---
  app.get("/shots", async (request) => {
    const { page = "1", limit = "100", playerId, gameId } = request.query as {
      page?: string;
      limit?: string;
      playerId?: string;
      gameId?: string;
    };
    const take = Math.min(parseInt(limit, 10) || 100, 500);
    const skip = (Math.max(parseInt(page, 10) || 1, 1) - 1) * take;
    const where = { ...(playerId ? { playerId } : {}), ...(gameId ? { gameId } : {}) };
    const [data, total] = await Promise.all([
      prisma.shot.findMany({ where, skip, take, orderBy: { createdAt: "desc" } }),
      prisma.shot.count({ where }),
    ]);
    return { data, total };
  });

}

// ----------------------------------------------------------------------------
// Pick-grading helpers used by /results
//
// Grade against the captured market. A league scoring average is not
// the line available when a pregame prediction was made.
function buildTotalRow(predictedTotal: number, actualTotal: number, referenceLine: number) {
  const dev = predictedTotal - referenceLine;
  const lean: "over" | "under" | "neutral" =
    dev > 1.5 ? "over" : dev < -1.5 ? "under" : "neutral";
  let result: "won" | "lost" | "push" | "no_pick" = "no_pick";
  if (lean !== "neutral") {
    if (actualTotal > referenceLine) result = lean === "over" ? "won" : "lost";
    else if (actualTotal < referenceLine) result = lean === "under" ? "won" : "lost";
    else result = "push";
  }
  const error = predictedTotal - actualTotal;
  return {
    predicted: round1(predictedTotal),
    actual: actualTotal,
    error: round1(error), // signed: + = model was high
    referenceLine,
    lean,
    result,
  };
}

function buildSpreadRow(
  predictedHomeMargin: number,
  actualHomeMargin: number,
  homeAbbr: string,
  awayAbbr: string,
  bookSpreadHome: number | null | undefined,
  bookSpreadBook: string | null | undefined,
) {
  const favorite = predictedHomeMargin === 0 ? "Even" : predictedHomeMargin > 0 ? homeAbbr : awayAbbr;
  const dog = predictedHomeMargin === 0 ? "Even" : predictedHomeMargin > 0 ? awayAbbr : homeAbbr;
  const modelMargin = Math.abs(predictedHomeMargin);
  const error = predictedHomeMargin - actualHomeMargin;
  const errorAbs = Math.abs(error);
  // Margin-error bucket — used as a fallback verdict when no real line was
  // captured for this prediction (lines API was down, free tier exhausted,
  // game not on the board yet, etc.).
  const accuracy: "tight" | "close" | "loose" =
    errorAbs <= 4 ? "tight" : errorAbs <= 8 ? "close" : "loose";

  // If a real sportsbook line was snapshotted at pick time, grade an actual
  // ATS bet: the model picks whichever side it has an edge on relative to
  // the line, and we check whether that side covered.
  // bookSpreadHome is from the home team's perspective (negative = home is
  // the favorite). To "cover" as a -X home favorite, home must win by > X.
  let ats: null | {
    book: string;
    homeSpread: number; // signed home line, e.g. -11.5
    pickTeam: string | null; // team the model recommends betting
    pickLine: number | null; // signed line for the picked team, e.g. -11.5
    edgePoints: number; // model margin minus what's needed to cover
    result: "won" | "lost" | "push" | "no_pick";
  } = null;
  if (bookSpreadHome != null && Number.isFinite(bookSpreadHome) && bookSpreadBook) {
    // Both modeled and actual margins need to clear the same handicap.
    // A zero projection edge is a pass, not a home-team recommendation.
    const homeEdge = predictedHomeMargin + bookSpreadHome;
    const side = Math.sign(homeEdge);
    const cover = side * (actualHomeMargin + bookSpreadHome);
    ats = {
      book: bookSpreadBook,
      homeSpread: round1(bookSpreadHome),
      pickTeam: side === 0 ? null : side > 0 ? homeAbbr : awayAbbr,
      pickLine: side === 0 ? null : round1(side * bookSpreadHome),
      edgePoints: round1(Math.abs(homeEdge)),
      result: side === 0 ? "no_pick" :
        Math.abs(cover) < 0.0001 ? "push" : cover > 0 ? "won" : "lost",
    };
  }

  return {
    favorite,
    dog,
    modelMargin: round1(modelMargin),
    actualMargin: actualHomeMargin,
    error: round1(error),
    errorAbs: round1(errorAbs),
    accuracy,
    ats,
  };
}

function buildMoneylineRow(
  predictedHomeWinProb: number,
  actualHomeWon: boolean,
  homeAbbr: string,
  awayAbbr: string,
) {
  const pickedHome = predictedHomeWinProb >= 0.5;
  const pick = pickedHome ? homeAbbr : awayAbbr;
  const winProb = pickedHome ? predictedHomeWinProb : 1 - predictedHomeWinProb;
  const result: "won" | "lost" = pickedHome === actualHomeWon ? "won" : "lost";
  return {
    pick,
    winProb: Math.round(winProb * 100),
    result,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
