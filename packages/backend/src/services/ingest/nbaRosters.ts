import prisma from "../../db";
import {
  publishRoster, rosterSnapshot, currentExclusion, type ActivePlayer, type DirectoryMember, type Exclusion,
} from "./activeRoster";
import { espnTeams, espnRoster, nbaRoster, teamPageRoster, singleEspnExtra, nameKey, uniqueNames } from "./rosterFeeds";
import { NBA_TEAM_IDS } from "./nbaStats";

const STATS_BASE = "https://stats.nba.com/stats/commonteamroster";

function currentSeason(now: Date = new Date(Date.now())): string {
  // NBA season straddles calendar years. If we're past July, the new season
  // labelled "YYYY-YY" has started signing/camp, so prefer it.
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const start = month >= 8 ? year : year - 1;
  const endSuffix = String((start + 1) % 100).padStart(2, "0");
  return `${start}-${endSuffix}`;
}

async function fetchTeamRoster(
  teamId: number,
  season: string,
  fetchImpl: typeof fetch,
) {
  const url = `${STATS_BASE}?LeagueID=00&Season=${season}&TeamID=${teamId}`;
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(6000),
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
  return nbaRoster(await res.json(), teamId, season);
}

export interface RosterIngestResult {
  season: string;
  teamsProcessed: number;
  teamsFailed: number;
  playersUpserted: number;
  activePlayerIds: string[];
  changedCodes: string[];
  unmatchedByTeam: Record<string, number>;
}

// Used by game-log recovery only when there is no recent snapshot.
export let lastRosterSyncCompletedAt = 0;

type Identity = { firstName: string; lastName: string };
const fullName = (p: Identity) => p.firstName + " " + p.lastName;

