import { FastifyInstance } from "fastify";
import prisma from "../db";
import { aggregateMatchup } from "../services/analytics/matchup";
import {
  fetchNbaSeasonMatchup,
  toMatchupResult,
  NbaMatchupAggregate,
} from "../services/ingest/nbaSeasonMatchup";

function extractNbaPlayerId(externalId: string | null | undefined): number | null {
  if (!externalId) return null;
  const m = externalId.match(/^nba_player_(\d+)$/);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isFinite(id) ? id : null;
}

// Aggregate PlayerDefenderMatchup rows (our locally-ingested
// boxscorematchupsv3 data) into the same shape NBA's live
// leagueseasonmatchups endpoint returns. With ~60% game coverage from
// the backfill, this hits for nearly every star pair the user picks
// — and it's instant (no API call), spans multiple seasons, and
// includes playoff games which the live endpoint does NOT include
// when querying Regular Season only. Returns null when zero rows
// exist for the pair so callers can fall through to the live API.
async function aggregateLocalMatchup(
  offPlayerId: string,
  defPlayerId: string,
): Promise<{ agg: NbaMatchupAggregate; rowCount: number; seasons: string[] } | null> {
  const rows = await prisma.playerDefenderMatchup.findMany({
    where: { shooterId: offPlayerId, defenderId: defPlayerId },
    select: {
      partialPossessions: true,
      points: true,
      fga: true,
      fgm: true,
      threesAttempted: true,
      threesMade: true,
      assists: true,
      turnovers: true,
      blocks: true,
      matchupMinutes: true,
      game: { select: { season: true } },
    },
  });
  if (rows.length === 0) return null;
  let matchupMinutes = 0;
  let partialPoss = 0;
  let playerPoints = 0;
  let fgm = 0;
  let fga = 0;
  let fg3m = 0;
  let fg3a = 0;
  let assists = 0;
  let turnovers = 0;
  let blocks = 0;
  const seasonSet = new Set<string>();
  for (const r of rows) {
    matchupMinutes += r.matchupMinutes;
    partialPoss += r.partialPossessions;
    playerPoints += r.points;
    fgm += r.fgm;
    fga += r.fga;
    fg3m += r.threesMade;
    fg3a += r.threesAttempted;
    assists += r.assists;
    turnovers += r.turnovers;
    blocks += r.blocks;
    if (r.game.season) seasonSet.add(r.game.season);
  }
  const agg: NbaMatchupAggregate = {
    gamesPlayed: rows.length,
    matchupMinutes,
    partialPoss,
    playerPoints,
    teamPoints: 0, // not stored in PlayerDefenderMatchup; unused downstream
    fgm,
    fga,
    fgPct: fga > 0 ? fgm / fga : 0,
    fg3m,
    fg3a,
    fg3Pct: fg3a > 0 ? fg3m / fg3a : 0,
    assists,
    turnovers,
    blocks,
  };
  return {
    agg,
    rowCount: rows.length,
    seasons: [...seasonSet].sort(),
  };
}

// Generate the season strings to walk through when the local DB has
// nothing AND the current-season NBA call also returns empty. We try
// the current season first (already attempted by the caller before
// this list is consulted), then walk back two seasons. NBA's
// leagueseasonmatchups serves data going back to ~2017-18.
function fallbackSeasons(now: Date = new Date()): string[] {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const startYear = month >= 8 ? year : year - 1;
  return [startYear - 1, startYear - 2, startYear - 3].map((y) => {
    const endSuffix = String((y + 1) % 100).padStart(2, "0");
    return `${y}-${endSuffix}`;
  });
}

