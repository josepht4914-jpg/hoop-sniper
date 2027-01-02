// Only final ESPN summaries can contribute observations. Never use these
// fields in the pregame feature builder, even when replaying an old game.
export interface PostgameGame {
  id: string;
  tip: string;
  home: string;
  away: string;
  final?: { home: number; away: number };
}

interface Counts {
  fgm?: number;
  fga?: number;
  tpa?: number;
  ftm?: number;
  fta?: number;
  reb?: number;
  oreb?: number;
  ast?: number;
  steals?: number;
  blocks?: number;
  turnovers?: number;
  fouls?: number;
}

export interface TeamBox extends Counts {
  team: string;
  pts: number;
  tpm?: number;
  quarters?: number[]; // Includes extra periods after Q4.
  possessions?: number; // Estimate from the team box, not possession logs.
}

export interface PlayerBox extends Counts {
  id: string;
  name: string;
  team: string;
  dnp: boolean;
  min?: number;
  pts?: number;
  threes?: number;
  starter?: boolean;
  reason?: string;
}

export interface PostgameBox {
  id: string;
  home: TeamBox;
  away: TeamBox;
  players: PlayerBox[];
  pace?: number; // Estimated possessions per team, per 48 minutes.
  overtime?: number;
}

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const rows = (v: unknown) => (Array.isArray(v) ? v.map(row) : []);
const text = (v: unknown) => (typeof v === "string" && v.length <= 120 ? v.trim() : "");
const id = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,11}$/.test(v);
const round = (n: number) => Math.round(n * 10) / 10;
const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  month: "2-digit",
  day: "2-digit",
  year: "numeric",
});
function day(v: unknown) {
  const date = text(v);
  const t = Date.parse(date);
  if (Number.isFinite(t) && /(?:Z|[+-]\d\d:\d\d)$/.test(date)) return eastern.format(t);
}

function count(v: unknown, max = 300) {
  const n = typeof v === "number" ? v : /^\d{1,3}$/.test(text(v)) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= max ? n : undefined;
}

function minutes(v: unknown) {
  const clock = /^(\d{1,2}):([0-5]\d)$/.exec(text(v));
  return clock ? Number(clock[1]) + Number(clock[2]) / 60 : count(v, 99);
}

function shots(v: unknown): [number?, number?] {
  const parts = /^(\d{1,3})\s*[-/]\s*(\d{1,3})$/.exec(text(v));
  return parts && +parts[1] <= +parts[2] && +parts[2] <= 200 ? [+parts[1], +parts[2]] : [];
}

function shooting(fg: unknown, three: unknown, ft: unknown, pts?: number) {
  const [fgm, fga] = shots(fg),
    [tpm, tpa] = shots(three),
    [ftm, fta] = shots(ft);
  // Retain the independently verified score when shooting splits conflict.
  if (
    (fgm != null && tpm != null && (tpm > fgm || tpa! - tpm > fga! - fgm)) ||
    (pts != null && fgm != null && tpm != null && ftm != null && fgm * 2 + tpm + ftm !== pts)
  )
    return {};
  return { fgm, fga, tpm, tpa, ftm, fta };
}

function teamStats(side: Row, group: Row): TeamBox | null {
  const team = text(row(side.team).abbreviation);
  const pts = count(side.score);
  if (pts == null || pts < 50) return null;
  const periods = rows(side.linescores).map((p) => count(p.displayValue ?? p.value, 100));
  const quarters =
    periods.length >= 4 &&
    periods.length <= 16 &&
    periods.every((n): n is number => n != null) &&
    periods.reduce((total, n) => total + n, 0) === pts
      ? periods
      : undefined;
  const stats = rows(group.statistics);
  const value = (...names: string[]) => {
    for (const name of names) {
      const matches = stats.filter((s) => s.name === name);
      if (matches.length === 1) return matches[0].displayValue ?? matches[0].value;
    }
  };
  const box: TeamBox = {
    team,
    pts,
    quarters,
    ...shooting(
      value("fieldGoalsMade-fieldGoalsAttempted"),
      value("threePointFieldGoalsMade-threePointFieldGoalsAttempted"),
      value("freeThrowsMade-freeThrowsAttempted"),
      pts,
    ),
    reb: count(value("totalRebounds", "rebounds")),
    oreb: count(value("offensiveRebounds")),
    ast: count(value("assists")),
    steals: count(value("steals")),
    blocks: count(value("blocks")),
    turnovers: count(value("totalTurnovers", "turnovers")),
    fouls: count(value("fouls", "personalFouls")),
  };
  const { fga, fta, oreb, turnovers } = box;
  if (fga != null && fta != null && oreb != null && turnovers != null && oreb <= fga) {
    const estimate = fga + 0.44 * fta - oreb + turnovers;
    if (estimate > 0) box.possessions = round(estimate);
  }
  return box;
}

