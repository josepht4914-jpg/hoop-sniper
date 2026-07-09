// NBA.com Stats — per-player per-game box scores.
//
// Endpoint: leaguegamelog with PlayerOrTeam=P returns one row per
// (player, game) for a date range. Used to compare our player-prop
// projections against actual scoring after games finalize.
//
// We only ingest dates where we have prediction reconciliation work to do.
// Default backfill window is the last 7 days; admin can also trigger a
// specific date range from the admin panel.

import prisma from "../../db";
import { lastRosterSyncCompletedAt } from "./nbaRosters";

const STATS_URL = "https://stats.nba.com/stats/leaguegamelog";

const STATS_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
  Connection: "keep-alive",
};

interface StatsResponse {
  resultSets: Array<{
    name: string;
    headers: string[];
    rowSet: Array<Array<string | number | null>>;
  }>;
}

export interface PlayerGameLogIngestResult {
  rowsFetched: number;
  rowsWritten: number;
  unmatchedPlayers: string[];
  unmatchedGames: number;
  errors: string[];
  dateFrom: string;
  dateTo: string;
  // Per-seasonType bucket telemetry. Lets the caller see whether
  // playoff or play-in data was lost on a chunk so it can decide
  // whether to retry. `failed=true` only on transient (5xx/timeout/parse)
  // errors — 400 responses for out-of-window phase queries are
  // expected and not flagged.
  buckets?: Record<string, { rows: number; failed: boolean; reason?: string }>;
  // Players whose Player.teamId was corrected from the game-log feed's
  // TEAM_ABBREVIATION — the fastest trade signal we ingest.
  teamMovesApplied?: number;
}

