import { z } from "zod";

const codeMap: Record<string, string> = {
  NO: "NOP", UTAH: "UTA", GS: "GSW", WSH: "WAS", SA: "SAS", NY: "NYK", BRK: "BKN", PHO: "PHX",
};
const codeOf = (code: string) => codeMap[code] ?? code;
const numericId = z.string().regex(/^[1-9]\d{0,11}$/);
const name = z.string().trim().min(1).max(80);
const team = z.object({ id: numericId, abbreviation: z.string().regex(/^[A-Z]{2,4}$/) });
const site = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";

async function get(url: string, request: typeof fetch) {
  const response = await request(url, { signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error("Roster feed unavailable");
  return response.json();
}

export async function espnTeams(request: typeof fetch) {
  const directory = z.object({ sports: z.array(z.object({ leagues: z.array(z.object({
    teams: z.array(z.object({ team })),
  })) })) }).parse(await get(site + "/teams?limit=50", request));
  const result = new Map<string, string>();
  for (const { team: t } of directory.sports[0].leagues[0].teams) result.set(codeOf(t.abbreviation), t.id);
  return result;
}

export async function espnRoster(id: string, code: string, request: typeof fetch) {
  const data = z.object({
    team, athletes: z.array(z.object({ id: numericId, displayName: name, active: z.boolean().optional() })),
  }).parse(await get(site + "/teams/" + id + "/roster", request));
  if (data.team.id !== id || codeOf(data.team.abbreviation) !== code) throw new Error("Wrong roster");
  const players = data.athletes.filter(p => p.active !== false);
  if (new Set(players.map(p => p.id)).size !== players.length) throw new Error("Duplicate ESPN player");
  return players;
}

// NBA Stats uses a column-indexed result set. Reject malformed or swapped
// responses as a unit, rather than treating a partial row as a release.
export function nbaRoster(payload: unknown, teamId: number, season: string) {
  const sets = z.object({ resultSets: z.array(z.object({
    name: z.string(), headers: z.array(z.string()), rowSet: z.array(z.array(z.unknown())),
  })) }).parse(payload);
  const set = sets.resultSets.find(s => s.name === "CommonTeamRoster");
  if (!set) throw new Error("Missing roster");
  const headers = set.headers.map(h => h.toUpperCase());
  const players = set.rowSet.map(row => {
    const field = (key: string) => row[headers.indexOf(key)];
    if (Number(field("TEAMID") ?? field("TEAM_ID")) !== teamId ||
        ![season, season.slice(0, 4)].includes(String(field("SEASON"))))
      throw new Error("Roster scope mismatch");
    const full = name.parse(field("PLAYER"));
    const pos = field("POSITION");
    const jersey = String(field("NUM") ?? "");
    const [firstName, ...rest] = full.split(/\s+/);
    return {
      externalId: "nba_player_" + numericId.parse(String(field("PLAYER_ID"))),
      firstName, lastName: rest.join(" "),
      position: typeof pos === "string" && pos.trim() ? pos.trim().slice(0, 5) : null,
      jersey: /^\d{1,2}$/.test(jersey) ? Number(jersey) : null,
    };
  });
  if (players.length < 12 || players.length > 24 || new Set(players.map(p => p.externalId)).size !== players.length)
    throw new Error("Incomplete team");
  return players;
}

export const nameKey = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]/g, "");

export function uniqueNames<T>(players: T[], getName: (p: T) => string) {
  const result = new Map<string, T | null>();
  for (const p of players) {
    const k = nameKey(getName(p));
    if (k) result.set(k, result.has(k) ? null : p);
  }
  return result;
}

// NBA Stats can be unreachable while NBA.com still serves its official
// team tables. These are franchise slugs, in ascending league team-id order.
const teamSlugs = ("hawks celtics cavaliers pelicans bulls mavericks nuggets warriors rockets clippers " +
  "lakers heat bucks timberwolves nets knicks magic pacers sixers suns blazers kings spurs thunder " +
  "raptors jazz grizzlies wizards pistons hornets").split(" ");

function cellText(value: string) {
  return value.replace(/<[^>]*>/g, "").replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&(?:nbsp|#160);/gi, " ").replace(/\s+/g, " ").trim();
}

export function singleEspnExtra<T extends { displayName: string }>(
  players: ReturnType<typeof nbaRoster>, backup: T[],
) {
  if (players.length < 16 || players.length + 1 !== backup.length) return;
  const peers = uniqueNames(backup, p => p.displayName);
  if (peers.size !== backup.length) return;
  for (const p of players) {
    if (!peers.delete(nameKey(p.firstName + " " + p.lastName))) return;
  }
  return peers.values().next().value ?? undefined;
}

// Parse only the roster table with the expected column layout. A changed
// page, a partial table or the wrong club must not cause a roster change.
export function teamTable(html: string, backup: { displayName: string }[]) {
  if (html.length > 4_000_000 || backup.length < 12 || backup.length > 24) return null;
  const peers = uniqueNames(backup, p => p.displayName);
  for (const [table] of html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    const headers = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(m => cellText(m[1]).toLowerCase());
    if (headers.slice(0, 4).join("|") !== "player|#|pos|height") continue;
    const players: ReturnType<typeof nbaRoster> = [];
    for (const [row] of table.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)) {
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
      if (!cells.length) continue;
      const id = cells[0].match(/\bhref=["'](?:https:\/\/www\.nba\.com)?\/player\/([1-9]\d{0,11})(?:\/|["'])/i)?.[1];
      const full = cellText(cells[0]);
      if (cells.length < 6 || !id || !full || full.length > 80 || /[&<>]/.test(full)) return null;
      const [firstName, ...rest] = full.split(" ");
      const number = cellText(cells[1]);
      const position = cellText(cells[2]);
      if (!/^[FGC](?:-[FGC])?$/.test(position)) return null;
      players.push({ externalId: "nba_player_" + id, firstName, lastName: rest.join(" "),
        jersey: /^\d{1,2}$/.test(number) ? Number(number) : null, position });
    }
    const names = uniqueNames(players, p => p.firstName + " " + p.lastName);
    const overlap = [...names].filter(([key, p]) => p && peers.get(key)).length;
    // ESPN can retain a waived player. Accept a shorter table only for
    // a full-sized club with exactly one surplus, unambiguous ESPN name.
    const singleExtra = singleEspnExtra(players, backup);
    if ((!singleExtra && players.length < backup.length) || players.length > 24 || names.size !== players.length ||
        new Set(players.map(p => p.externalId)).size !== players.length ||
        overlap < Math.max(12, Math.ceil(Math.max(backup.length, players.length) * 0.72))) return null;
    return players;
  }
  return null;
}

export async function teamPageRoster(id: number, backup: { displayName: string }[], request: typeof fetch) {
  const slug = teamSlugs[id - 1610612737];
  if (!slug || backup.length < 12 || backup.length > 24) return null;
  const response = await request("https://www.nba.com/team/" + id + "/" + slug,
    { signal: AbortSignal.timeout(6000), redirect: "error" });
  if (!response.ok || Number(response.headers.get("content-length")) > 4_000_000) return null;
  return teamTable(await response.text(), backup);
}
