// A season-only replay for when the long-running database model is offline.
// No visitor request starts a replay or reads Postgres. Never use a record
// or standings rank as a substitute for a sequence of final scores.
import { z } from "zod";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_ELO_CONFIG, expectedScore, restDaysAdjustment, updateGame } from "./elo";

// Fitted for this season-only replay with a common 1,505 starting rating.
// Keep the multiseason model's parameters separate. See docs/slate-operations.md.
const SEASON_HOME_COURT = 40;

const eastern = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "America/New_York",
});
function day(ms: number) {
  const parts = eastern.formatToParts(ms);
  const [y, m, d] = ["year", "month", "day"].map((key) => Number(parts.find((x) => x.type === key)?.value));
  return Date.UTC(y, m - 1, d);
}
function month(ms: number) {
  return new Date(ms).toISOString().slice(0, 7).replace("-", "");
}
const DAY = 86400000;
const hour = 3600000;
const id = z.string().regex(/^[1-9]\d{0,11}$/);
const team = z.object({
  id: id.refine((v) => +v <= 30),
  abbreviation: z.string().regex(/^[A-Z]{2,4}$/),
  displayName: z.string().trim().min(1).max(70),
});
const score = z.number().int().min(50).max(300);
const result = z.object({
  id,
  tip: z.string().datetime(),
  home: team,
  away: team,
  neutral: z.boolean(),
  inProgress: z.literal(true).optional(),
  final: z.object({ home: score, away: score }).optional(),
});
type Result = z.infer<typeof result>;
const block = z.object({ timestamp: z.number().int(), games: z.array(result).max(499) });
type Block = z.infer<typeof block>;
const event = z.object({
  id,
  date: z.string(),
  season: z.object({ year: z.number(), type: z.number() }),
  status: z.object({ type: z.object({ name: z.string(), completed: z.boolean().optional() }) }),
  competitions: z
    .array(
      z.object({
        type: z.object({ abbreviation: z.string().optional() }).optional(),
        neutralSite: z.boolean().optional(),
        notes: z.array(z.object({ headline: z.string().optional() })).optional(),
        competitors: z.array(
          z.object({
            team: z.unknown(),
            homeAway: z.string(),
            score: z.string().optional(),
            winner: z.boolean().optional(),
          }),
        ),
      }),
    )
    .min(1),
});

export function parseResults(body: unknown, key: string, seasonEnd: number, now: number) {
  const { events } = z.object({ events: z.array(z.unknown()).max(499) }).parse(body);
  const games: Result[] = [];
  for (const raw of events) {
    const e = event.parse(raw);
    if (e.season.year !== seasonEnd || ![2, 3].includes(e.season.type)) continue;
    const c = e.competitions[0];
    // ESPN can label All-Star games and the Cup title game as regular
    // season. Skip them before validating club IDs and regulation scores.
    if (
      c.type?.abbreviation === "ALLSTAR" ||
      c.type?.abbreviation === "CC" ||
      c.notes?.some((n) => /NBA Cup (Championship|Final$)|NBA All-Star/i.test(n.headline ?? ""))
    )
      continue;
    const done = e.status.type.name === "STATUS_FINAL" && e.status.type.completed === true;
    // Keep a live game in the calendar only. Dropping it until the final
    // whistle gives its teams a fictitious rest day in tomorrow's forecast.
    const inProgress = ["STATUS_IN_PROGRESS", "STATUS_HALFTIME", "STATUS_END_PERIOD"].includes(e.status.type.name);
    if (!done && !inProgress && e.status.type.name !== "STATUS_SCHEDULED") continue;
    const home = c.competitors.find((t) => t.homeAway === "home");
    const away = c.competitors.find((t) => t.homeAway === "away");
    const tip = Date.parse(e.date);
    if (!Number.isFinite(tip) || !e.date.endsWith("Z") || month(day(tip)) !== key)
      throw Error("Wrong scoreboard month");
    if (!home || !away || c.competitors.length !== 2) throw Error("Incomplete game");
    if (!done && !c.competitors.every((t) => team.safeParse(t.team).success)) continue; // TBD playoff slots
    const g = result.parse({
      id: e.id,
      tip: new Date(tip).toISOString(),
      home: home.team,
      away: away.team,
      neutral: !!c.neutralSite,
      ...(inProgress ? { inProgress: true } : {}),
      final: done ? { home: Number(home.score), away: Number(away.score) } : undefined,
    });
    if (
      g.home.id === g.away.id ||
      g.home.abbreviation === g.away.abbreviation ||
      (g.final &&
        (tip >= now ||
          g.final.home === g.final.away ||
          (home.winner != null && home.winner !== g.final.home > g.final.away) ||
          (away.winner != null && away.winner !== g.final.home < g.final.away)))
    )
      throw Error("Invalid result");
    games.push(g);
  }
  return games;
}