export async function ingestNbaRosters(
  opts: { season?: string; fetchImpl?: typeof fetch; espnFetch?: typeof fetch; pageFetch?: typeof fetch; file?: string } = {},
): Promise<RosterIngestResult> {
  const season = opts.season ?? currentSeason();
  if (season !== currentSeason()) throw new Error("Historical rosters cannot replace current membership");
  const request = opts.fetchImpl ?? fetch;
  const secondary = opts.espnFetch ?? request;
  const teams = await prisma.team.findMany({
    where: { externalId: { in: [...NBA_TEAM_IDS].map(id => "nba_" + id) } },
    select: { id: true, name: true, abbreviation: true, externalId: true },
  });
  if (teams.length !== NBA_TEAM_IDS.size) throw new Error("Incomplete NBA team directory");

  // Independent provider budgets. No open SQL transaction while fetching.
  const codes = await espnTeams(secondary).catch(() => new Map<string, string>());
  async function load(t: typeof teams[number]) {
    const teamId = Number(t.externalId.slice(4));
    const espn = codes.get(t.abbreviation);
    const [official, backup] = await Promise.all([
      fetchTeamRoster(teamId, season, request).catch(() => null),
      espn ? espnRoster(espn, t.abbreviation, secondary).catch(() => []) : [],
    ]);
    const roster = official ?? await teamPageRoster(teamId, backup, opts.pageFetch ?? request).catch(() => null);
    return { t, official: roster, backup };
  }
  const feeds: Awaited<ReturnType<typeof load>>[] = [];
  for (let i = 0; i < teams.length; i += 3)
    feeds.push(...await Promise.all(teams.slice(i, i + 3).map(load)));
  if (feeds.some(f => !f.official && (f.backup.length < 12 || f.backup.length > 24)))
    throw new Error("Missing team roster, keeping last complete snapshot");

  const known = await prisma.player.findMany({
    where: { externalId: { startsWith: "nba_player_" } },
    select: { id: true, teamId: true, firstName: true, lastName: true, externalId: true, jersey: true, position: true },
  });
  const byId = new Map(known.map(p => [p.externalId, p]));
  const names = uniqueNames(known, fullName);
  const previous = rosterSnapshot();
  const old = new Map(previous?.players.map(p => [p.externalId, p]));
  const priorEspn = new Map(previous?.players.filter(p => p.espnId).map(p => [p.espnId, p]));
  const unmatchedByTeam: Record<string, number> = {};
  const directory: DirectoryMember[] = [];
  const proposed: Omit<ActivePlayer, "id">[] = [];
  const exclusions: Exclusion[] = [];
  const now = Date.now();
  for (const { t, official, backup: feed } of feeds) {
    let backup = feed;
    const prior = previous?.exclusions?.find(row => currentExclusion(row, t.id, now));
    if (official) {
      const extra = singleEspnExtra(official, feed);
      if (extra) exclusions.push({ teamId: t.id, espnId: extra.id, confirmed: now });
      // A temporary ESPN outage or omission cannot undo a recent waiver.
      // Keep the original expiry only while the NBA player IDs still match.
      else if (prior && previous?.players.filter(p => p.teamId === t.id).length === official.length &&
          official.every(p => old.get(p.externalId)?.teamId === t.id)) {
        exclusions.push(prior);
      }
    } else if (prior) {
      backup = feed.filter(p => p.id !== prior.espnId);
      exclusions.push(prior);
    }
    const photos = uniqueNames(backup, p => p.displayName);
    // ESPN ids live in a different namespace. An ESPN-only team can
    // confirm a known identity but can never create a guessed NBA id.
    const players = official ?? backup.flatMap(p => {
      // A previously verified crosswalk survives a trade. Never move
      // a player to a new club based only on a matching name.
      const prior = priorEspn.get(p.id);
      const key = nameKey(p.displayName);
      if (prior && nameKey(fullName(prior)) !== key) throw new Error("Conflicting ESPN identity");
      const match = prior ? byId.get(prior.externalId) : names.get(key);
      if (!match || (!prior && (match.teamId !== t.id || !photos.get(key)))) {
        const [firstName, ...rest] = p.displayName.split(/\s+/);
        directory.push({ id: "espn_" + p.id, espnId: p.id, directoryOnly: true,
          firstName, lastName: rest.join(" "), position: null, jersey: null,
          teamId: t.id, team: { name: t.name, abbreviation: t.abbreviation } });
        return [];
      }
      const { externalId, firstName, lastName, jersey, position } = match;
      return [{ externalId, firstName, lastName, jersey, position }];
    });
    if (!official && players.length < backup.length) {
      unmatchedByTeam[t.abbreviation] = backup.length - players.length;
      // Preserve a complete prior team if the backup cannot distinguish
      // one of its members. A missing name alone is never a guessed ID.
      if (previous?.players.some(p => p.teamId === t.id &&
          !players.some(row => row.externalId === p.externalId) &&
          backup.some(row => nameKey(row.displayName) === nameKey(fullName(p)))))
        throw new Error("Ambiguous existing roster identity");
    }
    if (players.length < 12 || players.length > 24) throw new Error("Insufficient verified roster coverage");
    const sameTeam = uniqueNames(players, fullName);
    for (const p of players) {
      const key = nameKey(fullName(p));
      const prior = old.get(p.externalId);
      const espnId = sameTeam.get(key) ? photos.get(key)?.id : undefined;
      const linked = espnId && priorEspn.get(espnId);
      if (linked && linked.externalId !== p.externalId) throw new Error("Reassigned ESPN identity");
      proposed.push({ ...p, teamId: t.id, team: { name: t.name, abbreviation: t.abbreviation },
        espnId: espnId ?? (!backup.length && prior?.teamId === t.id ? prior.espnId : undefined) });
    }
  }
  const espnIds = [...proposed, ...directory].flatMap(p => p.espnId ? [p.espnId] : []);
  if (new Set(proposed.map(p => p.externalId)).size !== proposed.length ||
      new Set(espnIds).size !== espnIds.length) throw new Error("Conflicting team assignments");

  // Compare just the identity fields. An unchanged player costs no SQL
  // writes and keeps updatedAt. New players and actual trades are atomic.
  const changed = proposed.filter(p => {
    const prior = byId.get(p.externalId);
    return !prior || prior.teamId !== p.teamId || prior.firstName !== p.firstName ||
      prior.lastName !== p.lastName || prior.jersey !== p.jersey || prior.position !== p.position;
  });
  const ids = new Map(known.map(p => [p.externalId, p.id]));
  if (changed.length) {
    const writes = changed.map(({ externalId, teamId, firstName, lastName, position, jersey }) => {
      const data = { teamId, firstName, lastName, position, jersey };
      return prisma.player.upsert({ where: { externalId }, create: { externalId, ...data },
        update: data, select: { externalId: true, id: true } });
    });
    for (const p of await prisma.$transaction(writes)) ids.set(p.externalId, p.id);
  }
  const players = proposed.map(p => ({ ...p, id: ids.get(p.externalId)! }));
  const changedCodes = new Set<string>();
  if (previous) {
    const next = new Map(players.map(p => [p.externalId, p]));
    for (const p of players)
      if (old.get(p.externalId)?.teamId !== p.teamId) changedCodes.add(p.team.abbreviation);
    for (const p of previous.players)
      if (next.get(p.externalId)?.teamId !== p.teamId) changedCodes.add(p.team.abbreviation);
  }
  const unmatched = Object.values(unmatchedByTeam).reduce((a, b) => a + b, 0);
  await publishRoster({ checked: Date.now(), players, unmatched, directory, exclusions }, opts.file);
  lastRosterSyncCompletedAt = Date.now();
  return { season, teamsProcessed: feeds.length, teamsFailed: 0, playersUpserted: changed.length,
    activePlayerIds: players.map(p => p.externalId), changedCodes: [...changedCodes], unmatchedByTeam };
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
