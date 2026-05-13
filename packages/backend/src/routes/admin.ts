import { FastifyInstance } from "fastify";
import { isAdminEmail } from "../services/auth/admin";
import prisma from "../db";
import { ingestPlayerGameLogs } from "../services/ingest/nbaPlayerGameLogs";
import { getPlayerPropAccuracySummary } from "../services/analytics/playerPropCalibration";
import {
  fetchExpertConsensus,
  getRecentSourceHealth,
  getSourceHealthSummary,
} from "../services/consensus/expertConsensus";
import { isMissingTableError } from "../services/util/schemaErrors";
import { writeSnapshot } from "../services/bestBets/bestBetsSnapshot";

type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

interface StoredStatProjection {
  stat: StatKind;
  baseline: number;
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Sportsbook prop line captured at projection time. When present the
  // grader uses this as the actual "line" — that's the number the user
  // would have actually bet against. Falls back to baseline when null
  // (PrizePicks blocked, OddsAPI unconfigured, etc.).
  bookLine?: { value: number; book: string; capturedAt: string } | null;
}

interface StoredPlayerProjection {
  playerId: string;
  name: string;
  team: "home" | "away";
  teamAbbr?: string;
  recentPpg: number;
  ppgSeason: number;
  ppgLast5: number;
  primaryZone: string | null;
  primaryZoneShare: number;
  // Top-level fields are always for POINTS — kept for legacy back-compat.
  low: number;
  mid: number;
  high: number;
  leaning: "over" | "under" | "neutral";
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Multi-stat array — points/rebounds/assists/threes/pra. We grade each
  // entry independently in /results so the admin tab can show how the
  // model performs across stat types, not just on points.
  projections?: StoredStatProjection[];
}

