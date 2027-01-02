// Basketball-Reference Advanced Stats ingest. Pulls per-player BPM
// (Box Plus/Minus) for the current season, converts to impactValue,
// and writes back to Player.impactValue.
//
// Why BPM: it's the standard league-wide all-in-one rating that
// already accounts for defense (via stocks + teammate-on/off
// adjustments). Solves the under-rating problem for defensive
// specialists (Dort, Anunoby, Mikal Bridges) and the
// missing-curation problem for any non-star (Quickley, Hachimura).
//
// Source: https://www.basketball-reference.com/leagues/NBA_<year>_advanced.html
// Returns an HTML table with one row per player. We extract
// player_name, MP (total minutes), G (games), MPG (computed), and BPM.
//
// impactValue formula:
//   raw = max(0, (BPM + 2) × 8)              // -2 BPM (replacement) → 0; +8 (MVP) → 80
//   minutesScale = clamp(mpg / 25, 0.4, 1.0) // <25 MPG dampens; ≥25 full credit
//   gamesScale = clamp(games / 30, 0.3, 1.0) // small-sample protection
//   impactValue = min(100, round(raw × minutesScale × gamesScale))
//
// This puts:
//   Jokic (BPM ~12, mpg 35, g 70+):    max=112 capped at 100
//   Dort (BPM ~2, mpg 30, g 70):       32 (was 0 in manual curation)
//   Quickley (BPM ~2.5, mpg 30, g 60): 36 (was 0 in manual curation)
//   Ingram (BPM ~2, mpg 32, g 50):     32 (close to manual 25)
//   Bench player (BPM 0, mpg 14, g 50): 0.56 × 1 × 16 ≈ 9
//
// Idempotent — re-running upserts impactValue. Manual curations on
// `Player.impactValue` are overwritten because BPM is the source of
// truth going forward; if you want a manual override system, add a
// `Player.manualImpactOverride Float?` column and prefer that when set.

import prisma from "../../db";
import { activePlayers } from "./activeRoster";

const BBR_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml",
  "Accept-Language": "en-US,en;q=0.9",
};

function currentSeasonYear(now = new Date()): number {
  // BBR uses the END year of the season — 2025-26 season = 2026.
  // NBA seasons run Oct → Apr/Jun, so we use this year if month >= 8,
  // else last year.
  const m = now.getUTCMonth() + 1;
  const y = now.getUTCFullYear();
  return m >= 8 ? y + 1 : y;
}

export interface AdvancedPlayerRow {
  rawName: string; // as printed by BBR (e.g. "Nikola Jokić")
  team: string | null;
  position: string | null;
  games: number;
  minutesPlayed: number;
  bpm: number | null; // Box Plus/Minus
  vorp: number | null; // Value Over Replacement Player (season cumulative)
  per: number | null; // Player Efficiency Rating (informational)
}