export async function ingestPlayerGameLogs(opts: {
  fetchImpl?: typeof fetch;
  season?: string;
  dateFrom?: Date; // inclusive
  dateTo?: Date; // inclusive
} = {}): Promise<PlayerGameLogIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const season = opts.season ?? currentSeason();
  // Default: last 7 days through today.
  const now = new Date();
  const dateTo = opts.dateTo ?? now;
  const dateFrom = opts.dateFrom ?? new Date(now.getTime() - 7 * 86_400_000);
  const errors: string[] = [];

  // Fetch every season type that can produce official games. NBA.com's
  // leaguegamelog returns disjoint result sets per SeasonType — when the
  // playoffs start, regular-season queries stop returning new rows, so we
  // have to ask for each phase or player projections will use stale data.
  // PlayIn is a separate type from Playoffs (since the 2020 reformat).
  const seasonTypes = ["Regular Season", "PlayIn", "Playoffs"] as const;
  const allRows: Array<Array<string | number | null>> = [];
  let headers: string[] | null = null;
  // Fix (May 2026 review): the prior implementation accumulated rows
  // into a single `allRows[]` and reported only an aggregate `errors[]`.
  // If e.g. Regular Season returned 200 rows but PlayIn/Playoffs 503'd
  // transiently, the Playoffs bucket was silently dropped — the chunk
  // looked successful (rowsWritten > 0) and would never retry. Track
  // per-seasonType counts AND retry once with a 1.5s backoff on
  // 5xx/timeout before declaring a bucket failed.
  const perBucket: Record<string, { rows: number; failed: boolean; reason?: string }> = {};
  for (const seasonType of seasonTypes) {
    perBucket[seasonType] = { rows: 0, failed: false };
    const params = new URLSearchParams({
      Counter: "1000",
      DateFrom: mmddyyyy(dateFrom),
      DateTo: mmddyyyy(dateTo),
      Direction: "DESC",
      LeagueID: "00",
      PlayerOrTeam: "P",
      Season: season,
      SeasonType: seasonType,
      Sorter: "DATE",
    });
    const url = `${STATS_URL}?${params.toString()}`;
    let res = await fetchWithTimeout(url, fetchImpl, 20_000);
    // Retry once on transient failure modes (timeout, 5xx). 4xx is NOT
    // retried — those are deterministic (e.g. 400 for Playoffs out of
    // window, 401/403 for IP block) and a retry won't help.
    if (!res || (res.status >= 500 && res.status < 600)) {
      await new Promise((r) => setTimeout(r, 1500));
      res = await fetchWithTimeout(url, fetchImpl, 20_000);
    }
    if (!res) {
      errors.push(`NBA Stats player game log timeout (${seasonType})`);
      perBucket[seasonType].failed = true;
      perBucket[seasonType].reason = "timeout";
      continue;
    }
    if (!res.ok) {
      // 400 is normal for SeasonType=Playoffs before the playoffs start —
      // don't treat that as a hard failure.
      errors.push(`NBA Stats ${res.status} (${seasonType})`);
      // Mark 5xx as failed so caller can decide whether to retry the
      // chunk; 4xx (especially 400 for out-of-phase requests) is
      // expected and should not block "chunk done" logic.
      if (res.status >= 500) {
        perBucket[seasonType].failed = true;
        perBucket[seasonType].reason = `${res.status}`;
      }
      continue;
    }
    let json: StatsResponse;
    try {
      json = (await res.json()) as StatsResponse;
    } catch (err) {
      errors.push(`Parse error (${seasonType}): ${(err as Error).message}`);
      perBucket[seasonType].failed = true;
      perBucket[seasonType].reason = "parse";
      continue;
    }
    // NBA.com's leaguegamelog endpoint names the result set "LeagueGameLog"
    // (singular). We previously looked for "PlayerGameLogs" and never found
    // it, which silently dropped every row. Fall back to the first result
    // set if the name ever changes again — there's only one set in the
    // response either way.
    const dash =
      json.resultSets?.find((s) => s.name === "LeagueGameLog") ??
      json.resultSets?.[0];
    if (!dash) {
      errors.push(`Missing result set (${seasonType})`);
      continue;
    }
    if (!headers) headers = dash.headers;
    for (const row of dash.rowSet) allRows.push(row);
    perBucket[seasonType].rows = dash.rowSet.length;
  }
  if (!headers || allRows.length === 0) {
    return {
      rowsFetched: 0,
      rowsWritten: 0,
      unmatchedPlayers: [],
      unmatchedGames: 0,
      errors,
      dateFrom: mmddyyyy(dateFrom),
      dateTo: mmddyyyy(dateTo),
      buckets: perBucket,
    };
  }
  const dash = { headers, rowSet: allRows };
  const idx = (col: string) => dash.headers.indexOf(col);
  const i = {
    playerId: idx("PLAYER_ID"),
    playerName: idx("PLAYER_NAME"),
    teamAbbr: idx("TEAM_ABBREVIATION"),
    gameId: idx("GAME_ID"),
    gameDate: idx("GAME_DATE"),
    pts: idx("PTS"),
    reb: idx("REB"),
    ast: idx("AST"),
    fg3m: idx("FG3M"),
    fg3a: idx("FG3A"),
    min: idx("MIN"),
    fgm: idx("FGM"),
    fga: idx("FGA"),
    ftm: idx("FTM"),
    fta: idx("FTA"),
    stl: idx("STL"),
    blk: idx("BLK"),
    tov: idx("TOV"),
    pf: idx("PF"),
    oreb: idx("OREB"),
    dreb: idx("DREB"),
    plusMinus: idx("PLUS_MINUS"),
  };
  if (i.playerId < 0 || i.gameId < 0 || i.pts < 0) {
    errors.push("Required columns missing");
    return {
      rowsFetched: dash.rowSet.length,
      rowsWritten: 0,
      unmatchedPlayers: [],
      unmatchedGames: 0,
      errors,
      dateFrom: mmddyyyy(dateFrom),
      dateTo: mmddyyyy(dateTo),
      buckets: perBucket,
    };
  }

  // Pre-load all our internal IDs. The rest of this codebase stores NBA
  // identifiers prefixed (`nba_player_<id>` for players, `nba_<id>` for
  // games — see nbaStats.ts and nbaRosters.ts for the canonical source),
  // but NBA.com's leaguegamelog returns the raw numeric IDs. Without the
  // prefix every lookup misses and rowsWritten stays 0 — which is exactly
  // what was happening before this fix.
  const rawPlayerIds = Array.from(
    new Set(dash.rowSet.map((r) => String(r[i.playerId] ?? "")).filter(Boolean)),
  );
  const rawGameIds = Array.from(
    new Set(dash.rowSet.map((r) => String(r[i.gameId] ?? "")).filter(Boolean)),
  );
  const playerExternalIds = rawPlayerIds.map((id) => `nba_player_${id}`);
  // Games can show up under either prefix — older regular-season ingests
  // wrote `nba_<id>` while the schedule ingest writes `nbagame_<id>`. Query
  // both candidates per raw id.
  const gameExternalIds = rawGameIds.flatMap((id) => [`nba_${id}`, `nbagame_${id}`]);
  const [players, games] = await Promise.all([
    prisma.player.findMany({
      where: { externalId: { in: playerExternalIds } },
      select: { id: true, externalId: true, teamId: true },
    }),
    prisma.game.findMany({
      where: { externalId: { in: gameExternalIds } },
      select: { id: true, externalId: true },
    }),
  ]);
  const playerIdByExt = new Map(players.map((p) => [p.externalId, p.id]));
  const currentTeamByPlayer = new Map(players.map((p) => [p.id, p.teamId]));
  // Map raw NBA gameId → internal id, regardless of which prefix variant
  // the games table happens to store.
  const gameIdByRaw = new Map<string, string>();
  for (const g of games) {
    const raw = g.externalId.replace(/^nbagame_|^nba_/, "");
    gameIdByRaw.set(raw, g.id);
  }

  const unmatchedPlayers = new Set<string>();
  let unmatchedGames = 0;

  // Stat columns compared when deciding whether an existing row needs a
  // rewrite. Keep in sync with the `parsed` shape below.
  const STAT_FIELDS = [
    "points",
    "rebounds",
    "assists",
    "threesMade",
    "minutes",
    "fgMade",
    "fgAttempted",
    "ftMade",
    "ftAttempted",
    "threesAttempted",
    "steals",
    "blocks",
    "turnovers",
    "personalFouls",
    "offensiveReb",
    "defensiveReb",
    "plusMinus",
  ] as const;
  type StatData = {
    points: number;
    rebounds: number;
    assists: number;
    threesMade: number;
    minutes: number;
    fgMade: number;
    fgAttempted: number;
    ftMade: number;
    ftAttempted: number;
    threesAttempted: number | null;
    steals: number | null;
    blocks: number | null;
    turnovers: number | null;
    personalFouls: number | null;
    offensiveReb: number | null;
    defensiveReb: number | null;
    plusMinus: number | null;
  };

  // Parse first, write second. Batching lets us do ONE findMany of
  // existing (playerId, gameId) rows + ONE createMany for new rows,
  // instead of ~450 serial awaited upserts per hourly tick — most of
  // which were rewriting identical stats on already-final games.
  const parsedByKey = new Map<string, { playerId: string; gameId: string; data: StatData }>();
  // Trade propagation: each game-log row carries TEAM_ABBREVIATION —
  // the fastest trade signal we get (a traded player's first game for
  // the new team lands here hours before the 12-hour roster sync, and
  // still lands if that sync fails). NOTE: the feed sorts DATE DESC
  // *per season-type bucket*, but we concatenate Regular Season /
  // PlayIn / Playoffs buckets, so "most recent row" must be tracked by
  // max game date rather than first-seen order.
  const latestTeamByPlayer = new Map<string, { ts: number; teamAbbr: string }>();

  for (const row of dash.rowSet) {
    const rawPlayerId = String(row[i.playerId] ?? "");
    const rawGameId = String(row[i.gameId] ?? "");
    const playerId = playerIdByExt.get(`nba_player_${rawPlayerId}`);
    const gameId = gameIdByRaw.get(rawGameId);
    if (!playerId) {
      unmatchedPlayers.add(String(row[i.playerName] ?? rawPlayerId));
      continue;
    }
    if (!gameId) {
      unmatchedGames++;
      continue;
    }
    if (i.teamAbbr >= 0 && i.gameDate >= 0) {
      const teamAbbr = String(row[i.teamAbbr] ?? "").toUpperCase();
      const ts = Date.parse(String(row[i.gameDate] ?? ""));
      if (teamAbbr && Number.isFinite(ts)) {
        const cur = latestTeamByPlayer.get(playerId);
        if (!cur || ts > cur.ts) latestTeamByPlayer.set(playerId, { ts, teamAbbr });
      }
    }
    // Pull every column NBA.com gives us. The required base stats
    // default to 0 if missing; the extended fields (steals, blocks,
    // etc.) stay null so we can tell "not ingested" from a real 0
    // when older rows surface in the player page.
    const safeIdx = (col: number): number | null => (col >= 0 ? col : null);
    const readInt = (col: number | null): number | null => {
      if (col == null) return null;
      const v = toInt(row[col]);
      return v ?? null;
    };
    const data: StatData = {
      points: toInt(row[i.pts]) ?? 0,
      rebounds: toInt(row[i.reb]) ?? 0,
      assists: toInt(row[i.ast]) ?? 0,
      threesMade: toInt(row[i.fg3m]) ?? 0,
      minutes: toFloat(row[i.min]) ?? 0,
      fgMade: toInt(row[i.fgm]) ?? 0,
      fgAttempted: toInt(row[i.fga]) ?? 0,
      ftMade: toInt(row[i.ftm]) ?? 0,
      ftAttempted: toInt(row[i.fta]) ?? 0,
      threesAttempted: readInt(safeIdx(i.fg3a)),
      steals: readInt(safeIdx(i.stl)),
      blocks: readInt(safeIdx(i.blk)),
      turnovers: readInt(safeIdx(i.tov)),
      personalFouls: readInt(safeIdx(i.pf)),
      offensiveReb: readInt(safeIdx(i.oreb)),
      defensiveReb: readInt(safeIdx(i.dreb)),
      plusMinus: readInt(safeIdx(i.plusMinus)),
    };
    parsedByKey.set(`${playerId}:${gameId}`, { playerId, gameId, data });
  }

  let rowsWritten = 0;
  if (parsedByKey.size > 0) {
    const parsed = Array.from(parsedByKey.values());
    const existingRows = await prisma.playerGameLog.findMany({
      where: {
        playerId: { in: Array.from(new Set(parsed.map((p) => p.playerId))) },
        gameId: { in: Array.from(new Set(parsed.map((p) => p.gameId))) },
      },
      select: {
        playerId: true,
        gameId: true,
        points: true,
        rebounds: true,
        assists: true,
        threesMade: true,
        minutes: true,
        fgMade: true,
        fgAttempted: true,
        ftMade: true,
        ftAttempted: true,
        threesAttempted: true,
        steals: true,
        blocks: true,
        turnovers: true,
        personalFouls: true,
        offensiveReb: true,
        defensiveReb: true,
        plusMinus: true,
      },
    });
    const existingByKey = new Map(
      existingRows.map((r) => [`${r.playerId}:${r.gameId}`, r]),
    );
    const fetchedAt = new Date();
    const creates: Array<{ playerId: string; gameId: string; fetchedAt: Date } & StatData> = [];
    const updates: Array<{ playerId: string; gameId: string; data: StatData }> = [];
    for (const p of parsed) {
      const prev = existingByKey.get(`${p.playerId}:${p.gameId}`);
      if (!prev) {
        creates.push({ playerId: p.playerId, gameId: p.gameId, fetchedAt, ...p.data });
        continue;
      }
      if (STAT_FIELDS.some((f) => prev[f] !== p.data[f])) {
        updates.push({ playerId: p.playerId, gameId: p.gameId, data: p.data });
      }
    }
    if (creates.length > 0) {
      // skipDuplicates guards the preload→insert window against a
      // concurrent ingest (startup sweep + hourly tick can overlap).
      const created = await prisma.playerGameLog.createMany({
        data: creates,
        skipDuplicates: true,
      });
      rowsWritten += created.count;
    }
    // Stat corrections after the fact (NBA.com scorer adjustments) are
    // rare — individual updates here stay in the single digits.
    for (const u of updates) {
      await prisma.playerGameLog.update({
        where: { playerId_gameId: { playerId: u.playerId, gameId: u.gameId } },
        data: { ...u.data, fetchedAt },
      });
      rowsWritten++;
    }
  }

  // Apply team moves detected above. Guards (July 2026 review):
  //  1. Unknown tricode never moves a player (must map to a Team row).
  //  2. Historical backfills never touch current rosters: when the
  //     caller passed a dateTo in the past, the "latest game" in the
  //     window says nothing about who the player plays for TODAY.
  //  3. The roster feed is authoritative. A traded player's most
  //     recent GAME is for his OLD team until he suits up for the new
  //     one — without this gate, every hourly ingest flipped a freshly
  //     roster-synced player back to the old team. Game-log evidence
  //     only wins when it postdates the last completed roster sync
  //     (+36h slack: game dates are midnight-anchored) AND is recent
  //     enough (72h) that it plausibly reflects the current roster.
  const nowMs = Date.now();
  const isCurrentWindow = dateTo.getTime() >= nowMs - 24 * 3_600_000;
  let teamMovesApplied = 0;
  if (isCurrentWindow) {
    const teamRows = await prisma.team.findMany({
      select: { id: true, abbreviation: true },
    });
    const teamIdByAbbr = new Map(teamRows.map((t) => [t.abbreviation, t.id]));
    const movesByTeam = new Map<string, string[]>();
    for (const [playerId, latest] of latestTeamByPlayer) {
      const mappedTeamId = teamIdByAbbr.get(latest.teamAbbr);
      if (!mappedTeamId) continue;
      if (currentTeamByPlayer.get(playerId) === mappedTeamId) continue;
      if (latest.ts < nowMs - 72 * 3_600_000) continue;
      if (latest.ts + 36 * 3_600_000 < lastRosterSyncCompletedAt) continue;
      const list = movesByTeam.get(mappedTeamId) ?? [];
      list.push(playerId);
      movesByTeam.set(mappedTeamId, list);
    }
    for (const [teamId, playerIds] of movesByTeam) {
      await prisma.player.updateMany({
        where: { id: { in: playerIds } },
        data: { teamId },
      });
      teamMovesApplied += playerIds.length;
    }
  }

  // After any new game-log rows are written, kick off a background
  // recompute of TeammateOutEffect (the per-pair WOWY calibration
  // table). New statlines = new "without X, Y did Z" data points,
  // which means the per-pair coefficients should refit. Fire-and-
  // forget — don't block the ingest response on the ~5-second
  // recompute. In-flight guard inside the recomputer prevents
  // overlapping runs.
  if (rowsWritten > 0) {
    triggerTeammateEffectsRecompute().catch((e) => {
      // eslint-disable-next-line no-console
      console.warn(
        `[teammateEffects] recompute after ingest failed: ${(e as Error).message}`,
      );
    });
  }

  return {
    rowsFetched: dash.rowSet.length,
    rowsWritten,
    unmatchedPlayers: Array.from(unmatchedPlayers).slice(0, 20),
    unmatchedGames,
    errors,
    dateFrom: mmddyyyy(dateFrom),
    dateTo: mmddyyyy(dateTo),
    buckets: perBucket,
    teamMovesApplied,
  };
}