// Per-stat configuration for grading. Strength thresholds use the same
// shape as the upcoming-games tile but scaled down (admin grades vs the
// stored season baseline, not vs a sportsbook line, so the gaps are
// smaller). Error tiers describe how close the model's mid was to actual.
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
  // Auth (May 2026 migration): admin routes used to gate behind a
  // separate username+password JWT (POST /api/admin/login). Now that
  // we have first-class Clerk auth, every admin route just verifies
  // the caller is signed in AND their email is on the ADMIN_EMAILS
  // allowlist — same pattern feedback / elo-purge / billing-admin
  // already use. Removed surface area:
  //   - POST /api/admin/login (no longer needed; Clerk handles sign-in)
  //   - ADMIN_PASSWORD env var (admin gate is purely email-based now)
  //   - localStorage adminToken on the frontend
  // Single source of truth for "who's an admin" is `ADMIN_EMAILS`.
  app.addHook("preHandler", async (req, reply) => {
    let user;
    try {
      user = await req.requireAuth();
    } catch (err) {
      reply.code(401).send({ error: `auth: ${(err as Error).message}` });
      return;
    }
    if (!isAdminEmail(user.email)) {
      reply.code(403).send({ error: "admin only" });
      return;
    }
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
    const windowDays = Math.min(Math.max(parseInt(days ?? "7", 10), 1), 60);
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
        predictions: true,
        matchupAnalyses: { take: 1, orderBy: { generatedAt: "desc" } },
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

    // Pre-load LOCKED pre-game book lines from PlayerPropPrediction.
    // This table is idempotent on (gameId, playerId, stat) — only the
    // first writer wins — so it holds whatever line was live when the
    // model FIRST predicted the prop. The matchup analysis JSON's
    // `bookLine` field, by contrast, gets overwritten each time the
    // analyzer re-runs (including during the game), so grading against
    // IT picks up live in-game line drift and shows false wins/losses.
    //
    // CRITICAL filter: only keep predictions whose `predictedAt` is
    // BEFORE the game's tipoff. When the matchup analyzer didn't run
    // for a game until after tipoff (e.g. cron lagged, server was
    // down), the "first" prediction is itself a post-tip capture
    // containing live drift. For those props we'd rather have NO
    // locked line and fall back to baseline grading than pretend a
    // post-tip capture is the pre-game line.
    const gameTipoffById = new Map<string, Date>();
    for (const g of games) gameTipoffById.set(g.id, g.date);
    const propPredictions = await prisma.playerPropPrediction.findMany({
      where: { gameId: { in: gameIds }, bookLine: { not: null } },
      select: {
        gameId: true,
        playerId: true,
        stat: true,
        bookLine: true,
        bookLineSource: true,
        predictedAt: true,
      },
    });
    const lockedLineByKey = new Map<
      string,
      { line: number; book: string; capturedAt: Date }
    >();
    for (const p of propPredictions) {
      if (p.bookLine == null) continue;
      const tipoff = gameTipoffById.get(p.gameId);
      if (!tipoff) continue;
      // Reject post-tipoff "first" captures — those are in-game lines.
      if (p.predictedAt >= tipoff) continue;
      lockedLineByKey.set(
        `${p.gameId}::${p.playerId}::${p.stat}`,
        {
          line: p.bookLine,
          book: p.bookLineSource ?? "unknown",
          capturedAt: p.predictedAt,
        },
      );
    }

    const rows = games.map((g) => {
      const homeScore = g.homeScore ?? 0;
      const awayScore = g.awayScore ?? 0;
      const actualTotal = homeScore + awayScore;
      const actualHomeMargin = homeScore - awayScore;
      const actualHomeWon = homeScore > awayScore;

      const pred = g.predictions[0]; // unique per game
      const totalRow = pred
        ? buildTotalRow(pred.predictedTotal, actualTotal)
        : null;
      const spreadRow = pred
        ? buildSpreadRow(
            pred.predictedHomeMargin,
            actualHomeMargin,
            g.homeTeam.abbreviation,
            g.awayTeam.abbreviation,
            pred.bookSpreadHome,
            pred.bookSpreadBook,
          )
        : null;
      const moneylineRow = pred
        ? buildMoneylineRow(
            pred.predictedHomeWinProb,
            actualHomeWon,
            g.homeTeam.abbreviation,
            g.awayTeam.abbreviation,
          )
        : null;

      // Player projections were saved on the matchup analysis. Pair each
      // with the matching player_game_log row to grade hit/miss.
      const projections =
        (g.matchupAnalyses[0]?.playerProjections as
          | StoredPlayerProjection[]
          | null
          | undefined) ?? null;
      // Iterate one row PER (player, stat) pair so the admin tab shows
      // separate entries for points, rebounds, assists, threes, and PRA —
      // matching the multi-stat picks the upcoming-games tile already
      // surfaces. Each entry is graded against its own baseline and the
      // matching log column from `player_game_logs`.
      const players = (projections ?? [])
        .flatMap((p) => {
          const log = logByGamePlayer.get(`${g.id}::${p.playerId}`);
          // Pull the per-stat array if present; fall back to a single
          // synthesized "points" entry from the legacy top-level fields
          // (older v6/v7 cached projections that pre-date `projections[]`).
          const stats: StoredStatProjection[] =
            p.projections && p.projections.length > 0
              ? p.projections
              : [{
                  stat: "points",
                  baseline: p.recentPpg,
                  low: p.low,
                  mid: p.mid,
                  high: p.high,
                  leaning: p.leaning,
                  factors: p.factors ?? [],
                }];
          return stats.map((sp) => {
            const cfg = STAT_GRADING[sp.stat];
            const base = {
              playerId: p.playerId,
              name: p.name,
              teamAbbr: p.teamAbbr ?? null,
              stat: sp.stat,
              statLabel: cfg.label,
              modelLow: sp.low,
              modelMid: sp.mid,
              modelHigh: sp.high,
              modelLeaning: sp.leaning,
            };
            // Determine if a real captured pregame line exists for
            // this (player, stat). Used to keep pending / DNP rows
            // visible in the admin tab WHEN the user had a real bet
            // on them — without this check, pending real-line bets
            // would get filtered out alongside true PROXY rows.
            const lockedKeyEarly = `${g.id}::${p.playerId}::${sp.stat}`;
            const earlyLocked = lockedLineByKey.get(lockedKeyEarly);
            const earlyAnalysisGeneratedAt = g.matchupAnalyses[0]?.generatedAt;
            const earlyAnalysisIsPreTipoff =
              earlyAnalysisGeneratedAt != null && earlyAnalysisGeneratedAt < g.date;
            const hadRealLineEarly =
              earlyLocked != null ||
              (earlyAnalysisIsPreTipoff && sp.bookLine != null && sp.bookLine.value > 0);
            if (!log) {
              return {
                ...base,
                actualPoints: null as number | null,
                hit: null as null | "in_range" | "above" | "below" | "dnp",
                gradedAgainstBaseline: null as null | {
                  line: number;
                  lean: "over" | "under";
                  result: "won" | "lost" | "push";
                  strength: "lean" | "moderate" | "strong";
                  edge: number;
                },
                hadRealLine: hadRealLineEarly,
              };
            }
            if (log.minutes < 1) {
              return {
                ...base,
                actualPoints: actualForStat(sp.stat, log),
                hit: "dnp" as const,
                gradedAgainstBaseline: null,
                hadRealLine: hadRealLineEarly,
              };
            }
            const actual = actualForStat(sp.stat, log);
            const inRange = actual >= sp.low && actual <= sp.high;
            const hit = inRange ? "in_range" : actual > sp.high ? "above" : "below";
            // Grade the over/under recommendation. Prefer the sportsbook
            // line that was captured at projection time (PrizePicks or
            // OddsAPI player props) — that's the actual number the user
            // would have bet against. Falls back to the projection's own
            // season baseline when no live line was captured (PrizePicks
            // blocked, OddsAPI unconfigured, etc.). lineSource tells the
            // frontend whether the line is real or a baseline proxy.
            let gradedAgainstBaseline: null | {
              line: number;
              lean: "over" | "under";
              result: "won" | "lost" | "push";
              strength: "lean" | "moderate" | "strong";
              edge: number;
              lineSource: "book" | "baseline";
              lineBook?: string;
            } = null;
            // Resolve the line for grading. Order of preference:
            //   1. LOCKED pre-tipoff line from PlayerPropPrediction —
            //      what the user would have actually bet against.
            //   2. The matchup_analysis's bookLine BUT only if the
            //      analysis was generated before tipoff (otherwise
            //      it's contaminated by live in-game drift).
            //   3. The projection's baseline as a final proxy.
            // The result NEVER falls back to a post-tipoff bookLine —
            // that would silently grade against drifted lines and is
            // exactly the bug we're fixing.
            const lockedKey = `${g.id}::${p.playerId}::${sp.stat}`;
            const locked = lockedLineByKey.get(lockedKey);
            const analysisGeneratedAt = g.matchupAnalyses[0]?.generatedAt;
            const analysisIsPreTipoff =
              analysisGeneratedAt != null && analysisGeneratedAt < g.date;
            let line: number;
            let lineSource: "book" | "baseline";
            let lineBook: string | undefined;
            if (locked) {
              line = locked.line;
              lineSource = "book";
              lineBook = locked.book;
            } else if (
              analysisIsPreTipoff &&
              sp.bookLine &&
              sp.bookLine.value > 0
            ) {
              line = sp.bookLine.value;
              lineSource = "book";
              lineBook = sp.bookLine.book;
            } else {
              // No locked sportsbook line for this (player, stat).
              // Previously we'd grade against the projection's baseline
              // (PROXY) — but that produced noise in the admin tab.
              // The user is reviewing their REAL bets; a row with no
              // wagerable line isn't a real bet, so we skip emitting
              // a graded result entirely. The row still appears in the
              // table (you can see the model's mid for the stat), but
              // gradedAgainstBaseline stays null and the result column
              // shows "no line" instead of a fake PROP WON/LOST verdict.
              line = 0;
              lineSource = "baseline"; // sentinel — not actually used below
            }
            // Derive leaning DIRECTLY from `mid vs line` rather than
            // trusting `sp.leaning`. The stored leaning field was
            // computed against whatever line was attached at projection
            // time, which may differ from the locked PlayerPropPrediction
            // line we're now grading against. Re-derive so the lean
            // and the result are always consistent with the line used.
            const lineEdge = sp.mid - line;
            const absLineEdge = Math.abs(lineEdge);
            // Skip grading when (a) no real sportsbook line was
            // captured (lineSource !== "book"), or (b) the model's
            // mid is on the line within a tiny tolerance (neither
            // side actually picked). The user only wants real,
            // wagerable picks in the admin grading view — fake
            // baseline-as-line PROXY grades were noise.
            if (
              lineSource === "book" &&
              line > 0 &&
              absLineEdge >= 0.05
            ) {
              const lean: "over" | "under" = lineEdge > 0 ? "over" : "under";
              const result =
                actual > line ? (lean === "over" ? "won" : "lost")
                : actual < line ? (lean === "under" ? "won" : "lost")
                : "push";
              const strength: "lean" | "moderate" | "strong" =
                absLineEdge >= cfg.strong
                  ? "strong"
                  : absLineEdge >= cfg.moderate
                    ? "moderate"
                    : "lean";
              gradedAgainstBaseline = {
                line,
                lean,
                result,
                strength,
                edge: round1(lineEdge),
                lineSource,
                lineBook,
              };
            }
            return {
              ...base,
              actualPoints: actual,
              hit,
              gradedAgainstBaseline,
              // Track whether a real (non-proxy) sportsbook line was
              // available for this row. Used to filter out proxy-only
              // rows from the admin tab — the user only wants to see
              // real, wagerable picks here, not model-vs-baseline
              // synthetic grades.
              hadRealLine: lineSource === "book" && line > 0,
            };
          });
        })
        // Drop rows that never had a real sportsbook line captured.
        // Without this, every prop without a captured line shows up
        // with a "PROXY" badge and a model-vs-baseline pseudo-grade —
        // noise in a tab that's supposed to track real bets. We keep:
        //   - rows that had a real line, regardless of whether they've
        //     been graded yet (pending games are valid bets-in-flight)
        // We drop:
        //   - rows that had no captured line (PROXY)
        //   - rows where the model had no lean (mid on the line)
        // The model still ANALYZES every player; we just don't surface
        // un-bettable rows in the admin grading view.
        .filter((row) => row.hadRealLine)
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

  // --- Daily digest emails ---
  // GET /api/admin/digest/picks — last 50 picks that were emailed (or
  // queued in dry-run mode), newest first. Each row includes the rendered
  // tweet text + a flag whether the image is stored. Used by the admin UI
  // to audit history and re-download a card if an email got mangled.
  app.get("/digest/picks", async () => {
    const picks = await prisma.dailyPick.findMany({
      orderBy: { emailedAt: "desc" },
      take: 50,
      select: {
        id: true,
        emailedAt: true,
        slot: true,
        scheduledFor: true,
        gameId: true,
        playerId: true,
        stat: true,
        bookLine: true,
        bookSide: true,
        modelMid: true,
        edgeMagnitude: true,
        strengthTier: true,
        tweetText: true,
        status: true,
        error: true,
        player: { select: { firstName: true, lastName: true, team: { select: { abbreviation: true } } } },
        game: { select: { date: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } } },
      },
    });
    return { data: picks };
  });

  // GET /api/admin/digest/picks/:id/image — returns the rendered PNG card
  // for one historical pick, so the admin can re-grab the image even if
  // the email attachment is gone.
  app.get<{ Params: { id: string } }>("/digest/picks/:id/image", async (request, reply) => {
    const row = await prisma.dailyPick.findUnique({
      where: { id: request.params.id },
      select: { imagePng: true },
    });
    if (!row?.imagePng) {
      return reply.status(404).send({ error: true, message: "Image not found", statusCode: 404 });
    }
    reply.header("Content-Type", "image/png");
    return reply.send(row.imagePng);
  });

  // POST /api/admin/digest/preview — runs the full select → render → copy
  // pipeline WITHOUT sending an email or persisting picks. Returns the
  // tweet text + base64 image for each pick so the admin can sanity-check
  // before the next scheduled fire. Body: { count?: number }
  app.post("/digest/preview", async (request) => {
    const body = (request.body ?? {}) as { count?: number; includeStartedGames?: boolean };
    const count = Math.max(1, Math.min(5, body.count ?? 3));
    const { selectTopPicks } = await import("../services/social/pickSelector");
    const { renderHeroPickCard } = await import("../services/social/heroCardRenderer");
    const { generateTweetText } = await import("../services/social/tweetCopy");
    const picks = await selectTopPicks(prisma, {
      count,
      includeStartedGames: body.includeStartedGames ?? false,
    });
    const previews = await Promise.all(
      picks.map(async (pick) => {
        const [imagePng, tweetText] = await Promise.all([
          renderHeroPickCard(pick).catch((err) => {
            request.log?.error({ digest: "preview-render-failed", err: (err as Error).message });
            return null;
          }),
          generateTweetText(pick),
        ]);
        return {
          pick: {
            player: pick.player.name,
            team: pick.player.teamAbbr,
            matchup: pick.matchup,
            stat: pick.stat,
            statLabel: pick.statLabel,
            side: pick.side,
            bookLine: pick.bookLine,
            modelMid: pick.modelMid,
            edge: pick.edge,
            strengthTier: pick.strengthTier,
          },
          tweetText,
          tweetTextLength: tweetText.length,
          imageBase64: imagePng ? imagePng.toString("base64") : null,
        };
      }),
    );
    return { data: previews };
  });

  // POST /api/admin/digest/send — manually send a digest email right now.
  // Body: { recipient?, count?, dryRun?, autoPostTweets?, autoPostBluesky? }
  // Defaults:
  //   recipient        = process.env.DAILY_DIGEST_RECIPIENT
  //   count            = 3
  //   dryRun           = false
  //   autoPostTweets   = process.env.DAILY_DIGEST_AUTOPOST_TWEETS === "true"
  //   autoPostBluesky  = process.env.DAILY_DIGEST_AUTOPOST_BLUESKY === "true"
  //
  // Why expose the autopost flags as body params: the daily scheduler reads
  // them from env, but the manual /digest/send fire previously dropped them
  // on the floor, so a one-off admin trigger couldn't post to X or Bluesky
  // even with the env vars set. Now: body overrides env, env is the default.
  app.post("/digest/send", async (request) => {
    const body = (request.body ?? {}) as {
      recipient?: string;
      count?: number;
      dryRun?: boolean;
      autoPostTweets?: boolean;
      autoPostBluesky?: boolean;
      // When true: also consider games that have already tipped tonight
      // (within the last 4 hours). Default false to preserve the
      // scheduler's behaviour of only posting picks for unopened slates.
      includeStartedGames?: boolean;
    };
    const recipient = body.recipient ?? process.env.DAILY_DIGEST_RECIPIENT;
    if (!recipient) {
      return { error: true, message: "No recipient (set DAILY_DIGEST_RECIPIENT or pass recipient in body)" };
    }
    const { fireDailyDigest } = await import("../services/social/dailyDigest");
    const autoPostTweets =
      body.autoPostTweets ?? process.env.DAILY_DIGEST_AUTOPOST_TWEETS === "true";
    const autoPostBluesky =
      body.autoPostBluesky ?? process.env.DAILY_DIGEST_AUTOPOST_BLUESKY === "true";
    const result = await fireDailyDigest(prisma, {
      recipient,
      count: body.count ?? 3,
      dryRun: body.dryRun ?? false,
      autoPostTweets,
      autoPostBluesky,
      includeStartedGames: body.includeStartedGames ?? false,
      logger: app.log,
    });
    return { data: result };
  });

  // POST /api/admin/best-bets/email-now — manually fire the daily 2pm
  // CT "Top 3 best bets" email on demand. Same pipeline the scheduler
  // uses, so this is the canonical way to test before waiting for the
  // next 14:00 Central tick. Optional `recipient` body field overrides
  // the hardcoded default (jtsai9119@gmail.com) for one-off testing.
  app.post("/best-bets/email-now", async (request) => {
    const body = (request.body ?? {}) as { recipient?: string };
    const { fireBestBetsEmail } = await import("../services/social/bestBetsEmail");
    const result = await fireBestBetsEmail(prisma, {
      recipient: body.recipient,
      logger: app.log,
    });
    return { data: result };
  });

  // POST /api/admin/best-bets/recompute-snapshot — force-overwrite
  // today's daily_best_bet_snapshots row with a freshly-computed
  // ranking. Use when injury news drops late and the 2pm scheduler's
  // snapshot is now wrong. Does NOT fire socials/email — just refreshes
  // what the BestBetsPage reads. Returns the new pick + game-bet
  // counts so the admin UI can confirm what landed.
  app.post("/best-bets/recompute-snapshot", async () => {
    const out = await writeSnapshot(prisma, "admin-recompute", {
      logger: app.log,
    });
    return {
      data: {
        slateDate: out.slateDate,
        pickCount: out.result.data.length,
        gameBetCount: out.result.gameBets.length,
        schemaMissing: out.schemaMissing ?? false,
      },
    };
  });

  // --- Educational slideshows (TikTok / IG carousel queue) ---
  // The slideshow pipeline produces 6-8 slide PNGs per topic, ready to
  // post manually to TikTok / IG until the platform APIs come through.
  // All endpoints are defensive about the daily_slideshows table not
  // existing yet (`prisma db push` required after schema change).

  // GET /api/admin/slideshow/topics — the rotation roster. Lets the admin
  // UI render a topic-picker so the operator can override the rotation
  // for a one-off post (e.g. running the "line shopping" topic during a
  // multi-book promo week).
  app.get("/slideshow/topics", async () => {
    const { SLIDESHOW_TOPICS } = await import("../services/social/slideshowTopics");
    return {
      data: SLIDESHOW_TOPICS.map((t) => ({
        slug: t.slug,
        headline: t.headline,
        tone: t.tone,
      })),
    };
  });

  // GET /api/admin/slideshow/list — last 30 generated slideshows, newest
  // first. Slide PNGs are NOT included (heavy); fetch per-slide via the
  // /slide/:slot/image endpoint below. Returns an empty array with a
  // _schemaMissing marker (not 500) when the table doesn't exist yet;
  // any other error is rethrown so a real DB outage doesn't silently
  // look like "no slideshows."
  app.get("/slideshow/list", async () => {
    try {
      const rows = await prisma.dailySlideshow.findMany({
        orderBy: { generatedAt: "desc" },
        take: 30,
        select: {
          id: true,
          generatedAt: true,
          topicSlug: true,
          topicTitle: true,
          headline: true,
          caption: true,
          hashtagsCsv: true,
          status: true,
          error: true,
          slides: { select: { slot: true, kind: true, title: true } },
        },
      });
      return { data: rows };
    } catch (err) {
      if (isMissingTableError(err)) {
        return {
          data: [],
          _schemaMissing: true,
          _hint:
            "daily_slideshows table not in DB yet. Run `npx prisma db push --skip-generate` from packages/backend.",
        };
      }
      throw err;
    }
  });

  // GET /api/admin/slideshow/:id — one slideshow's full metadata + slide
  // metadata (no PNGs). The admin UI uses this to render the swipeable
  // preview and pull the caption / hashtags into the clipboard.
  app.get<{ Params: { id: string } }>("/slideshow/:id", async (request, reply) => {
    try {
      const row = await prisma.dailySlideshow.findUnique({
        where: { id: request.params.id },
        select: {
          id: true,
          generatedAt: true,
          topicSlug: true,
          topicTitle: true,
          headline: true,
          caption: true,
          hashtagsCsv: true,
          status: true,
          error: true,
          slides: {
            orderBy: { slot: "asc" },
            select: {
              slot: true,
              kind: true,
              title: true,
              body: true,
              vizType: true,
              vizData: true,
            },
          },
        },
      });
      if (!row) {
        return reply.status(404).send({ error: true, message: "Slideshow not found", statusCode: 404 });
      }
      return { data: row };
    } catch (err) {
      if (isMissingTableError(err)) {
        return reply.status(404).send({
          error: true,
          message: "Slideshow tables not in DB yet",
          statusCode: 404,
          _schemaMissing: true,
        });
      }
      // Log full error, return a generic message — don't leak Prisma
      // schema or connection details to the response.
      app.log.error({ slideshow: "get-failed", id: request.params.id, err: (err as Error).message });
      return reply.status(500).send({ error: true, message: "Slideshow fetch failed", statusCode: 500 });
    }
  });

  // GET /api/admin/slideshow/:id/slide/:slot/image — PNG bytes for one
  // slide. The admin UI either inlines these (data: URLs in the preview)
  // or links to them directly for download.
  app.get<{ Params: { id: string; slot: string } }>(
    "/slideshow/:id/slide/:slot/image",
    async (request, reply) => {
      // Strict integer parse: Number.parseInt accepts "12abc" and returns
      // 12, which would silently match the wrong slide. Require the slot
      // param to be a string of digits with no trailing junk.
      if (!/^\d+$/.test(request.params.slot)) {
        return reply.status(400).send({ error: true, message: "Invalid slot", statusCode: 400 });
      }
      const slot = Number.parseInt(request.params.slot, 10);
      try {
        const slide = await prisma.slideshowSlide.findUnique({
          where: { slideshowId_slot: { slideshowId: request.params.id, slot } },
          select: { imagePng: true },
        });
        if (!slide?.imagePng) {
          return reply.status(404).send({ error: true, message: "Image not found", statusCode: 404 });
        }
        reply.header("Content-Type", "image/png");
        // Private cache: the admin tab re-renders preview thumbnails on
        // every navigation, no need to refetch unchanging PNG bytes.
        reply.header("Cache-Control", "private, max-age=300");
        return reply.send(slide.imagePng);
      } catch (err) {
        if (isMissingTableError(err)) {
          return reply.status(404).send({ error: true, message: "Image not found", statusCode: 404 });
        }
        app.log.error({ slideshow: "image-failed", id: request.params.id, slot, err: (err as Error).message });
        return reply.status(500).send({ error: true, message: "Image fetch failed", statusCode: 500 });
      }
    },
  );

  // POST /api/admin/slideshow/preview — generates + renders a slideshow
  // without persisting. Returns slide metadata + base64-encoded PNGs so
  // the admin UI can show the deck before committing. Body: { topicSlug? }.
  //
  // Wrapped in a single try/catch so a Claude/Gemini outage or a render
  // failure surfaces as a structured 500 instead of a Fastify default
  // error page. Defense-in-depth validates topicSlug against the static
  // allowlist before reaching the AI prompt.
  app.post("/slideshow/preview", async (request, reply) => {
    const body = (request.body ?? {}) as { topicSlug?: string };
    const { renderSlide } = await import("../services/social/slideRenderer");
    const { generateSlideshowContent } = await import(
      "../services/social/educationalSlideshow"
    );
    const { SLIDESHOW_TOPICS, pickNextTopic } = await import(
      "../services/social/slideshowTopics"
    );

    if (body.topicSlug && !SLIDESHOW_TOPICS.find((t) => t.slug === body.topicSlug)) {
      return reply.status(400).send({
        error: true,
        message: `Unknown topicSlug. Must be one of: ${SLIDESHOW_TOPICS.map((t) => t.slug).join(", ")}`,
        statusCode: 400,
      });
    }

    let recentSlugs: string[] = [];
    try {
      const rows = await prisma.dailySlideshow.findMany({
        orderBy: { generatedAt: "desc" },
        take: 10,
        select: { topicSlug: true },
      });
      recentSlugs = rows.map((r) => r.topicSlug);
    } catch (err) {
      // Same defensive pattern as the orchestrator: missing table is
      // fine, we proceed without dedupe. Any other error is logged but
      // not fatal for preview.
      if (!isMissingTableError(err)) {
        app.log.error({ slideshow: "preview-dedupe-failed", err: (err as Error).message });
      }
    }

    try {
      const topic = pickNextTopic(recentSlugs, body.topicSlug);
      const content = await generateSlideshowContent(topic);
      const ctx = {
        total: content.slides.length,
        topicLabel: topic.slug.replace(/-/g, " "),
      };
      // Sequential render (matches dailySlideshow.ts rationale: keeps
      // memory steady and avoids resvg native thread-local state races).
      const previews: Array<{ slot: number; kind: string; title: string; body: string; viz: unknown; imageBase64: string | null }> = [];
      for (let slot = 0; slot < content.slides.length; slot++) {
        const slide = content.slides[slot];
        const png = await renderSlide(slide, { ...ctx, slot }).catch((err) => {
          app.log.error({ slideshow: "preview-render-failed", slot, err: (err as Error).message });
          return null;
        });
        previews.push({
          slot,
          kind: slide.kind,
          title: slide.title,
          body: slide.body,
          viz: slide.viz,
          imageBase64: png ? png.toString("base64") : null,
        });
      }
      return {
        data: {
          topicSlug: topic.slug,
          topicTitle: topic.headline,
          headline: content.headline,
          caption: content.caption,
          hashtags: content.hashtags,
          slides: previews,
        },
      };
    } catch (err) {
      app.log.error({ slideshow: "preview-failed", err: (err as Error).message });
      return reply.status(500).send({
        error: true,
        message: "Slideshow preview failed (check server logs for Gemini/Claude/render errors)",
        statusCode: 500,
      });
    }
  });

  // POST /api/admin/slideshow/fire — generate + render + persist a real
  // slideshow row. Use this when you're ready to commit a deck to the
  // queue (and download the PNGs for manual posting). Body: { topicSlug?,
  // dryRun? }. dryRun: true returns the content + slide count without
  // a DB write.
  app.post("/slideshow/fire", async (request, reply) => {
    const body = (request.body ?? {}) as { topicSlug?: string; dryRun?: boolean };
    const { fireDailySlideshow } = await import("../services/social/dailySlideshow");
    const { SLIDESHOW_TOPICS } = await import("../services/social/slideshowTopics");

    // Defense-in-depth: pickNextTopic silently falls back to rotation
    // when an unknown slug is passed, but we'd rather surface a 400 so
    // a typo doesn't get logged + accepted as a successful fire.
    if (body.topicSlug && !SLIDESHOW_TOPICS.find((t) => t.slug === body.topicSlug)) {
      return reply.status(400).send({
        error: true,
        message: `Unknown topicSlug. Must be one of: ${SLIDESHOW_TOPICS.map((t) => t.slug).join(", ")}`,
        statusCode: 400,
      });
    }

    const result = await fireDailySlideshow(prisma, {
      topicSlug: body.topicSlug,
      dryRun: body.dryRun ?? false,
      logger: app.log,
    });
    return { data: result };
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

  // ----------------------------------------------------------------------------
  // Reddit semi-auto: list pending drafts, edit one, mark discarded,
  // or publish via the Reddit API. Drafts are generated by the daily
  // cron (see services/social/redditDrafts.ts); these endpoints are
  // the human-in-the-loop side of the workflow.
  // ----------------------------------------------------------------------------

  app.get("/reddit-drafts", async () => {
    // Most recent first, capped at 30 — enough history for a quick
    // audit, not so many that the admin UI scrolls forever.
    //
    // Defensive: if the reddit_drafts table doesn't exist yet (schema
    // not pushed to prod), return empty + a diagnostic flag instead
    // of 500. The admin panel becomes usable in the empty state and
    // the user gets a clear next step.
    try {
      const drafts = await prisma.redditDraft.findMany({
        orderBy: { createdAt: "desc" },
        take: 30,
      });
      return { data: drafts };
    } catch (err) {
      if (isMissingTableError(err)) {
        return {
          data: [],
          _schemaMissing: true,
          _hint: "reddit_drafts table not in prod DB yet. Run `npx prisma db push --skip-generate` from packages/backend with DATABASE_URL=<prod-url> exported, OR add DATABASE_URL as a GitHub Actions secret to enable auto schema-push on deploy.",
        };
      }
      throw err;
    }
  });

  app.patch<{
    Params: { id: string };
    Body: { title?: string; body?: string; status?: "pending" | "discarded" };
  }>("/reddit-drafts/:id", async (request, reply) => {
    const { id } = request.params;
    const { title, body, status } = request.body ?? {};
    // Reject obvious bad input early so we don't waste a DB roundtrip.
    if (title != null && (title.length === 0 || title.length > 300)) {
      reply.code(400);
      return { error: "title must be 1-300 chars" };
    }
    if (status != null && status !== "pending" && status !== "discarded") {
      reply.code(400);
      return { error: "status must be pending or discarded" };
    }
    const updated = await prisma.redditDraft.update({
      where: { id },
      data: {
        ...(title != null ? { title } : {}),
        ...(body != null ? { body } : {}),
        ...(status != null ? { status } : {}),
      },
    });
    return { data: updated };
  });

  // ----------------------------------------------------------------------------
  // Social preview email + variant tracking. Lets the admin trigger a
  // one-click preview email showing exactly what the daily 14:00 CT
  // cron will send — all 3 variants side-by-side, plus the reel PNG
  // attached so they can vet the visual before it goes live.
  // ----------------------------------------------------------------------------

  app.get("/social-posts", async () => {
    // Latest 50 — enough to scan variant performance across the
    // last ~2 weeks of posts (3 platforms × daily ≈ 21 rows / week).
    // Defensive: same missing-table fallback as /reddit-drafts so the
    // admin panel doesn't 500 before schema is pushed.
    try {
      const posts = await prisma.socialPost.findMany({
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return { data: posts };
    } catch (err) {
      if (isMissingTableError(err)) {
        return {
          data: [],
          _schemaMissing: true,
          _hint: "social_posts table not in prod DB yet. Same fix as reddit_drafts — push the schema.",
        };
      }
      throw err;
    }
  });

  app.get("/social-posts/variant-summary", async () => {
    // Per-variant aggregate: count of posts, count by status, total
    // impressions / clicks / likes once engagement polling lands.
    // Returned as a flat array indexed by variant for easy rendering.
    try {
      const summary = await prisma.socialPost.groupBy({
        by: ["variant", "platform"],
        _count: { id: true },
        _sum: {
          impressions: true,
          clicks: true,
          likes: true,
          reposts: true,
        },
      });
      return { data: summary };
    } catch (err) {
      if (isMissingTableError(err)) {
        return { data: [], _schemaMissing: true };
      }
      throw err;
    }
  });

  app.post("/social-preview/send", async (request, reply) => {
    // Build the SAME three variants the cron would generate, plus
    // a freshly-rendered reel PNG (still, not mp4 — avoids ffmpeg
    // dependency on preview path). Sends one email with all three
    // variants laid out + the reel attached.
    //
    // Recipient = BEST_BETS_RECIPIENT (the operator inbox already
    // wired up for the daily 14:00 CT cron) rather than the admin
    // user's Clerk email. Resend's test tier only allows sends to
    // the account-owner address; until you verify a domain at
    // resend.com/domains, the preview lands in your operator inbox
    // either way.
    await request.requireAuth();
    const { renderVariant, pickVariantForDate } = await import(
      "../services/social/variants"
    );
    const { computeBestBets } = await import(
      "../services/bestBets/computeBestBets"
    );
    const { renderReelFrame, renderGameReelFrame } = await import(
      "../services/social/reelRenderer"
    );
    const { sendEmail } = await import("../services/social/emailClient");
    const { BEST_BETS_RECIPIENT } = await import(
      "../services/social/bestBetsEmail"
    );

    const now = new Date();
    const result = await computeBestBets(prisma);
    const top = result.data.slice(0, 3);
    const supplement = result.gameBets.slice(0, Math.max(0, 3 - top.length));

    if (top.length === 0 && supplement.length === 0) {
      reply.code(409);
      return { error: "no qualifying picks today — try again later" };
    }

    const variants = (["v-a", "v-b", "v-c"] as const).map((v) =>
      renderVariant({ top, supplement, now, variant: v }),
    );
    const todaysVariant = pickVariantForDate(now);

    const dateLabel = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      weekday: "short",
      month: "short",
      day: "numeric",
    })
      .format(now)
      .toUpperCase();

    let reelPng: Buffer | null = null;
    try {
      reelPng =
        top.length > 0
          ? await renderReelFrame({
              hero: top[0],
              supporting: top.slice(1, 3),
              dateLabel,
            })
          : await renderGameReelFrame({
              hero: supplement[0],
              supporting: supplement.slice(1, 3),
              dateLabel,
            });
    } catch (err) {
      // Reel render is best-effort for the preview — if resvg's
      // native binding isn't installed on this host, we still send
      // the tweet-variants email so the admin gets the copy review.
      request.log.warn(
        { reelPreviewError: (err as Error).message },
        "preview reel render failed",
      );
    }

    const subject = `Hoop Sniper social preview · ${dateLabel}`;
    const html = renderPreviewHtml(variants, todaysVariant, reelPng !== null);
    const text = renderPreviewText(variants, todaysVariant);

    const attachments = reelPng
      ? [
          {
            filename: "hoopsniper-reel-preview.png",
            contentBase64: reelPng.toString("base64"),
            contentType: "image/png",
          },
        ]
      : undefined;

    try {
      const sent = await sendEmail({
        to: BEST_BETS_RECIPIENT,
        subject,
        html,
        text,
        attachments,
      });
      return {
        data: {
          sentTo: BEST_BETS_RECIPIENT,
          emailId: sent.id,
          variantsRendered: variants.length,
          reelAttached: reelPng !== null,
        },
      };
    } catch (err) {
      // Provider error bodies (Resend / Postmark / SendGrid) often
      // echo back the recipient email and an internal request id —
      // log them server-side but don't echo to the admin browser.
      request.log.error({ err }, "social-preview email send failed");
      reply.code(502);
      return { error: "email send failed — check server logs for details" };
    }
  });

  // Test-fire the entire daily social pipeline NOW (don't wait for
  // 14:00 CT). Two parallel paths:
  //   1. Video pipeline (renders reel + carousel, posts to YouTube /
  //      IG Reels / IG Carousel / Threads, returns slide PNG buffers)
  //   2. X thread (3-5 chained tweets — lead with date+pick #1, then
  //      one tweet per supporting pick, then a closer with link).
  //      Each tweet attaches the matching carousel slide PNG.
  //
  // Returns every platform's status + the deep-link URL for the lead
  // tweet (the user clicks "open thread" from there to see all replies)
  // and the YouTube Short URL. The carousel slides are also served
  // back so the admin can verify the rendered assets.
  app.post("/social-fire-now", async (request, reply) => {
    await request.requireAuth();
    const { runDailyReelPipeline } = await import(
      "../services/social/dailyReel"
    );
    const { computeBestBets } = await import(
      "../services/bestBets/computeBestBets"
    );
    const { renderTweetThread } = await import(
      "../services/social/variants"
    );
    const { postTweetThread } = await import(
      "../services/social/twitterClient"
    );
    const { postBlueskyWithImages, postBluesky } = await import(
      "../services/social/blueskyClient"
    );

    try {
      // Fire the video pipeline first — it produces the slide PNG
      // buffers we need to attach to the tweet thread + Bluesky post.
      const result = await runDailyReelPipeline(prisma, { force: true });

      // Compute picks (cheap, already cached) for the thread renderer.
      const picksResult = await computeBestBets(prisma);
      const now = new Date();
      const thread = renderTweetThread({
        top: picksResult.data.slice(0, 3),
        supplement: picksResult.gameBets.slice(0, 3),
        now,
      });

      // Attach the matching slide PNG to each tweet. If no slides
      // (video pipeline skipped/failed), tweets go text-only.
      const slides = result.squareImageBuffers ?? [];
      const tweetsWithImages = thread.tweets.map((t) => ({
        text: t.text,
        images: slides[t.imageIndex] ? [slides[t.imageIndex]] : [],
      }));

      // Post the thread.
      const twitterResult = await postTweetThread(tweetsWithImages);

      // Bluesky — single rich post with up to 4 images attached.
      // BSky doesn't have native threading the way Twitter does
      // (and the lead post + image embeds is usually higher-engagement
      // on BSky than a thread anyway).
      const bskyText = thread.tweets[0].text;
      const bskyImages = slides.slice(0, 4);
      const bskyResult =
        bskyImages.length > 0
          ? await postBlueskyWithImages(bskyText, bskyImages)
          : await postBluesky(bskyText);

      return {
        data: {
          status: result.status,
          // X thread results — array of every tweet's id
          twitter: {
            status: twitterResult.status,
            leadUrl: twitterResult.leadUrl,
            tweetIds: twitterResult.tweetIds,
            count: twitterResult.tweetIds?.length ?? 0,
            partial: twitterResult.partial,
            reason: twitterResult.reason,
          },
          bluesky: {
            status: bskyResult.status,
            uri: bskyResult.uri,
            reason: bskyResult.reason,
          },
          youtube: {
            status: result.youtubeStatus,
            url: result.youtubeUrl,
          },
          instagramReel: {
            status: result.instagramReelStatus,
            url: result.instagramReelUrl,
          },
          instagramCarousel: {
            status: result.instagramCarouselStatus,
            url: result.instagramCarouselUrl,
          },
          threads: {
            status: result.threadsStatus,
          },
          reelFilename: result.reelFilename,
          carouselSlides: result.carouselFilenames?.length ?? 0,
          reason: result.reason,
          previewUrls: result.reelFilename
            ? {
                reelMp4: `${publicApiBaseLocal()}/reels/${result.reelFilename}`,
                carouselSlides: result.carouselFilenames?.map(
                  (fn) => `${publicApiBaseLocal()}/reels/${fn}`,
                ),
              }
            : null,
        },
      };
    } catch (err) {
      // Admin endpoint so we can include a categorized hint without
      // leaking provider keys. The raw error stays in server logs.
      request.log.error({ err }, "social-fire-now pipeline failed");
      reply.code(500);
      const msg = ((err as Error).message ?? "").toLowerCase();
      // Match against substrings the providers commonly include in
      // their error bodies — keep these broad so we don't fall
      // through to "pipeline failed" for the common cases.
      const category =
        msg.includes("ffmpeg") || msg.includes("encode") || msg.includes("xfade") || msg.includes("rendering") ? "video render"
        : msg.includes("twitter") || msg.includes("x api") || msg.includes("x.com") || msg.includes("oauth") || msg.includes("403 forbidden") ? "X (Twitter) upload"
        : msg.includes("youtube") || msg.includes("google api") || msg.includes("quota") ? "YouTube upload"
        : msg.includes("bluesky") || msg.includes("bsky") || msg.includes("at://") || msg.includes("at protocol") ? "Bluesky upload"
        : msg.includes("instagram") || msg.includes("threads.net") || msg.includes("ig_") || msg.includes("meta graph") || msg.includes("graph.facebook.com") ? "Instagram/Threads upload"
        : msg.includes("openai") || msg.includes("anthropic") || msg.includes("claude") || msg.includes("gemini") || msg.includes("gpt") ? "AI provider"
        : msg.includes("resend") || msg.includes("smtp") || msg.includes("email") ? "email send"
        : "pipeline";
      return { error: `${category} failed — check server logs for details`, category };
    }
  });

  app.post<{ Params: { id: string } }>(
    "/reddit-drafts/:id/post",
    async (request, reply) => {
      const { id } = request.params;
      const draft = await prisma.redditDraft.findUnique({ where: { id } });
      if (!draft) {
        reply.code(404);
        return { error: "draft not found" };
      }
      if (draft.status !== "pending") {
        reply.code(409);
        return { error: `draft is already ${draft.status}` };
      }
      // Lazy-import to keep the Reddit OAuth path out of cold-boot
      // when nobody's actually using it.
      const { submitReddit } = await import("../services/social/redditClient");
      const result = await submitReddit({
        subreddit: draft.subreddit,
        title: draft.title,
        body: draft.body,
      });
      if (result.status === "sent") {
        await prisma.redditDraft.update({
          where: { id },
          data: {
            status: "posted",
            redditUrl: result.url,
            redditId: result.id,
            postedAt: new Date(),
            errorMsg: null,
          },
        });
        return { data: { status: "posted", url: result.url, id: result.id } };
      }
      // Record the error so the admin sees WHY it failed — and so a
      // second click on the same draft doesn't silently retry without
      // visibility.
      await prisma.redditDraft.update({
        where: { id },
        data: { errorMsg: result.reason ?? "unknown error" },
      });
      reply.code(502);
      return { error: result.reason ?? "reddit submit failed" };
    },
  );
}

// ----------------------------------------------------------------------------
// Pick-grading helpers used by /results
//
// We don't persist sportsbook lines at pick time, so we grade each pick
// against the LEAGUE-AVERAGE total (226) for totals, and against the model's
// own implied margin / win-prob for spread / moneyline. The "lean" is what
// our model would have recommended at the time; the "result" says whether
// reality matched.
// ----------------------------------------------------------------------------

const LEAGUE_AVG_TOTAL = 226;

function buildTotalRow(predictedTotal: number, actualTotal: number) {
  // Lean is OVER if our prediction was meaningfully above the league avg,
  // UNDER if below, otherwise no clear lean.
  const dev = predictedTotal - LEAGUE_AVG_TOTAL;
  const lean: "over" | "under" | "neutral" =
    dev > 1.5 ? "over" : dev < -1.5 ? "under" : "neutral";
  let result: "won" | "lost" | "push" | "no_pick" = "no_pick";
  if (lean !== "neutral") {
    if (actualTotal > LEAGUE_AVG_TOTAL) result = lean === "over" ? "won" : "lost";
    else if (actualTotal < LEAGUE_AVG_TOTAL) result = lean === "under" ? "won" : "lost";
    else result = "push";
  }
  const error = predictedTotal - actualTotal;
  return {
    predicted: round1(predictedTotal),
    actual: actualTotal,
    error: round1(error), // signed: + = model was high
    referenceLine: LEAGUE_AVG_TOTAL,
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
  const favorite = predictedHomeMargin > 0 ? homeAbbr : awayAbbr;
  const dog = predictedHomeMargin > 0 ? awayAbbr : homeAbbr;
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
    pickTeam: string; // team the model recommends betting
    pickLine: number; // signed line for the picked team, e.g. -11.5
    edgePoints: number; // model margin minus what's needed to cover
    result: "won" | "lost" | "push";
  } = null;
  if (bookSpreadHome != null && bookSpreadBook) {
    // Model edge from the home team's perspective: how many points the model
    // expects home to outperform the line by. Positive = take home, negative
    // = take away, near-zero = no edge (still grade as a bet on home in this
    // edge case, since the user wants a verdict either way).
    const homeEdge = predictedHomeMargin - bookSpreadHome;
    const pickHome = homeEdge >= 0;
    const pickTeam = pickHome ? homeAbbr : awayAbbr;
    const pickLine = pickHome ? bookSpreadHome : -bookSpreadHome;
    // To cover, the picked side's actual margin must beat its line.
    const pickedSideMargin = pickHome ? actualHomeMargin : -actualHomeMargin;
    const cover = pickedSideMargin + pickLine; // positive = covered, 0 = push
    const result: "won" | "lost" | "push" =
      Math.abs(cover) < 0.0001 ? "push" : cover > 0 ? "won" : "lost";
    ats = {
      book: bookSpreadBook,
      homeSpread: round1(bookSpreadHome),
      pickTeam,
      pickLine: round1(pickLine),
      edgePoints: round1(Math.abs(homeEdge)),
      result,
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

// Re-export the shared missing-table predicate so the existing call
// sites in this file keep working unchanged. The implementation lives
// in services/util/schemaErrors.ts now that a second caller
// (bestBetsSnapshot) needs the same check.

// Base URL of the deployed backend, used to build preview URLs for
// the admin "fire now" endpoint's asset links. Falls back to the
// known prod hostname; in staging/dev set PUBLIC_API_BASE on the
// App Service config.
function publicApiBaseLocal(): string {
  const fromEnv = process.env.PUBLIC_API_BASE;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  return "https://api.hoopsniper.app";
}

// ----------------------------------------------------------------------------
// Preview email rendering. Three tweet variants side-by-side with the
// reel PNG attachment description. Plain HTML — works in every mail
// client (Gmail, Outlook, Apple Mail) without needing fancy CSS.
// ----------------------------------------------------------------------------

interface RenderedVariantBrief {
  variant: string;
  utmCampaign: string;
  text: string;
}

function renderPreviewHtml(
  variants: RenderedVariantBrief[],
  todaysVariant: string,
  reelAttached: boolean,
): string {
  const cards = variants
    .map((v) => {
      const isToday = v.variant === todaysVariant;
      const label = labelForVariant(v.variant);
      return `
        <div style="background:#161b29;border:1px solid ${isToday ? "#22d3ee" : "#2a2f44"};border-radius:10px;padding:18px 20px;margin-bottom:14px;">
          <div style="display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px;">
            <div style="font-size:12px;color:#aab1c5;letter-spacing:1.5px;font-weight:700;">
              ${escapeHtmlPreview(v.variant.toUpperCase())} · ${escapeHtmlPreview(label)}
              ${isToday ? '<span style="color:#22d3ee;margin-left:8px;">↓ FIRING TODAY</span>' : ""}
            </div>
            <div style="font-size:11px;color:#6c7691;font-family:ui-monospace,monospace;">
              utm=${escapeHtmlPreview(v.utmCampaign)}
            </div>
          </div>
          <pre style="background:#0b0e16;color:#f4f6fb;padding:14px 16px;border-radius:8px;font-family:ui-monospace,Menlo,monospace;font-size:13px;line-height:1.5;white-space:pre-wrap;margin:0;">${escapeHtmlPreview(v.text)}</pre>
        </div>
      `;
    })
    .join("");

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#0b0e16;color:#f4f6fb;font-family:-apple-system,Segoe UI,Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b0e16;">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" width="680" cellspacing="0" cellpadding="0" style="max-width:680px;">
        <tr><td style="padding-bottom:18px;border-bottom:1px solid #2a2f44;">
          <h1 style="font-size:24px;color:#22d3ee;margin:0;letter-spacing:3px;font-weight:800;">HOOP SNIPER · SOCIAL PREVIEW</h1>
          <p style="font-size:14px;color:#aab1c5;margin:6px 0 0 0;line-height:1.5;">
            Three tweet/Bluesky variants from tonight's slate. The variant marked
            <strong style="color:#22d3ee;">FIRING TODAY</strong> is what the 14:00 CT cron will actually send.
            UTM tags are baked into each variant's outbound URL so traffic
            attribution lines up in analytics.
          </p>
        </td></tr>
        <tr><td style="padding-top:20px;">
          ${cards}
        </td></tr>
        <tr><td style="padding-top:18px;border-top:1px solid #2a2f44;">
          <h2 style="font-size:14px;color:#22d3ee;letter-spacing:2px;font-weight:700;margin:0 0 6px 0;">REEL PREVIEW</h2>
          <p style="font-size:13px;color:#aab1c5;margin:0;line-height:1.5;">
            ${reelAttached
              ? "Attached: <strong>hoopsniper-reel-preview.png</strong> — the 1080×1920 keyframe the video pipeline will render. The actual mp4 adds a slow 1.0→1.14× Ken Burns zoom over 6 seconds for motion."
              : "Reel render failed on the host (likely a missing @resvg/resvg-js native binding). Image-text variants above are still accurate; the visual will land once the binding is installed."}
          </p>
        </td></tr>
        <tr><td style="padding-top:18px;">
          <p style="font-size:11px;color:#6c7691;line-height:1.6;margin:0;">
            A/B testing: variant rotates daily by date (day mod 3). After 2 weeks
            of data, the Admin tab's "Variant performance" section shows clicks
            and engagement per variant. Best performer becomes the new default.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function renderPreviewText(
  variants: RenderedVariantBrief[],
  todaysVariant: string,
): string {
  const lines: string[] = [
    "Hoop Sniper — Social preview",
    "",
  ];
  for (const v of variants) {
    const isToday = v.variant === todaysVariant ? " ← FIRING TODAY" : "";
    lines.push(`── ${v.variant.toUpperCase()} · ${labelForVariant(v.variant)}${isToday} ──`);
    lines.push(`utm=${v.utmCampaign}`);
    lines.push("");
    lines.push(v.text);
    lines.push("");
  }
  lines.push("Reel preview attached (when the render path succeeds).");
  return lines.join("\n");
}

function labelForVariant(v: string): string {
  if (v === "v-a") return "MODEL CALL (data-forward)";
  if (v === "v-b") return "EDGE STORY (narrative)";
  if (v === "v-c") return "CONFIDENCE TIER (strength-led)";
  return v;
}

function escapeHtmlPreview(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