// HTML parser tuned for BBR's advanced-stats table. We don't pull in
// a general-purpose parser to keep deps lean — the table has a
// stable structure and the data-stat attribute makes per-cell
// extraction resilient to layout changes (which DO happen — BBR
// renamed `player` → `name_display`, `g` → `games`, `team_id` →
// `team_name_abbr` in 2024-25, and dropped data-row on individual
// rows; this parser is keyed on the current 2025-26 schema).
function parseAdvancedTable(html: string): AdvancedPlayerRow[] {
  // Find the <table id="advanced">…</table> block. BBR no longer
  // wraps this in HTML comments (they did historically for some
  // tables); the advanced-stats table renders inline.
  const tableMatch = html.match(
    /<table[^>]*id=["']advanced["'][^>]*>([\s\S]*?)<\/table>/,
  );
  if (!tableMatch) return [];
  const tableHtml = tableMatch[1];
  // Pull tbody rows. BBR includes thead group rows that we want to
  // skip — those rows have `class="thead"`. Real player rows have
  // a player <td> with data-stat="name_display".
  const rows: AdvancedPlayerRow[] = [];
  const trRegex = /<tr(?![^>]*class=["'][^"']*thead)[^>]*>([\s\S]*?)<\/tr>/g;
  let m: RegExpExecArray | null;
  while ((m = trRegex.exec(tableHtml)) !== null) {
    const rowHtml = m[1];
    const cell = (stat: string): string | null => {
      const re = new RegExp(
        `<(?:td|th)[^>]*data-stat=["']${stat}["'][^>]*>([\\s\\S]*?)</(?:td|th)>`,
      );
      const cm = rowHtml.match(re);
      if (!cm) return null;
      const text = cm[1]
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .trim();
      return text || null;
    };
    const num = (s: string | null): number | null => {
      if (s == null) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const player = cell("name_display");
    if (!player) continue;
    rows.push({
      rawName: player,
      team: cell("team_name_abbr"),
      position: cell("pos"),
      games: num(cell("games")) ?? 0,
      minutesPlayed: num(cell("mp")) ?? 0,
      bpm: num(cell("bpm")),
      vorp: num(cell("vorp")),
      per: num(cell("per")),
    });
  }
  return rows;
}

// Convert BPM + minutes + games → impactValue on a 0-100 scale.
// Pure function exported for unit testability.
export function computeImpactValueFromBpm(
  bpm: number | null,
  mpg: number,
  games: number,
): number {
  if (bpm == null || !Number.isFinite(bpm) || !Number.isFinite(mpg) || mpg <= 0 ||
      !Number.isSafeInteger(games) || games <= 0) return 0;
  // BPM scale: -2 = replacement-level; 0 = average starter; +5 = All-Star;
  // +8 = MVP candidate. Map to 0-80 base via (BPM + 2) × 8.
  const raw = Math.max(0, (bpm + 2) * 8);
  // Minutes scaling — a high-BPM player in 12 mpg isn't moving the
  // needle much. Floor at 0.4 so a returning star whose MPG is being
  // ramped up doesn't get zero impact for one bad game's worth of mpg.
  const minutesScale = Math.max(0.4, Math.min(1.0, mpg / 25));
  // Games scaling — protect against BPM noise on small samples
  // (e.g. a rookie with 8 games and BPM=15).
  const gamesScale = Math.max(0.3, Math.min(1.0, games / 30));
  return Math.min(100, Math.round(raw * minutesScale * gamesScale));
}

// Lightweight name normalization for matching BBR names against our
// roster. Strips diacritics, punctuation, suffixes (Jr., III) and
// case. Matches our `canonName` semantics in expertConsensus.ts.
function normName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.'`"\-]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export interface ImpactRefreshResult {
  rowsScraped: number;
  rowsMatched: number;
  playersUpdated: number;
  unmatchedSample: string[]; // first 10 unmatched names for debugging
  topUpdates: Array<{ name: string; bpm: number; impactValue: number }>;
}

// Scrape the BBR advanced-stats page for the current season and
// rewrite Player.impactValue based on BPM. Writes are idempotent. Propagate
// failures so the scheduler never marks a partial refresh as complete.
export async function refreshImpactValuesFromBpm(opts: {
  fetchImpl?: typeof fetch;
  seasonYear?: number;
} = {}): Promise<ImpactRefreshResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const year = opts.seasonYear ?? currentSeasonYear();
  const url = `https://www.basketball-reference.com/leagues/NBA_${year}_advanced.html`;
  const res = await fetchImpl(url, { headers: BBR_HEADERS });
  if (!res.ok) {
    throw new Error(`BBR ${year} advanced fetch HTTP ${res.status}`);
  }
  const html = await res.text();
  const rows = parseAdvancedTable(html);
  if (rows.length === 0) {
    throw new Error(`BBR ${year}: parsed 0 rows from advanced_stats table`);
  }

  // Aggregate per-player. BBR splits TOT/team rows for traded players
  // — keep the TOT row as the canonical full-season aggregate.
  const byName = new Map<string, AdvancedPlayerRow>();
  const ambiguous = new Set<string>();
  const identity = (name: string) => name.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");
  const aggregate = (row: AdvancedPlayerRow) => /^(?:TOT|[2-9]TM)$/.test(row.team ?? "");
  for (const r of rows) {
    if (r.bpm == null || !Number.isSafeInteger(r.games) || r.games <= 0 || r.minutesPlayed <= 0) continue;
    const key = normName(r.rawName);
    if (!key || key === "player") continue;
    if (ambiguous.has(key)) continue;
    const old = byName.get(key);
    if (old && identity(old.rawName) !== identity(r.rawName)) {
      ambiguous.add(key);
      byName.delete(key);
      continue;
    }
    if (!old || (aggregate(r) !== aggregate(old) ? aggregate(r) : r.games > old.games)) {
      byName.set(key, r);
    }
  }
  if (!byName.size) throw new Error("No usable BPM observations");

  const players = await prisma.player.findMany({
    where: activePlayers(),
    select: { id: true, firstName: true, lastName: true, impactValue: true },
  });
  const playerByNorm = new Map<string, typeof players[number] | null>();
  for (const p of players) {
    const key = normName(`${p.firstName} ${p.lastName}`);
    playerByNorm.set(key, playerByNorm.has(key) ? null : p);
  }

  let matched = 0;
  let updated = 0;
  const unmatched: string[] = [];
  // Track ALL writes; sort + slice the top 15 at the end so the
  // preview reflects the actual leaderboard, not whatever rows
  // happened to appear first in the BBR table.
  const allUpdates: Array<{ name: string; bpm: number; impactValue: number }> = [];

  for (const [normKey, row] of byName) {
    const player = playerByNorm.get(normKey);
    if (!player || row.bpm == null) {
      if (unmatched.length < 10) unmatched.push(row.rawName);
      continue;
    }
    matched++;
    const mpg = row.minutesPlayed / row.games;
    const impactValue = computeImpactValueFromBpm(row.bpm, mpg, row.games);
    if (Math.abs((player.impactValue ?? 0) - impactValue) < 0.5) {
      continue;
    }
    await prisma.player.update({
      where: { id: player.id },
      data: { impactValue },
      select: { id: true },
    });
    updated++;
    allUpdates.push({
      name: `${player.firstName} ${player.lastName}`,
      bpm: row.bpm,
      impactValue,
    });
  }
  if (!matched) throw new Error("BPM feed did not match any roster players");

  // True top-15 across all writes.
  const topUpdates = allUpdates
    .sort((a, b) => b.impactValue - a.impactValue)
    .slice(0, 15);

  return {
    rowsScraped: rows.length,
    rowsMatched: matched,
    playersUpdated: updated,
    unmatchedSample: unmatched,
    topUpdates,
  };
}