function makeTeam(t: Result["home"]) {
  return {
    teamId: t.id,
    teamName: t.displayName,
    abbreviation: t.abbreviation,
    rating: DEFAULT_ELO_CONFIG.meanRating,
    wins: 0,
    losses: 0,
    lastGameDate: null as string | null,
    history: [] as Array<{
      gameId: string;
      gameDate: string;
      opponent: { id: string; name: string; abbreviation: string };
      isHome: boolean;
      won: boolean;
      selfScore: number;
      oppScore: number;
      preRating: number;
      postRating: number;
      delta: number;
      expectedWinProb: number;
      opponentRating: number;
      neutral: boolean;
    }>,
  };
}

export function replaySeason(games: Result[], seasonEnd: number, now: number) {
  const teams = new Map<string, ReturnType<typeof makeTeam>>();
  const seen = new Set<string>();
  const forecasts: Array<{
    id: string;
    tip: string;
    home: string;
    away: string;
    homeWin: number;
    neutral: boolean;
    inputs: { homeRating: number; awayRating: number; homeCourt: number; homeRest: number; awayRest: number };
  }> = [];
  function lookup(t: Result["home"]) {
    const existing = teams.get(t.id) ?? makeTeam(t);
    if (existing.abbreviation !== t.abbreviation) throw Error("Conflicting team identity");
    teams.set(t.id, existing);
    return existing;
  }
  const previous = new Map<string, number>();
  const rest = (key: string, when: number) => {
    const last = previous.get(key);
    return restDaysAdjustment(last == null ? null : (when - last) / DAY - 1);
  };
  const cutoff = day(now) + 2 * DAY;
  for (const g of [...games].sort((a, b) => a.tip.localeCompare(b.tip) || a.id.localeCompare(b.id))) {
    if (seen.has(g.id)) throw Error("Duplicate event");
    seen.add(g.id);
    const home = lookup(g.home),
      away = lookup(g.away);
    const when = day(Date.parse(g.tip));
    const homeRestDelta = rest(g.home.id, when),
      awayRestDelta = rest(g.away.id, when);
    // Use the same venue adjustment to rate past results and to forecast future games.
    const homeCourtOverride = g.neutral ? 0 : SEASON_HOME_COURT;
    if (!g.final) {
      if (!g.inProgress && Date.parse(g.tip) > now && when < cutoff && home.history.length && away.history.length) {
        forecasts.push({
          id: g.id,
          tip: g.tip,
          home: home.abbreviation,
          away: away.abbreviation,
          homeWin: expectedScore(home.rating + homeRestDelta, away.rating + awayRestDelta, homeCourtOverride),
          neutral: g.neutral,
          inputs: {
            homeRating: home.rating,
            awayRating: away.rating,
            homeCourt: homeCourtOverride,
            homeRest: homeRestDelta,
            awayRest: awayRestDelta,
          },
        });
      }
      // Scheduled and live games affect projected rest only, never ratings.
      if (g.inProgress || Date.parse(g.tip) > now) {
        previous.set(g.home.id, when);
        previous.set(g.away.id, when);
      }
      continue;
    }
    if (Date.parse(g.tip) >= now) throw Error("A final cannot be in the future");
    const game = updateGame(
      {
        gameId: g.id,
        date: new Date(g.tip),
        homeTeamId: g.home.id,
        awayTeamId: g.away.id,
        homeScore: g.final.home,
        awayScore: g.final.away,
      },
      home.rating,
      away.rating,
      DEFAULT_ELO_CONFIG,
      { homeCourtOverride, homeRestDelta, awayRestDelta },
    );
    for (const u of [game.home, game.away]) {
      const self = u.isHome ? home : away,
        other = u.isHome ? away : home;
      const delta = Math.min(50, Math.max(-50, u.delta));
      self.rating += delta;
      self.lastGameDate = g.tip;
      if (u.won) self.wins++;
      else self.losses++;
      previous.set(self.teamId, when);
      self.history.push({
        gameId: g.id,
        gameDate: g.tip,
        isHome: u.isHome,
        won: u.won,
        neutral: g.neutral,
        opponent: { id: other.teamId, name: other.teamName, abbreviation: other.abbreviation },
        selfScore: u.isHome ? g.final.home : g.final.away,
        oppScore: u.isHome ? g.final.away : g.final.home,
        preRating: u.preRating,
        postRating: self.rating,
        delta,
        expectedWinProb: u.expectedScore,
        opponentRating: u.opponentRating,
      });
    }
  }
  const rows = [...teams.values()]
    .map(({ history, ...t }) => ({
      ...t,
      gamesPlayed: history.length,
      trend5: history.slice(-5).reduce((s, g) => s + g.delta, 0),
    }))
    .sort((a, b) => b.rating - a.rating || a.teamName.localeCompare(b.teamName));
  return { season: seasonEnd - 1 + "-" + String(seasonEnd).slice(-2), rows, forecasts, teams };
}

