import { stopOnDatabaseOutage } from "../observability/databaseAvailability";
import { PrismaClient, Prisma } from "@prisma/client";
import prisma from "../../db";

/**
 * Pull per-game play-by-play from the NBA public CDN and extract shot events
 * into the Shot table. Powers the matchup analyzer's zone tendencies.
 *
 * Endpoint: https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_<gameId>.json
 * Same CDN as the schedule feed — no auth, no rate limiting worth speaking of.
 * Shape (abridged):
 *   { game: { gameId, actions: [ { actionNumber, actionType, shotResult,
 *     shotDistance, xLegacy, yLegacy, personId, teamId, period, clock,
 *     shotValue, ... }, ... ] } }
 *
 * Only "2pt" / "3pt" actions with coordinates are persisted. We use
 * `nba_shot_<gameId>_<actionNumber>` as the externalId so re-ingesting the
 * same game is fully idempotent.
 */

const PBP_URL = (nbaGameId: string) =>
  `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${nbaGameId}.json`;

interface RawAction {
  actionNumber: number;
  actionType?: string; // e.g. "2pt", "3pt", "Turnover", "Foul"
  subType?: string;
  shotResult?: string; // "Made" | "Missed"
  shotDistance?: number;
  xLegacy?: number;
  yLegacy?: number;
  personId?: number;
  teamId?: number;
  period?: number;
  clock?: string; // ISO 8601 duration e.g. "PT10M30.00S"
  shotValue?: number; // 2 | 3
}

interface RawPlayByPlay {
  game?: {
    gameId: string;
    actions: RawAction[];
  };
}

export interface PbpIngestOptions {
  fetchImpl?: typeof fetch;
}

export interface PbpIngestResult {
  gameId: string;
  nbaGameId: string;
  actionsSeen: number;
  shotsFetched: number;
  shotsWritten: number;
  shotsSkipped: number;
  skipReasons: {
    noCoords: number;
    unknownPlayer: number;
    unknownTeam: number;
    invalidShot: number;
  };
}