function playerStats(sheet: Row, entry: Row, team: string): PlayerBox | null {
  const athlete = row(entry.athlete);
  const name = text(athlete.displayName) || text(athlete.fullName);
  if (!id(athlete.id) || !name) return null;
  const player: PlayerBox = { id: athlete.id, name, team, dnp: entry.didNotPlay === true };
  if (typeof entry.starter === "boolean") player.starter = entry.starter;
  if (player.dnp) {
    player.reason = text(entry.reason) || undefined;
    return player;
  }
  if (!Array.isArray(sheet.labels) || !Array.isArray(entry.stats)) return null;
  const labels = sheet.labels.map((label) => text(label).toUpperCase());
  const stats = entry.stats;
  if (labels.length !== stats.length || new Set(labels).size !== labels.length) return null;
  const field = (...names: string[]) => stats[labels.findIndex((label) => names.includes(label))];
  const min = minutes(field("MIN"));
  // A rounded zero with no evidence of an appearance is ambiguous. A
  // missing player row must never turn into an under, a zero or a DNP.
  if (min == null || (min === 0 && entry.didNotPlay !== false)) return null;
  const pts = count(field("PTS"), 150);
  const { tpm, ...splits } = shooting(field("FG", "FGM-A"), field("3PT", "3P", "3PM-A"), field("FT", "FTM-A"), pts);
  return {
    ...player,
    min,
    pts,
    ...splits,
    threes: tpm,
    reb: count(field("REB"), 80),
    oreb: count(field("OREB", "OR"), 60),
    ast: count(field("AST"), 60),
    steals: count(field("STL"), 30),
    blocks: count(field("BLK"), 30),
    turnovers: count(field("TO", "TOV"), 40),
    fouls: count(field("PF"), 15),
  };
}

export function parsePostgameBox(data: unknown, game: PostgameGame): PostgameBox | null {
  const header = row(row(data).header);
  const comp = rows(header.competitions)[0];
  const status = row(row(comp?.status).type);
  if (
    !id(game.id) ||
    header.id !== game.id ||
    comp?.id !== game.id ||
    status.completed !== true ||
    status.name !== "STATUS_FINAL" ||
    (status.state != null && status.state !== "post") ||
    !day(game.tip) ||
    day(comp.date) !== day(game.tip) ||
    (!game.final && Date.parse(text(comp.date)) !== Date.parse(game.tip))
  )
    return null;
  const sides = rows(comp.competitors);
  const h = sides.find((s) => s.homeAway === "home"),
    a = sides.find((s) => s.homeAway === "away");
  if (
    !h ||
    !a ||
    sides.length !== 2 ||
    game.home === game.away ||
    row(h.team).abbreviation !== game.home ||
    row(a.team).abbreviation !== game.away ||
    !id(row(h.team).id) ||
    !id(row(a.team).id) ||
    row(h.team).id === row(a.team).id
  )
    return null;

  const box = row(row(data).boxscore);
  const players: PlayerBox[] = [];
  const seen = new Set<string>();
  function parseSide(side: Row) {
    const team = row(side.team);
    const matches = (group: Row) =>
      row(group.team).id === team.id &&
      (!row(group.team).abbreviation || row(group.team).abbreviation === team.abbreviation);
    const groups = rows(box.players).filter(matches);
    const totals = rows(box.teams).filter(matches);
    if (groups.length !== 1 || totals.length > 1) return null;
    const result = teamStats(side, totals[0] ?? {});
    if (!result) return null;
    let active = 0,
      totalPts = 0;
    for (const sheet of rows(groups[0].statistics)) {
      for (const entry of rows(sheet.athletes)) {
        const player = playerStats(sheet, entry, result.team);
        if (!player) continue;
        if (seen.has(player.id)) return null;
        seen.add(player.id);
        if (!player.dnp) {
          if (player.pts == null) return null;
          active++;
          totalPts += player.pts;
        }
        players.push(player);
      }
    }
    // A scoreboard can go final before its individual stat rows catch up.
    // Retry instead of locking an obviously partial box as ground truth.
    return active >= 5 && totalPts === result.pts ? result : null;
  }

  const home = parseSide(h),
    away = parseSide(a);
  if (
    !home ||
    !away ||
    home.pts === away.pts ||
    (game.final && (game.final.home !== home.pts || game.final.away !== away.pts)) ||
    (h.winner != null && h.winner !== home.pts > away.pts) ||
    (a.winner != null && a.winner !== away.pts > home.pts)
  )
    return null;

  const out: PostgameBox = { id: game.id, home, away, players };
  if (home.quarters && away.quarters && home.quarters.length === away.quarters.length) {
    for (let i = 4; i < home.quarters.length; i++) {
      const subtotal = (q: number[]) => q.slice(0, i).reduce((sum, n) => sum + n, 0);
      if (subtotal(home.quarters) !== subtotal(away.quarters)) return null;
    }
    out.overtime = home.quarters.length - 4;
  }
  // Missing scoreless players can escape the points check. Even without
  // full linescores each team must cover at least 48 minutes per position.
  // Allow a half-minute of rounding per appearance in ESPN's integer box.
  const duration = 48 + (out.overtime ?? 0) * 5;
  for (const side of [home, away]) {
    const active = players.filter((p) => p.team === side.team && !p.dnp);
    const total = active.reduce((n, p) => n + p.min!, 0);
    const tolerance = active.length * 0.5;
    if (total < 5 * duration - tolerance) return null;
    if (out.overtime != null && (active.some((p) => p.min! > duration) || total > 5 * duration + tolerance))
      return null;
  }
  if (out.overtime != null && home.possessions != null && away.possessions != null) {
    out.pace = round((((home.possessions + away.possessions) / 2) * 48) / duration);
  }
  return out;
}

export async function fetchPostgameBox(game: PostgameGame, request = fetch): Promise<PostgameBox | null> {
  if (!id(game.id) || !day(game.tip) || Date.parse(game.tip) >= Date.now()) return null;
  try {
    const response = await request(
      "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=" + game.id,
      { redirect: "error", signal: AbortSignal.timeout(4500) },
    );
    if (!response.ok) return null;
    return parsePostgameBox(await response.json(), game);
  } catch {
    // Preserve the settled game record and allow a later refresh to retry.
    return null;
  }
}