// Fetch monthly scoreboards once. Refresh only the active month and late
// results at a month boundary. Keep normalized scores, never raw responses.
export class SeasonRatings {
  private blocks = new Map<string, Block>();
  private board?: ReturnType<typeof replaySeason>;
  private checked = 0;
  private next = 0;
  private pending?: Promise<void>;
  private stale = false;
  constructor(
    private opts: { file?: string; now?: () => number; load?: typeof fetch; warn?: (msg: string) => void } = {},
  ) {}
  private now() {
    return (this.opts.now ?? Date.now)();
  }
  private calendar() {
    const today = day(this.now()),
      date = new Date(today);
    const end = date.getUTCFullYear() + (date.getUTCMonth() >= 9 ? 1 : 0);
    const keys = [];
    for (let i = 9; i <= 17; i++) {
      const d = Date.UTC(end - 1, i, 1);
      if (d <= today + DAY) keys.push(month(d));
    }
    return { end, keys };
  }
  private publish(blocks: Map<string, Block>) {
    const { end, keys } = this.calendar();
    const current = keys.map((k) => blocks.get(k)!);
    if (!current.length || current.some((b) => !b || !b.games.length)) throw Error("Missing score block");
    const board = replaySeason(
      current.flatMap((b) => b.games),
      end,
      this.now(),
    );
    if (
      board.rows.length !== 30 ||
      !board.rows.some((t) => t.gamesPlayed) ||
      new Set(board.rows.map((t) => t.abbreviation)).size !== 30
    )
      throw Error("Incomplete season");
    this.board = board;
    this.checked = current[current.length - 1].timestamp;
    this.blocks = blocks;
  }
  async restore() {
    if (!this.opts.file) return;
    try {
      const saved = z.record(block).parse(JSON.parse(await readFile(this.opts.file, "utf8")));
      this.publish(new Map(Object.entries(saved)));
    } catch {
      /* Rebuild on first tick. */
    }
  }
  tick() {
    if (this.pending) return this.pending;
    const now = this.now();
    if (now < this.next) return Promise.resolve();
    this.pending = this.update(now)
      .catch(() => {
        this.stale = true;
        this.next = now + 5 * 60000;
        this.opts.warn?.("Scoreboard refresh failed, retaining previous season ratings");
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
  private async update(now: number) {
    const { end, keys } = this.calendar();
    const blocks = new Map<string, Block>();
    const queue = [...keys];
    const worker = async () => {
      for (let k = queue.shift(); k; k = queue.shift()) {
        const prev = this.blocks.get(k);
        // The last block supplies the board's checked timestamp even in
        // July–September. It cannot use the 72h cache when read() expires
        // after 48h and marks the board stale after one hour.
        const live = k === keys[keys.length - 1] || k >= month(day(now) - DAY);
        if (prev && prev.timestamp <= now && now - prev.timestamp < (live ? 20 * 60000 : 72 * hour)) {
          blocks.set(k, prev);
          continue;
        }
        const res = await (this.opts.load ?? fetch)(
          "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + k + "&limit=500",
          { signal: AbortSignal.timeout(12000), redirect: "error", credentials: "omit" },
        );
        if (!res.ok) throw Error("Scoreboard unavailable");
        const games = parseResults(await res.json(), k, end, now);
        // A new final must not hide the loss of an older final. A matching
        // count can still yield an incomplete replay and altered probabilities.
        const finals = new Set(games.filter((g) => g.final).map((g) => g.id));
        if (!games.length || prev?.games.some((g) => g.final && !finals.has(g.id))) throw Error("Partial scoreboard");
        blocks.set(k, { timestamp: now, games });
      }
    };
    await Promise.all([worker(), worker()]);
    this.publish(blocks);
    this.stale = false;
    this.next = now + 20 * 60000;
    if (this.opts.file) {
      const path = this.opts.file;
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path + ".tmp", JSON.stringify(Object.fromEntries(blocks)), { mode: 0o600 });
        await rename(path + ".tmp", path);
      } catch {
        this.opts.warn?.("Using in-memory Elo cache");
      }
    }
  }
  read(teamId?: string) {
    if (
      !this.board ||
      this.now() - this.checked > 48 * hour ||
      this.checked > this.now() ||
      !this.board.season.startsWith(String(this.calendar().end - 1))
    )
      return;
    const base = {
      season: this.board.season,
      checked: new Date(this.checked).toISOString(),
      stale: this.stale || this.now() - this.checked > hour,
    };
    if (!teamId) return { ...base, rows: this.board.rows, forecasts: this.board.forecasts };
    const team = this.board.teams.get(teamId);
    return team ? { ...base, team } : undefined;
  }
}
