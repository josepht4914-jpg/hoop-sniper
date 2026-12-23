import prisma from "../../db";
import { NBA_TEAM_IDS } from "./nbaStats";

// Pulls current active rosters for each of the 30 NBA franchises from NBA
// Stats. Requires a browser-like header set — stats.nba.com rejects bare
// requests. Results are idempotent (upsert by player externalId).

interface ResultSet {
  name: string;
  headers: string[];
  rowSet: (string | number | null)[][];
}

interface RosterResponse {
  resultSets: ResultSet[];
}

const STATS_BASE = "https://stats.nba.com/stats/commonteamroster";

function currentSeason(now: Date = new Date()): string {
  // NBA season straddles calendar years. If we're past July, the new season
  // labelled "YYYY-YY" has started signing/camp, so prefer it.
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const start = month >= 8 ? year : year - 1;
  const endSuffix = String((start + 1) % 100).padStart(2, "0");
  return `${start}-${endSuffix}`;
}

function splitName(full: string): { first: string; last: string } {
  const trimmed = full.trim();
  const idx = trimmed.indexOf(" ");
  if (idx < 0) return { first: trimmed, last: "" };
  return { first: trimmed.slice(0, idx), last: trimmed.slice(idx + 1) };
}

async function fetchTeamRoster(
  teamId: number,
  season: string,
  fetchImpl: typeof fetch,
): Promise<RosterResponse | null> {
  const url = `${STATS_BASE}?LeagueID=00&Season=${season}&TeamID=${teamId}`;
  const res = await fetchImpl(url, {
    headers: {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://www.nba.com/",
      Origin: "https://www.nba.com",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
      "x-nba-stats-origin": "stats",
      "x-nba-stats-token": "true",
    },
  });
  if (!res.ok) return null;
  return (await res.json()) as RosterResponse;
}

export interface RosterIngestResult {
  season: string;
  teamsProcessed: number;
  teamsFailed: number;
  playersUpserted: number;
  activePlayerIds: string[];
}

// Epoch ms of the last roster sync that completed with a healthy team
// count. The game-log ingest's trade-propagation pass consults this:
// the roster feed is the AUTHORITATIVE source for player.teamId, so
// game-log evidence only gets to move a player when it's fresher than
// the last roster sync (covers the trade-deadline case where a player
// suits up for the new team before the next 12h roster tick). Resets
// to 0 on worker reboot — the recency gate on the game-log side keeps
// that window safe.
export let lastRosterSyncCompletedAt = 0;

export async function ingestNbaRosters(
  opts: { season?: string; fetchImpl?: typeof fetch } = {},
): Promise<RosterIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const season = opts.season ?? currentSeason();

  // Map NBA team numeric id → our Team.id
  const teams = await prisma.team.findMany({
    where: { externalId: { startsWith: "nba_" } },
    select: { id: true, externalId: true },
  });
  const teamByNbaId = new Map<number, string>();
  for (const t of teams) {
    const nbaId = Number(t.externalId.replace(/^nba_/, ""));
    if (Number.isFinite(nbaId)) teamByNbaId.set(nbaId, t.id);
  }

  let teamsProcessed = 0;
  let teamsFailed = 0;
  let playersUpserted = 0;
  const activePlayerExternalIds: string[] = [];

  for (const nbaTeamId of NBA_TEAM_IDS) {
    const dbTeamId = teamByNbaId.get(nbaTeamId);
    if (!dbTeamId) continue; // team not yet ingested via nba-schedule
    let payload: RosterResponse | null;
    try {
      payload = await fetchTeamRoster(nbaTeamId, season, fetchImpl);
    } catch {
      payload = null;
    }
    if (!payload) {
      teamsFailed++;
      continue;
    }
    const rs = payload.resultSets.find((r) => r.name === "CommonTeamRoster");
    if (!rs) {
      teamsFailed++;
      continue;
    }
    const cols = Object.fromEntries(rs.headers.map((h, i) => [h, i] as const));
    for (const row of rs.rowSet) {
      const playerId = row[cols.PLAYER_ID!] as number;
      const fullName = String(row[cols.PLAYER!] ?? "");
      const position = row[cols.POSITION!] ? String(row[cols.POSITION!]) : null;
      const numRaw = row[cols.NUM!];
      const jersey =
        typeof numRaw === "number"
          ? numRaw
          : typeof numRaw === "string" && /^\d+$/.test(numRaw)
            ? parseInt(numRaw, 10)
            : null;
      if (!playerId || !fullName) continue;
      const externalId = `nba_player_${playerId}`;
      const { first, last } = splitName(fullName);
      await prisma.player.upsert({
        select: { id: true },
        where: { externalId },
        create: {
          externalId,
          firstName: first,
          lastName: last,
          teamId: dbTeamId,
          position: position ? position.slice(0, 5) : null,
          jersey,
        },
        update: {
          firstName: first,
          lastName: last,
          teamId: dbTeamId,
          position: position ? position.slice(0, 5) : null,
          jersey,
        },
      });
      activePlayerExternalIds.push(externalId);
      playersUpserted++;
    }
    teamsProcessed++;
  }

  // Only mark the sync authoritative when most teams actually landed —
  // a run where the NBA endpoint failed for 20 teams must not suppress
  // game-log trade propagation for the players it never touched.
  if (teamsProcessed >= 25) {
    lastRosterSyncCompletedAt = Date.now();
  }

  return {
    season,
    teamsProcessed,
    teamsFailed,
    playersUpserted,
    activePlayerIds: activePlayerExternalIds,
  };
}

/**
 * Deletes every player whose externalId is not in `activeIds`. Intended to be
 * called right after ingestNbaRosters() — anything missing is either retired,
 * traded to non-NBA, or old seed data.
 */
export async function deleteNonRosterPlayers(
  activeIds: string[],
): Promise<{ deleted: number; preservedActive: number }> {
  if (activeIds.length === 0) {
    // Safety: never wipe everything if the roster fetch returned nothing.
    return { deleted: 0, preservedActive: 0 };
  }
  // Shots reference players; a non-cascading FK means we must remove shots
  // first. For players we're retiring from the DB entirely, drop their shots
  // and any assist/play references.
  const stale = await prisma.player.findMany({
    where: { externalId: { notIn: activeIds } },
    select: { id: true },
  });
  const staleIds = stale.map((p) => p.id);
  if (staleIds.length === 0) {
    return { deleted: 0, preservedActive: activeIds.length };
  }
  await prisma.shot.deleteMany({ where: { playerId: { in: staleIds } } });
  await prisma.shot.deleteMany({ where: { defenderId: { in: staleIds } } });
  await prisma.play.deleteMany({ where: { playerId: { in: staleIds } } });
  await prisma.play.deleteMany({ where: { assistId: { in: staleIds } } });
  const del = await prisma.player.deleteMany({ where: { id: { in: staleIds } } });
  return { deleted: del.count, preservedActive: activeIds.length };
}
