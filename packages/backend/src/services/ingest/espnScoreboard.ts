// Resolves NBA games to ESPN's internal gameIds so we can link to the exact
// ESPN game page (boxscore / gamecast / matchup).
//
// NBA's public feed uses IDs like "0022500123"; ESPN uses its own numeric IDs
// like "401766123". There's no published crosswalk, so we fetch ESPN's public
// scoreboard JSON for the game's date and match by team tricode pair.
//
// Responses are cached per-date in memory for the life of the process.

interface EspnCompetitor {
  team: { abbreviation: string };
  homeAway: "home" | "away";
}

interface EspnEvent {
  id: string;
  date: string;
  competitions: Array<{ competitors: EspnCompetitor[] }>;
}

interface EspnScoreboardResponse {
  events: EspnEvent[];
}

const cache = new Map<string, Map<string, string>>();

// NBA.com and ESPN use slightly different tricodes for a few franchises.
// Keep both directions so lookups succeed regardless of source.
const TRICODE_ALIAS: Record<string, string> = {
  NOP: "NO",
  NO: "NOP",
  UTA: "UTAH",
  UTAH: "UTA",
  GSW: "GS",
  GS: "GSW",
  WAS: "WSH",
  WSH: "WAS",
  SAS: "SA",
  SA: "SAS",
  NYK: "NY",
  NY: "NYK",
  // Brooklyn and Phoenix occasionally appear with the legacy Basketball-
  // Reference style codes on older ESPN endpoints.
  BKN: "BRK",
  BRK: "BKN",
  PHX: "PHO",
  PHO: "PHX",
};

function canonicalPair(a: string, b: string): string {
  return [a, b].map((s) => s.toUpperCase()).sort().join("|");
}

function addAliases(pair: string, map: Map<string, string>, eventId: string): void {
  map.set(pair, eventId);
  // Also index alias variants so lookups succeed regardless of which source
  // uses which tricode.
  const [a, b] = pair.split("|");
  const aliasA = TRICODE_ALIAS[a] ?? a;
  const aliasB = TRICODE_ALIAS[b] ?? b;
  for (const x of [a, aliasA]) {
    for (const y of [b, aliasB]) {
      const alt = [x, y].sort().join("|");
      if (!map.has(alt)) map.set(alt, eventId);
    }
  }
}

async function fetchEspnScoreboard(dateYYYYMMDD: string, fetchImpl: typeof fetch): Promise<Map<string, string>> {
  const cached = cache.get(dateYYYYMMDD);
  if (cached) return cached;

  const url = `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${dateYYYYMMDD}`;
  const res = await fetchImpl(url, {
    headers: { "User-Agent": "Mozilla/5.0 (LFG-Analytics)", Accept: "application/json" },
  });
  const map = new Map<string, string>();
  if (!res.ok) {
    cache.set(dateYYYYMMDD, map);
    return map;
  }
  const json = (await res.json()) as EspnScoreboardResponse;
  for (const ev of json.events ?? []) {
    const comp = ev.competitions?.[0];
    if (!comp) continue;
    const home = comp.competitors.find((c) => c.homeAway === "home")?.team.abbreviation;
    const away = comp.competitors.find((c) => c.homeAway === "away")?.team.abbreviation;
    if (!home || !away) continue;
    addAliases(canonicalPair(home, away), map, ev.id);
  }
  cache.set(dateYYYYMMDD, map);
  return map;
}

function toYYYYMMDD(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

export interface EspnLookupInput {
  date: Date;
  homeAbbrev: string;
  awayAbbrev: string;
}

/** Batch-resolve ESPN gameIds. Returns a map keyed by `${iso}|${home}|${away}`. */
export async function resolveEspnGameIds(
  inputs: EspnLookupInput[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, string>> {
  const datesNeeded = new Set<string>();
  // Check ±2 days around each game — NBA.com stores gameDateEst (US East)
  // but our Date objects get serialized as UTC, and ESPN indexes by US local
  // date. Two-day window captures late-night East-coast tipoffs and West-coast
  // games whose UTC date straddles midnight.
  for (const i of inputs) {
    const d = new Date(i.date);
    for (let delta = -2; delta <= 2; delta++) {
      datesNeeded.add(toYYYYMMDD(new Date(d.getTime() + delta * 86400000)));
    }
  }

  const scoreboards = new Map<string, Map<string, string>>();
  await Promise.all(
    Array.from(datesNeeded).map(async (d) => {
      try {
        scoreboards.set(d, await fetchEspnScoreboard(d, fetchImpl));
      } catch {
        scoreboards.set(d, new Map());
      }
    }),
  );

  const out = new Map<string, string>();
  for (const i of inputs) {
    const pair = canonicalPair(i.homeAbbrev, i.awayAbbrev);
    const d = new Date(i.date);
    const candidates: string[] = [];
    for (let delta = 0; delta <= 2; delta++) {
      if (delta === 0) candidates.push(toYYYYMMDD(d));
      else {
        candidates.push(toYYYYMMDD(new Date(d.getTime() - delta * 86400000)));
        candidates.push(toYYYYMMDD(new Date(d.getTime() + delta * 86400000)));
      }
    }
    for (const cand of candidates) {
      const map = scoreboards.get(cand);
      const id = map?.get(pair);
      if (id) {
        out.set(`${i.date.toISOString()}|${i.homeAbbrev}|${i.awayAbbrev}`, id);
        break;
      }
    }
  }
  return out;
}

/** Fallback: ESPN's scoreboard page for a date (still ESPN, not NBA.com). */
export function espnScoreboardUrl(date: Date): string {
  return `https://www.espn.com/nba/scoreboard/_/date/${toYYYYMMDD(date)}`;
}
