import { FastifyInstance } from "fastify";
import prisma from "../db";
import { getShotAggregation } from "../services/analytics/shotAggregation";
import { computeOnOff } from "../services/analytics/onoff";
import { ingestGamePlayByPlay } from "../services/ingest/nbaPlayByPlay";

export async function playerRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/players — paginated list with basic stats
  app.get("/", async (request) => {
    const { page = "1", limit = "25", search } = request.query as {
      page?: string;
      limit?: string;
      search?: string;
    };
    const take = Math.min(parseInt(limit, 10) || 25, 1000);
    const skip = (Math.max(parseInt(page, 10) || 1, 1) - 1) * take;

    // Tokenize on whitespace so "santi al" matches "Santi Aldama"
    // (firstName matches "santi", lastName contains "al"). The earlier
    // single-substring check failed any multi-word query because no
    // single column held the joined string. Each token must match
    // firstName OR lastName (case-insensitive `contains`); all tokens
    // must match somewhere — that's "AND of ORs". Empty or whitespace-
    // only searches fall through to the unfiltered list.
    const tokens = (search ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const where =
      tokens.length > 0
        ? {
            AND: tokens.map((token) => ({
              OR: [
                { firstName: { contains: token, mode: "insensitive" as const } },
                { lastName: { contains: token, mode: "insensitive" as const } },
              ],
            })),
          }
        : {};

    const [players, total] = await Promise.all([
      prisma.player.findMany({
        where,
        include: {
          team: { select: { name: true, abbreviation: true } },
          _count: { select: { shots: true } },
        },
        skip,
        take,
        orderBy: { lastName: "asc" },
      }),
      prisma.player.count({ where }),
    ]);

    return {
      data: players,
      pagination: { page: parseInt(page, 10) || 1, limit: take, total, totalPages: Math.ceil(total / take) },
    };
  });

  // GET /api/players/:id — profile with season totals and shot summary
  app.get<{ Params: { id: string } }>("/:id", async (request, reply) => {
    const { id } = request.params;

    const player = await prisma.player.findUnique({
      where: { id },
      include: {
        team: true,
      },
    });

    if (!player) {
      return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
    }

    // Season totals — three sources, in priority order:
    //   1. PlayerGameLog box-score rows (sum of actual game-by-game
    //      points/rebs/ast — includes free throws, the real number)
    //   2. PlayerStats.season scope (NBA.com per-game averages × games)
    //   3. Shot-table fallback (only meaningful for FG points; misses FTs)
    //
    // The shot-table fallback was the original implementation but it
    // shipped with a bug: shot_type values are "2PT Field Goal" /
    // "3PT Field Goal" in the DB, not "2PT" / "3PT", so the exact-match
    // filters always returned 0. Even with that fixed, shots-derived
    // points exclude free throws (about 6+ PPG for many stars). Real
    // game logs are the right source when we have them.
    const [logAgg, seasonStat, madeCount, totalShots, made2pt, made3pt] = await Promise.all([
      prisma.playerGameLog.aggregate({
        where: { playerId: id, minutes: { gt: 0 } },
        _sum: { points: true, rebounds: true, assists: true, threesMade: true },
        _count: true,
      }),
      prisma.playerStats.findFirst({
        where: { playerId: id, scope: "season" },
        select: { gamesPlayed: true, pointsPerGame: true, reboundsPerGame: true, assistsPerGame: true, threesMadePerGame: true },
      }),
      prisma.shot.count({ where: { playerId: id, made: true } }),
      prisma.shot.count({ where: { playerId: id } }),
      prisma.shot.count({ where: { playerId: id, made: true, shotType: { startsWith: "2PT" } } }),
      prisma.shot.count({ where: { playerId: id, made: true, shotType: { startsWith: "3PT" } } }),
    ]);

    const logGames = logAgg._count ?? 0;
    const logPoints = logAgg._sum.points ?? 0;
    const logRebounds = logAgg._sum.rebounds ?? 0;
    const logAssists = logAgg._sum.assists ?? 0;
    const logThrees = logAgg._sum.threesMade ?? 0;

    let totalPoints: number;
    let totalRebounds: number;
    let totalAssists: number;
    let totalThrees: number;
    let pointsSource: "game_logs" | "season_avg" | "shots_fallback";
    if (logGames > 0 && logPoints > 0) {
      totalPoints = logPoints;
      totalRebounds = logRebounds;
      totalAssists = logAssists;
      totalThrees = logThrees;
      pointsSource = "game_logs";
    } else if (seasonStat && seasonStat.gamesPlayed > 0 && seasonStat.pointsPerGame > 0) {
      totalPoints = Math.round(seasonStat.pointsPerGame * seasonStat.gamesPlayed);
      totalRebounds = Math.round(seasonStat.reboundsPerGame * seasonStat.gamesPlayed);
      totalAssists = Math.round(seasonStat.assistsPerGame * seasonStat.gamesPlayed);
      totalThrees = Math.round((seasonStat.threesMadePerGame ?? 0) * seasonStat.gamesPlayed);
      pointsSource = "season_avg";
    } else {
      // Shots-only fallback: missing free throws, but better than 0
      // when the player has shot-chart data but no NBA.com or log data.
      totalPoints = made2pt * 2 + made3pt * 3;
      totalRebounds = 0;
      totalAssists = 0;
      totalThrees = made3pt;
      pointsSource = "shots_fallback";
    }

    return {
      data: {
        ...player,
        seasonTotals: {
          totalShots,
          shotsMade: madeCount,
          fgPct: totalShots > 0 ? madeCount / totalShots : 0,
          totalPoints,
          totalRebounds,
          totalAssists,
          totalThrees,
          made2pt,
          made3pt,
          gamesLogged: logGames,
          // Tells the frontend which source produced the totals so
          // the UI can show a small "season averages" or "shots only"
          // badge when we don't have the box-score data.
          pointsSource,
        },
      },
    };
  });

  // GET /api/players/:id/shotchart — aggregated shot bins
  //
  // Optional `defenderId` narrows to shots taken in games where THIS
  // defender primary-guarded the shooter (per `PlayerDefenderMatchup`,
  // populated from NBA's `boxscorematchupsv3` endpoint).
  //
  // ⚠ Important caveat re: granularity: NBA's PBP feed does NOT tag each
  // individual shot with a defender ID — `Shot.defenderId` is unpopulated
  // in our schema. The closest signal we have is the per-game matchup
  // aggregate, which tells us the defender guarded the shooter for N
  // partial possessions in a given game. So the defender-filtered chart
  // shows ALL shots the offensive player took in games where the chosen
  // defender meaningfully guarded them — not literally shots taken with
  // that defender on him. The frontend communicates this nuance.
  //
  // We also cap to games where matchupMinutes ≥ 1.0 OR partialPossessions
  // ≥ 5 — under that threshold the defender barely saw the shooter and
  // the shots are just noise.
  app.get<{ Params: { id: string } }>("/:id/shotchart", async (request, reply) => {
    const { id } = request.params;
    const { season, zone = "hex", minAttempts = "1", defenderId } = request.query as {
      season?: string;
      zone?: string;
      minAttempts?: string;
      defenderId?: string;
    };

    const player = await prisma.player.findUnique({ where: { id } });
    if (!player) {
      return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
    }

    let gameIdFilter: string[] | undefined;
    let matchupGameCount = 0;
    let matchupFga = 0;
    let matchupFgm = 0;
    let matchupThreesAttempted = 0;
    let matchupThreesMade = 0;
    let matchupPoints = 0;
    let matchupMinutes = 0;
    if (defenderId) {
      const matchups = await prisma.playerDefenderMatchup.findMany({
        where: {
          shooterId: id,
          defenderId,
          OR: [
            { matchupMinutes: { gte: 1.0 } },
            { partialPossessions: { gte: 5 } },
          ],
        },
        select: {
          gameId: true,
          fga: true,
          fgm: true,
          threesAttempted: true,
          threesMade: true,
          points: true,
          matchupMinutes: true,
          partialPossessions: true,
        },
      });
      gameIdFilter = matchups.map((m) => m.gameId);
      matchupGameCount = matchups.length;
      matchupFga = matchups.reduce((acc, m) => acc + m.fga, 0);
      matchupFgm = matchups.reduce((acc, m) => acc + m.fgm, 0);
      matchupThreesAttempted = matchups.reduce((acc, m) => acc + m.threesAttempted, 0);
      matchupThreesMade = matchups.reduce((acc, m) => acc + m.threesMade, 0);
      matchupPoints = matchups.reduce((acc, m) => acc + m.points, 0);
      matchupMinutes = matchups.reduce((acc, m) => acc + m.matchupMinutes, 0);
    }

    // Empty filter → no qualifying matchup games → return empty result
    // immediately so the chart shows the empty state.
    if (defenderId && (!gameIdFilter || gameIdFilter.length === 0)) {
      reply.header("Cache-Control", "public, max-age=60");
      return {
        data: {
          mode: zone as "hex" | "zone",
          bins: [],
          zones: [],
          filteredByDefender: true,
          defenderShotCount: 0,
          matchupGameCount: 0,
          matchupFga: 0,
          matchupFgm: 0,
          matchupThreesAttempted: 0,
          matchupThreesMade: 0,
          matchupPoints: 0,
          matchupMinutes: 0,
        },
      };
    }

    const shots = await prisma.shot.findMany({
      where: {
        playerId: id,
        ...(season ? { game: { season } } : {}),
        ...(gameIdFilter ? { gameId: { in: gameIdFilter } } : {}),
      },
      select: { x: true, y: true, made: true, shotType: true, shotZone: true, shotDistance: true },
    });

    const result = getShotAggregation(shots, {
      mode: zone as "hex" | "zone",
      minAttempts: parseInt(minAttempts, 10) || 1,
    });

    // Cache aggregated endpoint for 60 seconds
    reply.header("Cache-Control", "public, max-age=60");
    // Return raw shot coordinates ONLY when defender-filtered (May 2026
    // shot-chart fix). The matchup-explorer view aggregates 10-30 raw
    // shots into 3-5 hex bins, which made the on-screen "10 shots"
    // count not match the 3 visible hexagons. Surfacing the raw
    // coordinates lets the frontend render individual shot dots so
    // the chart and count align. We don't return raw shots in the
    // unfiltered case (full-season chart, ~700+ shots/star) — that
    // would balloon payload size and the hex aggregation IS the right
    // visualization at that scale.
    return {
      data: {
        ...result,
        filteredByDefender: !!defenderId,
        defenderShotCount: shots.length,
        matchupGameCount,
        // Matchup-level totals from PlayerDefenderMatchup. These are
        // the AUTHORITATIVE shots-against-this-defender numbers (from
        // NBA's boxscorematchupsv3 endpoint). When `defenderShotCount`
        // (Shot table rows in the matchup games) ≠ matchupFga, it
        // means PBP shot ingest is incomplete for some of the games.
        // The frontend surfaces this gap so users aren't confused
        // when the chart has fewer dots than the header count.
        matchupFga,
        matchupFgm,
        matchupThreesAttempted,
        matchupThreesMade,
        matchupPoints,
        matchupMinutes,
        rawShots: defenderId ? shots : undefined,
      },
    };
  });

  // GET /api/players/:id/game-shots?gameId=... — raw shot list for a
  // single (player, game). Powers the "click a recent-games row →
  // isolate the shot chart to that game" interaction on the player
  // page. Returns each shot's coordinates + made/missed + shot type
  // so the frontend can render per-shot dots instead of aggregated
  // hex bins. Empty array when we have no PBP shot data for the
  // game (older games or games where shot ingest hasn't run yet).
  app.get<{
    Params: { id: string };
    Querystring: { gameId?: string };
  }>("/:id/game-shots", async (request, reply) => {
    const { id } = request.params;
    const { gameId } = request.query;
    if (!gameId) {
      return reply.status(400).send({
        error: true,
        message: "gameId query param is required",
        statusCode: 400,
      });
    }
    const shots = await prisma.shot.findMany({
      where: { playerId: id, gameId },
      select: {
        x: true,
        y: true,
        made: true,
        shotType: true,
        shotZone: true,
        shotDistance: true,
      },
    });
    reply.header("Cache-Control", "public, max-age=300");
    return { data: { gameId, shots } };
  });

  // POST /api/players/:id/game-shots/fetch — on-demand shot ingest
  // for a single game. Triggered by the frontend when the user clicks
  // a game in the recent-games list and no shot data exists in the DB
  // (which happens for ~10-30% of older games where the original
  // play-by-play scheduler tick failed or skipped). Calls
  // `ingestGamePlayByPlay(gameId)` synchronously, then returns the
  // freshly-ingested shots so the frontend can render the chart in
  // the same round-trip.
  //
  // Idempotent: ingestGamePlayByPlay upserts shot rows by (playerId,
  // gameId, eventId), so running it on a game we already have shots
  // for is a no-op write but still costs the NBA.com fetch — so we
  // short-circuit with the existing shots when present.
  app.post<{
    Params: { id: string };
    Querystring: { gameId?: string };
  }>("/:id/game-shots/fetch", async (request, reply) => {
    const { id } = request.params;
    const { gameId } = request.query;
    if (!gameId) {
      return reply.status(400).send({
        error: true,
        message: "gameId query param is required",
        statusCode: 400,
      });
    }
    // If we already have shots, return them immediately. Avoids the
    // NBA.com round-trip for games where the original ingest worked.
    const existing = await prisma.shot.findMany({
      where: { playerId: id, gameId },
      select: { x: true, y: true, made: true, shotType: true, shotZone: true, shotDistance: true },
    });
    if (existing.length > 0) {
      return { data: { gameId, shots: existing, source: "db" as const } };
    }
    // Trigger the ingest. Errors here typically mean NBA.com returned
    // a 404/410 (older games purged from their stats endpoint) or a
    // transient 5xx — return a structured error so the frontend can
    // tell the user "this game's PBP data isn't available from NBA.com."
    try {
      await ingestGamePlayByPlay(gameId);
    } catch (e) {
      // Log the raw error server-side (includes ENOTFOUND, 404, 502
      // etc.) but don't leak the upstream stack to the client. A generic
      // "not available right now" hint is enough for the UI to render
      // "shot chart unavailable for this game."
      request.log.warn({ err: e, gameId }, "NBA play-by-play ingest failed");
      return reply.status(502).send({
        error: true,
        message: "Shot data isn't available for this game right now. NBA.com may have purged it or be temporarily unreachable.",
        statusCode: 502,
      });
    }
    const fresh = await prisma.shot.findMany({
      where: { playerId: id, gameId },
      select: { x: true, y: true, made: true, shotType: true, shotZone: true, shotDistance: true },
    });
    return { data: { gameId, shots: fresh, source: "fetched" as const } };
  });

  // GET /api/players/:id/recent-games — per-game stat breakdown for the
  // player's last N games. Used by the player-prop pick-tile chart so the
  // user can verify the model's lean against actual recent production
  // (points / rebounds / assists / threes / minutes for each game). Defaults
  // to the last 5; capped at 20.
  app.get<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>(
    "/:id/recent-games",
    async (request, reply) => {
      const { id } = request.params;
      // Cap at 100 per page — enough to cover full season + playoffs
      // if anyone wants a giant page size, but the frontend pages by
      // 20 by default with Prev/Next navigation.
      const take = Math.min(Math.max(parseInt(request.query.limit ?? "20", 10) || 20, 1), 100);
      const skip = Math.max(parseInt(request.query.offset ?? "0", 10) || 0, 0);

      const player = await prisma.player.findUnique({
        where: { id },
        select: { id: true, firstName: true, lastName: true, teamId: true },
      });
      if (!player) {
        return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
      }

      // Filter ONCE — used for both the page query and the total count
      // so the pagination math (which controls Next-button enable
      // state) matches the data the user actually sees.
      const filter = {
        playerId: id,
        minutes: { gt: 0 },
        game: {
          homeScore: { not: null },
          awayScore: { not: null },
        },
      };
      const total = await prisma.playerGameLog.count({ where: filter });
      const logs = await prisma.playerGameLog.findMany({
        // Drop DNP rows AND in-progress games. Two filters:
        //   - minutes > 0: drops rest-day / scratch / never-on-floor
        //     rows that NBA.com sometimes emits with 0 minutes; those
        //     would show as empty bars and skew last-N averages.
        //   - game.homeScore + awayScore not null: drops in-progress
        //     games whose partial PlayerGameLog row got ingested
        //     mid-game. Without this filter, a player chart can show
        //     "tonight: 12 pts" for a game still in the 2nd quarter —
        //     misleading since the user can no longer place a bet on
        //     it AND the partial total isn't comparable to other rows
        //     (which are full-game totals). Better to hide the
        //     in-progress game entirely and re-add once it ends.
        where: filter,
        orderBy: { game: { date: "desc" } },
        take,
        skip,
        select: {
          points: true,
          rebounds: true,
          assists: true,
          threesMade: true,
          threesAttempted: true,
          minutes: true,
          fgMade: true,
          fgAttempted: true,
          ftMade: true,
          ftAttempted: true,
          steals: true,
          blocks: true,
          turnovers: true,
          personalFouls: true,
          offensiveReb: true,
          defensiveReb: true,
          plusMinus: true,
          game: {
            select: {
              id: true,
              date: true,
              homeTeamId: true,
              awayTeamId: true,
              homeScore: true,
              awayScore: true,
              homeTeam: { select: { abbreviation: true } },
              awayTeam: { select: { abbreviation: true } },
            },
          },
        },
      });

      // Compute summary averages across the window so the player page
      // can show "last N games" cards on the side without a second
      // round-trip. The frontend lets the user pick N (5/10/15/20/30)
      // and re-fetches with that limit; whatever rows we return here,
      // we average. Stats that came in null on older rows (steals,
      // blocks, etc., which only populate after a re-ingest with the
      // extended-fields code) are excluded from the denominator so
      // the average isn't dragged toward 0 when half the rows are
      // pre-backfill.
      const n = logs.length;
      const sumOptional = (sel: (l: typeof logs[number]) => number | null | undefined): { sum: number; count: number } => {
        let sum = 0;
        let count = 0;
        for (const l of logs) {
          const v = sel(l);
          if (typeof v === "number") {
            sum += v;
            count++;
          }
        }
        return { sum, count };
      };
      const avg = (sum: number, count: number): number =>
        count > 0 ? sum / count : 0;
      // Median estimator for per-game averages on counting stats.
      // Mean is too easily skewed by a single outlier game (a role
      // player who averages 10 PPG drops 40 once → mean jumps 4 PPG;
      // median is unmoved). The summary surfaces the *typical* per-
      // game line for the window, and median answers that question
      // more honestly than mean. Sums (window totals like FGM/FGA)
      // stay as sums — those are correctly cumulative and feed the
      // M/A/% display on the splits cards.
      const medianOf = (sel: (l: typeof logs[number]) => number | null | undefined): number => {
        const vals: number[] = [];
        for (const l of logs) {
          const v = sel(l);
          if (typeof v === "number") vals.push(v);
        }
        if (vals.length === 0) return 0;
        vals.sort((a, b) => a - b);
        const mid = Math.floor(vals.length / 2);
        return vals.length % 2 === 0 ? (vals[mid - 1] + vals[mid]) / 2 : vals[mid];
      };
      const medianOptional = (sel: (l: typeof logs[number]) => number | null | undefined): { value: number | null; count: number } => {
        const vals: number[] = [];
        for (const l of logs) {
          const v = sel(l);
          if (typeof v === "number") vals.push(v);
        }
        if (vals.length === 0) return { value: null, count: 0 };
        vals.sort((a, b) => a - b);
        const mid = Math.floor(vals.length / 2);
        const value = vals.length % 2 === 0 ? (vals[mid - 1] + vals[mid]) / 2 : vals[mid];
        return { value, count: vals.length };
      };
      const sumPts = logs.reduce((s, l) => s + l.points, 0);
      const sumReb = logs.reduce((s, l) => s + l.rebounds, 0);
      const sumAst = logs.reduce((s, l) => s + l.assists, 0);
      const sum3pm = logs.reduce((s, l) => s + l.threesMade, 0);
      const sumFgm = logs.reduce((s, l) => s + l.fgMade, 0);
      const sumFga = logs.reduce((s, l) => s + l.fgAttempted, 0);
      const sumFtm = logs.reduce((s, l) => s + l.ftMade, 0);
      const sumFta = logs.reduce((s, l) => s + l.ftAttempted, 0);
      const sumMin = logs.reduce((s, l) => s + l.minutes, 0);
      const sum3pa = sumOptional((l) => l.threesAttempted);
      const sumStl = sumOptional((l) => l.steals);
      const sumBlk = sumOptional((l) => l.blocks);
      const sumTov = sumOptional((l) => l.turnovers);
      const sumPf = sumOptional((l) => l.personalFouls);
      const sumPlusMinus = sumOptional((l) => l.plusMinus);
      // Medians for the per-game stat fields. Pre-computed once so
      // the summary block reads cleanly below.
      const medPts = medianOf((l) => l.points);
      const medReb = medianOf((l) => l.rebounds);
      const medAst = medianOf((l) => l.assists);
      const medStl = medianOptional((l) => l.steals);
      const medBlk = medianOptional((l) => l.blocks);
      const medTov = medianOptional((l) => l.turnovers);
      const medPf = medianOptional((l) => l.personalFouls);
      const medPlusMinus = medianOptional((l) => l.plusMinus);
      const med3pm = medianOf((l) => l.threesMade);
      const med3pa = medianOptional((l) => l.threesAttempted);
      const medFgm = medianOf((l) => l.fgMade);
      const medFga = medianOf((l) => l.fgAttempted);
      const medFtm = medianOf((l) => l.ftMade);
      const medFta = medianOf((l) => l.ftAttempted);

      // 3PA / 2P / 3P% are computed over the SUBSET of games that
      // have 3PA populated. When part of the window pre-dates the
      // extended-fields ingest, averaging over only-the-data-we-have
      // gives a real per-game number and keeps the 3P / 2P split
      // internally consistent (same denominator). The earlier "all
      // or nothing" rule was too strict — it left cells blank for
      // any window where even one row hadn't been re-ingested yet.
      const have3pa = sum3pa.count > 0;
      // Sums of FGM/FGA on JUST the rows that have 3PA, so 2P =
      // (FGM − 3PM) and 2PA = (FGA − 3PA) over a matched sample.
      let sumFgmOn3paRows = 0;
      let sumFgaOn3paRows = 0;
      let sum3pmOn3paRows = 0;
      for (const l of logs) {
        if (typeof l.threesAttempted === "number") {
          sumFgmOn3paRows += l.fgMade;
          sumFgaOn3paRows += l.fgAttempted;
          sum3pmOn3paRows += l.threesMade;
        }
      }
      const sum2pm = have3pa ? sumFgmOn3paRows - sum3pmOn3paRows : null;
      const sum2pa = have3pa ? sumFgaOn3paRows - sum3pa.sum : null;

      // True shooting needs FGA + 0.44 × FTA in the denominator. The
      // 0.44 accounts for FTAs that weren't a possession-ending shot
      // (and-1s, technicals). League-standard formula.
      const trueShootingDenom = sumFga + 0.44 * sumFta;
      const summary = {
        windowSize: n,
        // Per-game stats use the MEDIAN within the window — robust
        // to single-game outliers that previously made role players
        // with one 40-pt game look like 14-PPG scorers. The 2P/3P
        // splits use medians from the matched (3PA-populated)
        // subset for internal consistency.
        ppg: medPts,
        rpg: medReb,
        apg: medAst,
        spg: medStl.count > 0 ? medStl.value : null,
        bpg: medBlk.count > 0 ? medBlk.value : null,
        topg: medTov.count > 0 ? medTov.value : null,
        pfpg: medPf.count > 0 ? medPf.value : null,
        plusMinus: medPlusMinus.count > 0 ? medPlusMinus.value : null,
        // Minutes stay on the mean — the distribution is less spiky
        // and minutes is used as a usage cap, not a baseline.
        mpg: avg(sumMin, n),
        // Shot volume per game uses median for the same robustness
        // reason. The %s below still come from window TOTALS so they
        // match the "X/Y over N games" displayed on the splits cards.
        threesMadePerGame: med3pm,
        threesAttPerGame: have3pa ? med3pa.value : null,
        twosMadePerGame:
          have3pa && typeof med3pa.value === "number" ? medFgm - med3pm : null,
        twosAttPerGame:
          have3pa && typeof med3pa.value === "number" ? medFga - med3pa.value : null,
        fgMadePerGame: medFgm,
        fgAttPerGame: medFga,
        ftMadePerGame: medFtm,
        ftAttPerGame: medFta,
        // Percentages.
        fgPct: sumFga > 0 ? sumFgm / sumFga : null,
        threePct: have3pa && sum3pa.sum > 0 ? sum3pmOn3paRows / sum3pa.sum : null,
        twoPct: sum2pa != null && sum2pa > 0 && sum2pm != null ? sum2pm / sum2pa : null,
        ftPct: sumFta > 0 ? sumFtm / sumFta : null,
        truShootingPct: trueShootingDenom > 0 ? sumPts / (2 * trueShootingDenom) : null,
        // Whole-number window totals. The per-game fields above are
        // averages and read awkwardly for low-volume stats — "0.6/0.7
        // FT per game" looks broken even though it isn't. The splits
        // UI prefers totals ("9/13 FTs over 15 games") which are
        // unambiguously integers and match how a casual fan thinks
        // about shooting volume across a window.
        totals: {
          fgMade: sumFgm,
          fgAttempted: sumFga,
          threesMade: have3pa ? sum3pmOn3paRows : sum3pm, // match the % denominator
          threesAttempted: have3pa ? sum3pa.sum : null,
          twosMade: sum2pm,
          twosAttempted: sum2pa,
          ftMade: sumFtm,
          ftAttempted: sumFta,
          // Number of games each split's totals were summed over,
          // since 3P/2P only count rows with 3PA data.
          fgGames: n,
          threesGames: sum3pa.count,
          ftGames: n,
        },
        // Sample-size diagnostics. UI shows these as "n=6" badges
        // only when count < windowSize (partial sample) and hides the
        // badge entirely on full-coverage stats.
        coverage: {
          steals: sumStl.count,
          blocks: sumBlk.count,
          turnovers: sumTov.count,
          personalFouls: sumPf.count,
          plusMinus: sumPlusMinus.count,
          threesAttempted: sum3pa.count,
        },
      };

      // Newest-first stays newest-first here — the player page renders
      // a recent-games TABLE (most-recent at top, like ESPN). The
      // pickSelector chart uses the same endpoint and reads in date
      // order via the array index, so order at the source matters.
      // Frontend can still reverse if it wants chronological.
      const games = logs.map((l) => {
        const isHome = l.game.homeTeamId === player.teamId;
        const opponent = isHome ? l.game.awayTeam.abbreviation : l.game.homeTeam.abbreviation;
        // Win/loss: compare the player's team score to the opponent's.
        let result: "W" | "L" | null = null;
        if (l.game.homeScore != null && l.game.awayScore != null) {
          const playerTeamScore = isHome ? l.game.homeScore : l.game.awayScore;
          const opponentScore = isHome ? l.game.awayScore : l.game.homeScore;
          result = playerTeamScore > opponentScore ? "W" : "L";
        }
        return {
          gameId: l.game.id,
          date: l.game.date,
          opponent,
          isHome,
          result,
          teamScore: isHome ? l.game.homeScore : l.game.awayScore,
          opponentScore: isHome ? l.game.awayScore : l.game.homeScore,
          minutes: l.minutes,
          points: l.points,
          rebounds: l.rebounds,
          assists: l.assists,
          steals: l.steals,
          blocks: l.blocks,
          turnovers: l.turnovers,
          personalFouls: l.personalFouls,
          offensiveReb: l.offensiveReb,
          defensiveReb: l.defensiveReb,
          fgMade: l.fgMade,
          fgAttempted: l.fgAttempted,
          threesMade: l.threesMade,
          threesAttempted: l.threesAttempted,
          ftMade: l.ftMade,
          ftAttempted: l.ftAttempted,
          plusMinus: l.plusMinus,
          // Derived for convenience.
          threes: l.threesMade,
          pra: l.points + l.rebounds + l.assists,
        };
      });

      // Same 60s public cache the sibling aggregate endpoints
      // (/shotchart, /onoff) send — box-score rows only change when a
      // finished game's logs ingest, so a short shared cache absorbs
      // the pick-tile chart's repeat fetches without staleness risk.
      reply.header("Cache-Control", "public, max-age=60");
      return {
        data: {
          player: { id: player.id, name: `${player.firstName} ${player.lastName}` },
          games,
          summary,
          // Pagination metadata so the frontend can render Prev/Next
          // buttons + "Page X of Y" label without a second round-trip.
          // `total` is the count of all filter-passing rows in the DB
          // (across all pages); `offset`/`limit` echo what was requested
          // so the frontend doesn't need to track them separately.
          pagination: {
            offset: skip,
            limit: take,
            total,
            hasMore: skip + logs.length < total,
          },
        },
      };
    },
  );

  // GET /api/players/:id/onoff — on/off plus/minus metrics
  app.get<{ Params: { id: string } }>("/:id/onoff", async (request, reply) => {
    const { id } = request.params;
    const { from, to } = request.query as { from?: string; to?: string };

    const player = await prisma.player.findUnique({ where: { id } });
    if (!player) {
      return reply.status(404).send({ error: true, message: "Player not found", statusCode: 404 });
    }

    const dateFilter: { date?: { gte?: Date; lte?: Date } } = {};
    if (from) dateFilter.date = { ...dateFilter.date, gte: new Date(from) };
    if (to) dateFilter.date = { ...dateFilter.date, lte: new Date(to) };

    // Filter in Postgres, not JS (July 2026 perf audit). This used to
    // load the ENTIRE lineup_snapshots table per request and let
    // computeOnOff walk it — tens of thousands of rows over the wire
    // to use a few hundred. "On" stints are any snapshot whose CSV
    // lineup contains the player (the `contains` arms — also covers
    // pre-trade stints with an old team). "Off" stints only make sense
    // within the player's team's games, so we scope to those rather
    // than counting every league-wide game the player sat (which the
    // old full-table scan silently did, from the home team's
    // perspective — pure noise in the off-court denominator).
    // Most-recent-first + cap bounds the worst case; one team plays
    // ~2.5k stints a season, so the cap only bites on multi-season
    // backfills, and drops the oldest data first when it does.
    const SNAPSHOT_CAP = 25_000;
    const snapshots = await prisma.lineupSnapshot.findMany({
      where: {
        game: dateFilter,
        OR: [
          ...(player.teamId
            ? [
                { game: { homeTeamId: player.teamId } },
                { game: { awayTeamId: player.teamId } },
              ]
            : []),
          { homePlayers: { contains: id } },
          { awayPlayers: { contains: id } },
        ],
      },
      select: {
        homePlayers: true,
        awayPlayers: true,
        homePoints: true,
        awayPoints: true,
      },
      orderBy: { game: { date: "desc" } },
      take: SNAPSHOT_CAP,
    });

    const result = computeOnOff(id, snapshots);

    reply.header("Cache-Control", "public, max-age=60");
    return { data: result };
  });
}