// Convert NBA's ISO-8601 duration clock ("PT10M30.00S") to "mm:ss".
function clockToMmSs(iso: string | undefined): string {
  if (!iso) return "";
  const m = iso.match(/PT(?:(\d+)M)?(?:([\d.]+)S)?/);
  if (!m) return "";
  const mins = m[1] ? parseInt(m[1], 10) : 0;
  const secsRaw = m[2] ? parseFloat(m[2]) : 0;
  const secs = Math.floor(secsRaw);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

// NBA's canonical basic shot zones, derived from legacy x/y (tenths of feet,
// basket at origin). Mirrors stats.nba.com's `SHOT_ZONE_BASIC`.
export function deriveShotZone(x: number, y: number, shotValue: number): string {
  const distFeet = Math.sqrt(x * x + y * y) / 10;
  // Corner threes: shots below the break with |x| near the sideline.
  if (shotValue === 3) {
    if (y < 92.5 && x <= -220) return "Left Corner 3";
    if (y < 92.5 && x >= 220) return "Right Corner 3";
    if (distFeet > 40) return "Backcourt";
    return "Above the Break 3";
  }
  // 2-pointers
  if (distFeet <= 4) return "Restricted Area";
  // Paint (non-RA): free-throw lane width is 16ft (x in [-80, 80])
  //   reaching to ~19ft from baseline (y < 142.5 accounting for basket offset).
  if (Math.abs(x) <= 80 && y < 142.5) return "In The Paint (Non-RA)";
  if (distFeet < 16) return "Mid-Range";
  return "Mid-Range"; // long 2 still mid-range
}

/**
 * Ingest shot events for a single Game row (identified by internal game.id).
 * Looks up the raw NBA gameId from externalId (`nbagame_<id>`), fetches the
 * PBP feed, and upserts Shot rows.
 */
export async function ingestGamePlayByPlay(
  gameId: string,
  opts: PbpIngestOptions = {},
): Promise<PbpIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;

  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { id: true, externalId: true, homeTeamId: true, awayTeamId: true },
  });
  if (!game) throw new Error(`game ${gameId} not found`);
  // Strip whichever prefix this game's externalId uses. We've ingested
  // games under two formats over the codebase's history:
  //   - "nbagame_0022400063" (current ingest format)
  //   - "nba_0022400063"     (older format from an earlier ingest pass)
  // Both wrap NBA Stats' true GameID (10-digit). Without normalizing,
  // every "nba_"-prefixed game fails with 403 because we'd send the
  // malformed prefix to NBA.com as the GameID query param. ~1200 of
  // the user's missing-shot games were stuck on this single bug.
  const nbaGameId = game.externalId.replace(/^(nbagame_|nba_)/, "");

  if (!/^\d{10}$/.test(nbaGameId)) throw new Error("Invalid NBA game identifier");

  // Same browser-impersonation headers as nbaStats.ts — NBA's CDN
  // started 403-ing the bot-shaped UAs in May 2026.
  const res = await fetchImpl(PBP_URL(nbaGameId), {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "application/json",
      Referer: "https://www.nba.com/",
      Origin: "https://www.nba.com",
    },
  });
  if (!res.ok) {
    throw new Error(`PBP fetch failed for ${nbaGameId}: ${res.status}`);
  }
  const json = (await res.json()) as RawPlayByPlay;
  if (json.game?.gameId != null && json.game.gameId !== nbaGameId) {
    throw new Error("Play-by-play belongs to a different game");
  }
  const actions = json.game?.actions ?? [];

  // A backfill visits many games. Resolve only the distinct shooters whose
  // events can be stored, using the same indexed IDs as the roster ingest.
  const attempts = actions.filter(a => {
    const type = (a.actionType ?? "").toLowerCase();
    return type === "2pt" || type === "3pt";
  });
  const shots = attempts.filter((a): a is RawAction & { xLegacy: number; yLegacy: number } =>
    Number.isFinite(a.xLegacy) && Number.isFinite(a.yLegacy));
  const shooterIds = new Set(shots.map(a => a.personId).filter(Number.isFinite));
  const [players, homeTeam, awayTeam] = await Promise.all([
    shooterIds.size ? prisma.player.findMany({
      where: { externalId: { in: Array.from(shooterIds, id => `nba_player_${id}`) } },
      select: { id: true, externalId: true, teamId: true },
    }) : [],
    prisma.team.findUnique({ where: { id: game.homeTeamId }, select: { id: true, externalId: true } }),
    prisma.team.findUnique({ where: { id: game.awayTeamId }, select: { id: true, externalId: true } }),
  ]);
  const playerByPersonId = new Map<number, { id: string; teamId: string | null }>();
  for (const p of players) {
    const personId = Number(p.externalId.replace(/^nba_player_/, ""));
    if (Number.isFinite(personId)) playerByPersonId.set(personId, { id: p.id, teamId: p.teamId });
  }
  const teamByNbaId = new Map<number, string>();
  for (const t of [homeTeam, awayTeam]) {
    if (!t) continue;
    const nbaId = Number(t.externalId.replace(/^nba_/, ""));
    if (Number.isFinite(nbaId)) teamByNbaId.set(nbaId, t.id);
  }

  const skip = { noCoords: attempts.length - shots.length, unknownPlayer: 0, unknownTeam: 0, invalidShot: 0 };
  const shotsFetched = attempts.length;
  let shotsWritten = 0;

  // Pull existing shot externalIds for this game in one query — avoids a
  // per-row roundtrip and makes a re-ingest cheap.
  const existing = await prisma.shot.findMany({
    where: { gameId: game.id },
    select: { externalId: true },
  });
  const existingIds = new Set(existing.map((s) => s.externalId));

  const toCreate: Prisma.ShotCreateManyInput[] = [];
  for (const a of shots) {
    const type = (a.actionType ?? "").toLowerCase();
    const personId = a.personId ?? 0;
    const playerEntry = playerByPersonId.get(personId);
    if (!playerEntry) {
      skip.unknownPlayer++;
      continue;
    }
    // The feed's game-time club wins over the player's current assignment.
    // A missing club can only fall back to a participant in this game.
    const teamId = a.teamId == null ? playerEntry.teamId : teamByNbaId.get(a.teamId);
    if (!teamId || (teamId !== game.homeTeamId && teamId !== game.awayTeamId)) {
      skip.unknownTeam++;
      continue;
    }
    const outcome = typeof a.shotResult === "string" ? a.shotResult.toLowerCase() : undefined;
    const shotValue = type === "3pt" ? 3 : 2;
    if ((outcome !== "made" && outcome !== "missed") || !Number.isSafeInteger(a.actionNumber) ||
        a.actionNumber < 0 || (a.shotValue != null && a.shotValue !== shotValue)) {
      skip.invalidShot++;
      continue;
    }
    const made = outcome === "made";
    const zone = deriveShotZone(a.xLegacy, a.yLegacy, shotValue);
    const externalId = `nba_shot_${nbaGameId}_${a.actionNumber}`;
    if (existingIds.has(externalId)) continue;
    toCreate.push({
      externalId,
      gameId: game.id,
      playerId: playerEntry.id,
      teamId,
      period: a.period ?? 1,
      timeRemaining: clockToMmSs(a.clock),
      x: a.xLegacy,
      y: a.yLegacy,
      made,
      shotDistance: typeof a.shotDistance === "number" ? a.shotDistance : null,
      shotType: type === "3pt" ? "3PT Field Goal" : "2PT Field Goal",
      shotZone: zone,
    });
  }

  if (toCreate.length > 0) {
    const result = await prisma.shot.createMany({ data: toCreate, skipDuplicates: true });
    shotsWritten = result.count;
  }

  return {
    gameId: game.id,
    nbaGameId,
    actionsSeen: actions.length,
    shotsFetched,
    shotsWritten,
    shotsSkipped: skip.noCoords + skip.unknownPlayer + skip.unknownTeam + skip.invalidShot,
    skipReasons: skip,
  };
}