// Single-flight async trigger. Multiple ingests landing close together
// only kick off ONE recompute — subsequent calls share the in-flight
// promise. After it settles the slot frees, so the next ingest
// triggers a fresh recompute against the latest data.
let recomputeInFlight: Promise<void> | null = null;
async function triggerTeammateEffectsRecompute(): Promise<void> {
  if (recomputeInFlight) return recomputeInFlight;
  // Lazy import to avoid a circular dependency between ingest and
  // analytics services.
  const { recomputeTeammateOutEffects } = await import(
    "../analytics/teammateOutEffects"
  );
  recomputeInFlight = (async () => {
    try {
      const r = await recomputeTeammateOutEffects(prisma);
      // eslint-disable-next-line no-console
      console.log(
        `[teammateEffects] recomputed: ${r.teamsProcessed} teams · ${r.pairsWritten} pairs · ${r.pairsSkipped} skipped`,
      );
    } finally {
      recomputeInFlight = null;
    }
  })();
  return recomputeInFlight;
}

function toInt(v: string | number | null): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}
function toFloat(v: string | number | null): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// NBA.com expects MM/DD/YYYY in DateFrom/DateTo params.
function mmddyyyy(d: Date): string {
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const yyyy = d.getUTCFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

function currentSeason(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const startYear = m >= 10 ? y : y - 1;
  const endYear = (startYear + 1) % 100;
  return `${startYear}-${String(endYear).padStart(2, "0")}`;
}

async function fetchWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { headers: STATS_HEADERS, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