export async function matchupRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/matchups — head-to-head matchup aggregates
  app.get("/", async (request, reply) => {
    const { offPlayer, defPlayer, from, to } = request.query as {
      offPlayer?: string;
      defPlayer?: string;
      from?: string;
      to?: string;
    };

    if (!offPlayer || !defPlayer) {
      return reply.status(400).send({
        error: true,
        message: "offPlayer and defPlayer query params are required",
        statusCode: 400,
      });
    }

    const dateFilter: { createdAt?: { gte?: Date; lte?: Date } } = {};
    if (from) dateFilter.createdAt = { ...dateFilter.createdAt, gte: new Date(from) };
    if (to) dateFilter.createdAt = { ...dateFilter.createdAt, lte: new Date(to) };

    // Strategy (in order of preference):
    //   1. Local Shot table with defenderId — only populated if NBA's
    //      PBP feed tagged shots with defender (it doesn't, so this
    //      almost never hits, but harmless to try).
    //   2. Local PlayerDefenderMatchup aggregate — primary path. We
    //      have ~250k rows from the backfill spanning multi-season,
    //      including playoffs. Hits for almost every star pair.
    //   3. NBA leagueseasonmatchups for current season Regular Season.
    //   4. NBA leagueseasonmatchups for current season Playoffs.
    //   5. Walk back through previous seasons (Regular Season).
    //   6. Empty + diagnostic.

    const contestedShots = await prisma.shot.findMany({
      where: {
        playerId: offPlayer,
        defenderId: defPlayer,
        ...dateFilter,
      },
      select: {
        made: true,
        shotType: true,
        shotZone: true,
        shotDistance: true,
        x: true,
        y: true,
      },
    });

    if (contestedShots.length > 0) {
      const result = aggregateMatchup(offPlayer, defPlayer, contestedShots);
      reply.header("Cache-Control", "public, max-age=60");
      return { data: { ...result, source: "local" } };
    }

    // Primary: aggregate our locally-ingested PlayerDefenderMatchup
    // data. Multi-season, instant, includes playoffs.
    const localAgg = await aggregateLocalMatchup(offPlayer, defPlayer);
    if (localAgg && (localAgg.agg.fga > 0 || localAgg.agg.partialPoss > 0 || localAgg.agg.playerPoints > 0)) {
      const result = toMatchupResult(offPlayer, defPlayer, localAgg.agg);
      reply.header("Cache-Control", "public, max-age=300");
      return {
        data: {
          ...result,
          source: "local-aggregate",
          gamesPlayed: localAgg.rowCount,
          // Surface the seasons covered so the UI can show a hint
          // like "12 games · 2023-24, 2024-25, 2025-26"
          seasons: localAgg.seasons,
        },
      };
    }

    // Live fallback — hit NBA Stats season matchups if both players have NBA ids.
    const [off, def] = await Promise.all([
      prisma.player.findUnique({ where: { id: offPlayer }, select: { externalId: true } }),
      prisma.player.findUnique({ where: { id: defPlayer }, select: { externalId: true } }),
    ]);
    const offNba = extractNbaPlayerId(off?.externalId);
    const defNba = extractNbaPlayerId(def?.externalId);

    let fallbackReason: string | undefined;
    if (offNba != null && defNba != null) {
      // Try a series of (season, seasonType) combinations. First hit
      // wins. Each call is throttled inside fetchNbaSeasonMatchup so
      // we don't hammer stats.nba.com.
      const attempts: { season?: string }[] = [
        {}, // current season (default), Regular Season
        ...fallbackSeasons().map((season) => ({ season })),
      ];
      for (const a of attempts) {
        try {
          const status = await fetchNbaSeasonMatchup(offNba, defNba, a);
          if (status.kind === "ok") {
            const result = toMatchupResult(offPlayer, defPlayer, status.data);
            reply.header("Cache-Control", "public, max-age=300");
            return {
              data: {
                ...result,
                source: "nba-live",
                liveSeason: a.season ?? "current",
              },
            };
          }
          if (status.kind === "blocked") {
            // Fatal — stop walking seasons, NBA is throttling us.
            request.log.warn(
              { status: status.status, body: status.body, offNba, defNba },
              "NBA stats blocked request",
            );
            fallbackReason =
              `NBA Stats blocked the request (HTTP ${status.status}). ` +
              "stats.nba.com often rejects requests from cloud/VPN IPs. " +
              "Try running the backend on a residential connection, or proxy through nba.com cookies.";
            break;
          }
          if (status.kind === "shape-unknown") {
            fallbackReason = `NBA Stats response shape unrecognized (sets: ${status.sets.join(", ")}).`;
            break;
          }
          // kind === "empty" — keep walking.
          if (!fallbackReason) {
            fallbackReason = `NBA Stats returned no rows for this pair across ${attempts.length} seasons. Off id=${offNba}, Def id=${defNba}.`;
          }
        } catch (err) {
          // Node.js fetch ("undici") wraps the underlying network
          // error in `err.cause`. Surface the cause so we can tell
          // DNS / TLS / connect-refused / aborted apart from each
          // other in the logs. The user-facing message stays soft.
          const e = err as Error & { cause?: { code?: string; message?: string } };
          request.log.warn(
            {
              err,
              cause: e.cause,
              causeCode: e.cause?.code,
              causeMessage: e.cause?.message,
            },
            "NBA season matchup fallback failed",
          );
          // Most common: ENOTFOUND (DNS) or ECONNREFUSED / ETIMEDOUT
          // when NBA.com IP-throttles us, or UND_ERR_CONNECT_TIMEOUT
          // on slow handshake. Map to friendly messages.
          const code = e.cause?.code ?? "";
          let friendly: string;
          if (code === "ENOTFOUND") {
            friendly = "Couldn't reach stats.nba.com (DNS failure). Check your network connection.";
          } else if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code.includes("TIMEOUT")) {
            friendly = "stats.nba.com isn't responding (likely IP-throttled by NBA after recent ingests). Try again in 30 minutes.";
          } else if (code === "UND_ERR_SOCKET" || code === "ECONNRESET") {
            friendly = "Connection to stats.nba.com was reset mid-request. Could be transient — refresh and retry.";
          } else {
            friendly = `NBA Stats request failed (${e.cause?.message ?? e.message}).`;
          }
          fallbackReason =
            "These two players haven't crossed in our local matchup data yet. " + friendly;
          break;
        }
      }
    } else {
      fallbackReason =
        "One or both players aren't mapped to an NBA Stats id (externalId missing nba_player_* prefix). " +
        "Re-run POST /api/ingest/nba-rosters.";
    }

    const empty = aggregateMatchup(offPlayer, defPlayer, []);
    reply.header("Cache-Control", "public, max-age=60");
    return { data: { ...empty, source: "empty", reason: fallbackReason } };
  });
}
