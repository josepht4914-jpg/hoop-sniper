// Keep current membership separate from Player.teamId. The latter is also
// used for historical reconciliation and can outlive a short-term signing.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

const id = z.string().min(1).max(80);
const member = z.object({
  id, externalId: z.string().regex(/^nba_player_[1-9]\d{0,11}$/),
  firstName: id, lastName: z.string().max(100), position: z.string().max(5).nullable(),
  jersey: z.number().int().min(0).max(99).nullable(),
  teamId: id, team: z.object({ name: id, abbreviation: z.string().regex(/^[A-Z]{2,4}$/) }),
  espnId: z.string().regex(/^[1-9]\d{0,11}$/).optional(),
});
// ESPN-only profiles are browseable, but cannot enter joins, projections
// or matchup selectors. Old snapshots omit this field and refresh once.
const directoryMember = member.omit({ externalId: true }).extend({
  id: z.string().regex(/^espn_[1-9]\d{0,11}$/), espnId: z.string().regex(/^[1-9]\d{0,11}$/),
  directoryOnly: z.literal(true),
}).refine(p => p.id === "espn_" + p.espnId);
export type DirectoryMember = z.infer<typeof directoryMember>;
const exclusion = z.object({
  teamId: id, espnId: z.string().regex(/^[1-9]\d{0,11}$/), confirmed: z.number().int().positive(),
});
export type Exclusion = z.infer<typeof exclusion>;
const schema = z.object({
  exclusions: z.array(exclusion).max(30).optional(),
  directory: z.array(directoryMember).max(360).optional(),
  unmatched: z.number().int().nonnegative().optional(),
  checked: z.number().int().positive(), players: z.array(member).min(360).max(720),
})
  .refine(({ players, directory, unmatched }) => {
    const counts = new Map<string, number>();
    for (const p of players) counts.set(p.teamId, (counts.get(p.teamId) ?? 0) + 1);
    if (directory && (directory.length !== (unmatched ?? 0) ||
        directory.some(p => !counts.has(p.teamId)))) return false;
    for (const p of directory ?? []) counts.set(p.teamId, counts.get(p.teamId)! + 1);
    const espn = [...players, ...(directory ?? [])].flatMap(p => p.espnId ? [p.espnId] : []);
    return counts.size === 30 && [...counts.values()].every(n => n >= 12 && n <= 24) &&
      new Set(players.map(p => p.team.abbreviation)).size === 30 &&
      new Set(players.map(p => p.id)).size === players.length &&
      new Set(players.map(p => p.externalId)).size === players.length &&
      new Set(espn).size === espn.length;
  });

export type ActivePlayer = z.infer<typeof member>;
type Snapshot = z.infer<typeof schema>;
let current: Snapshot | undefined;
const maxAge = 36 * 3_600_000;

// Only the official feed can start the clock. An ESPN-only pass may
// inherit its predecessor's evidence, but cannot renew or transfer it.
export function currentExclusion(row: Exclusion, teamId: string, now: number) {
  return row.teamId === teamId && row.confirmed <= now && now - row.confirmed < maxAge;
}

export function rosterSnapshot() {
  const now = Date.now();
  return current && current.checked <= now && now - current.checked < maxAge ? current : undefined;
}

export function activePlayers(teamId?: string | readonly string[]): { id?: { in: string[] } } {
  const roster = rosterSnapshot();
  if (!roster) return {};
  const teams = teamId == null ? null : new Set(typeof teamId === "string" ? [teamId] : teamId);
  return { id: { in: roster.players.filter(p => !teams || teams.has(p.teamId)).map(p => p.id) } };
}

export async function restoreRoster(file: string) {
  try {
    const saved = schema.parse(JSON.parse(await readFile(file, "utf8")));
    if (saved.checked <= Date.now()) current = saved;
  } catch { /* A missing or partial file requires a roster-only sync. */ }
  return rosterSnapshot();
}

function compare(a: ActivePlayer | DirectoryMember, b: ActivePlayer | DirectoryMember) {
  return a.lastName.localeCompare(b.lastName, "en") ||
    a.firstName.localeCompare(b.firstName, "en") || a.id.localeCompare(b.id);
}

export async function publishRoster(snapshot: Snapshot, file?: string) {
  const verified = schema.parse(snapshot);
  verified.players.sort(compare);
  current = verified;
  if (file) {
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = file + "." + process.pid + ".tmp";
      await writeFile(tmp, JSON.stringify(verified));
      await rename(tmp, file);
    } catch { console.warn("Roster checkpoint unavailable, using in-memory directory"); }
  }
}

const normalize = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
export function rosterPage(page: number, take: number, search: string, directory = false) {
  const roster = rosterSnapshot();
  if (!roster) return;
  const words = normalize(search).split(/\s+/).filter(Boolean);
  const pool = directory && roster.directory?.length
    ? [...roster.players, ...roster.directory].sort(compare) : roster.players;
  const matches = words.length ? pool.filter(p => {
    const name = normalize(p.firstName + " " + p.lastName);
    return words.every(word => name.includes(word));
  }) : pool;
  return {
    data: matches.slice((page - 1) * take, page * take),
    pagination: { page, limit: take, total: matches.length, totalPages: Math.ceil(matches.length / take) },
    rosterChecked: new Date(roster.checked).toISOString(), rosterUnmatched: roster.unmatched ?? 0,
  };
}