export interface BackfillOptions {
  /** Only backfill games on or after this date. Defaults to no lower bound. */
  since?: Date;
  /** Cap on total games processed per invocation. Defaults to 200 — a full
   *  slate is ~15 games so this covers ~2 weeks of basketball per run. */
  maxGames?: number;
  /** Skip games that already have any Shot rows attached. Default true. */
  skipIfHasShots?: boolean;
  fetchImpl?: typeof fetch;
  logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void };
  /**
   * Sleep between consecutive game-PBP fetches. NBA.com's CDN rate-
   * limits aggressively when no delay is present (we discovered this
   * the hard way: a 941-game burst at ~5 req/s tripped their IP-level
   * throttle, and EVERY subsequent request returned 403 for the next
   * 30+ minutes). Default 1500ms = ~0.66 req/s, well below their
   * apparent threshold of ~3-4 req/s. Reduce only when you know the
   * rate limit hasn't been recently triggered.
   */
  intervalMs?: number;
}

export interface BackfillResult {
  gamesConsidered: number;
  gamesIngested: number;
  gamesFailed: number;
  shotsWritten: number;
}

/**
 * Walks every completed Game (homeScore not null) and ingests shots for any
 * game that doesn't have them yet. Safe to call on every hourly tick — the
 * `skipIfHasShots` guard makes subsequent runs cheap.
 */
export async function backfillMissingPlayByPlay(
  db: PrismaClient,
  opts: BackfillOptions = {},
): Promise<BackfillResult> {
  const skipIfHasShots = opts.skipIfHasShots ?? true;
  const maxGames = opts.maxGames ?? 200;

  // Filter before LIMIT so a run of complete games cannot hide a gap.
  const todo = await db.game.findMany({
    where: {
      homeScore: { gt: 0 }, awayScore: { gt: 0 },
      NOT: { homeScore: { equals: db.game.fields.awayScore } },
      date: { ...(opts.since ? { gte: opts.since } : {}), lt: new Date() },
      ...(skipIfHasShots ? { shots: { none: {} } } : {}),
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { id: true },
    take: maxGames,
  });

  let gamesIngested = 0;
  let gamesFailed = 0;
  let shotsWritten = 0;
  const intervalMs = opts.intervalMs ?? 1500;
  for (let i = 0; i < todo.length; i++) {
    const g = todo[i];
    try {
      const r = await ingestGamePlayByPlay(g.id, { fetchImpl: opts.fetchImpl });
      gamesIngested++;
      shotsWritten += r.shotsWritten;
    } catch (err) {
      stopOnDatabaseOutage(err);
      gamesFailed++;
      opts.logger?.warn?.({ gameId: g.id, err: (err as Error).message }, "PBP ingest failed");
    }
    // Pace requests so we don't trip NBA.com's IP rate limit. Skipped
    // on the last iteration to avoid wasting wall-time at the end.
    if (i < todo.length - 1 && intervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  return {
    gamesConsidered: todo.length,
    gamesIngested,
    gamesFailed,
    shotsWritten,
  };
}
