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
