import { identifiedBook } from "./marketPair";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { BestGameBet } from "../bestBets/computeBestBets";
import { publicSpread } from "../slates/publicModel";
import { seasonHomeMargin } from "./seasonMargin";
import type { SeasonRatings } from "./seasonElo";

const hour = 3_600_000;
const date = z.string().datetime();
const team = z.string().regex(/^[A-Z]{2,4}$/);
const score = z.number().int().min(50).max(300);
const record = z.object({
  id: z.string().regex(/^[1-9]\d{0,11}$/),
  tip: date, home: team, away: team,
  captured: date,
  homeWin: z.number().min(0).max(1),
  inputs: z.object({homeRating:z.number(),awayRating:z.number(),homeCourt:z.number(),
    homeRest:z.number(),awayRest:z.number()}).optional(),
  experimental: z.object({
    captured: date, observed: date, homeLine: z.number().finite(), book: z.string().trim().min(1).max(100),
    margin: z.number().finite(), homeWin: z.number().gt(0).lt(1),
  }).optional(),
  spread: z.object({
    captured: date, side: z.enum(["home", "away"]),
    homeLine: z.number().finite(), book: z.string().trim().min(1).max(100),
  }).optional(),
  final: z.object({ home: score, away: score }).optional(),
  void: z.boolean().optional(),
}).refine(g => g.home !== g.away && Date.parse(g.captured) < Date.parse(g.tip) &&
  (!g.experimental || (Date.parse(g.experimental.captured) < Date.parse(g.tip) &&
    Date.parse(g.experimental.observed) <= Date.parse(g.experimental.captured) &&
    Date.parse(g.experimental.captured) - Date.parse(g.experimental.observed) <= 60_000)) &&
  (!g.spread || Date.parse(g.spread.captured) < Date.parse(g.tip)) &&
  (!g.final || (!g.void && g.final.home !== g.final.away)));
const archive = z.object({
  season: z.string().regex(/^\d{4}-\d{2}$/),
  checked: date, started: date, games: z.array(record).max(1800),
});
type Entry = z.infer<typeof record>;
type Archive = z.infer<typeof archive>;
const aliases: Record<string, string> = {
  NOP: "NO", UTA: "UTAH", GSW: "GS", WAS: "WSH", SAS: "SA", NYK: "NY", BRK: "BKN", PHO: "PHX",
};

// One forward-only record per public event. Never turn a historical replay
// or an operator's private result into a pick. The worker reads the same
// verified scoreboard already in memory and shares scheduled summaries
// with the public slate. No SQL query is needed for observation or grading.
export class AccuracyLedger {
  private data?: Archive;
  private retiring?: Archive;
  private writing = Promise.resolve();
  private volatile = false;
  private preserveFile = false;
  private stale = false;
  constructor(private options: {
    file?: string; now?: () => number; warn?: (message: string) => void;
    quote?: typeof publicSpread;
  } = {}) {}
  private now() { return (this.options.now ?? Date.now)(); }
  async restore() {
    if (!this.options.file) return;
    try {
      const data = archive.parse(JSON.parse(await readFile(this.options.file, "utf8")));
      const now = this.now();
      if (Date.parse(data.checked) > now || Date.parse(data.started) > now ||
          new Set(data.games.map(g => g.id)).size !== data.games.length ||
          data.games.some(g => Date.parse(g.captured) > now ||
            (g.experimental && Date.parse(g.experimental.captured) > now) ||
            (g.spread && Date.parse(g.spread.captured) > now) || (g.final && Date.parse(g.tip) >= Date.parse(data.checked)))) {
        throw new Error("Untrusted forecast archive");
      }
      this.data = data;
      this.preserveFile = false;
      this.volatile = false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      // A read failure is not an empty season. Keep observing in memory
      // while preserving the on-disk record for inspection and recovery.
      this.preserveFile = true;
      this.volatile = true;
      this.options.warn?.("Accuracy archive unavailable, original preserved");
    }
  }
  private persist() {
    const file = this.options.file;
    if (!file || this.preserveFile) return Promise.resolve();
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const store = async (target: string, data: Archive) => {
        const temp = target + "." + process.pid + ".tmp";
        await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
        await rename(temp, target);
      };
      // Write the old season first. If archiving fails, leave the active
      // file intact and retry before the next attempt to overwrite it.
      if (this.retiring) {
        await store(file.replace(/\.json$/, "") + "." + this.retiring.season + ".json", this.retiring);
        this.retiring = undefined;
      }
      if (this.data) await store(file, this.data);
      this.volatile = false;
    }).catch(() => {
      this.volatile = true;
      this.options.warn?.("Using in-memory forecast history");
    });
    return this.writing;
  }
  async observe(ratings: Pick<SeasonRatings, "read">) {
    const board = ratings.read();
    this.stale = !board || board.stale;
    if (!board || !("forecasts" in board) || board.stale || board.checked === this.data?.checked) return;
    const now = this.now(), captured = new Date(now).toISOString();
    if (Date.parse(board.checked) > now || (this.data && Date.parse(board.checked) < Date.parse(this.data.checked))) return;
    if (this.data && this.data.season !== board.season) {
      if (this.data.season > board.season || this.retiring) return;
      this.retiring = this.data;
    }
    const data: Archive = this.data?.season === board.season
      ? this.data : { season: board.season, checked: board.checked, started: captured, games: [] };
    const games = new Map(data.games.map(g => [g.id, g]));
    for (const f of board.forecasts) {
      if (!(Date.parse(f.tip) > now)) continue;
      const prev = games.get(f.id);
      if (prev) {
        if (prev.tip !== f.tip || prev.home !== f.home || prev.away !== f.away) {
          prev.void = true;
          delete prev.final;
        }
        continue;
      }
      const parsed = record.safeParse({ ...f, captured });
      if (parsed.success) games.set(f.id, parsed.data);
    }
    for (const row of board.rows) {
      const history = ratings.read(row.teamId);
      if (!history || !("team" in history)) continue;
      for (const h of history.team.history) {
        const game: Entry | undefined = games.get(h.gameId);
        if (!game || game.void || !h.isHome || Date.parse(game.tip) >= Date.parse(board.checked)) continue;
        if (game.tip !== h.gameDate || row.abbreviation !== game.home || h.opponent.abbreviation !== game.away) {
          game.void = true;
          delete game.final;
          continue;
        }
        if (score.safeParse(h.selfScore).success && score.safeParse(h.oppScore).success && h.selfScore !== h.oppScore) {
          game.final = { home: h.selfScore, away: h.oppScore };
        }
      }
    }
    data.checked = board.checked;
    data.games = [...games.values()].sort((a, b) => b.tip.localeCompare(a.tip));
    this.data = data;
    await this.persist();

    // Require a fresh fixture, quote and probability in the same pass.
    // Only the first qualifying pregame observation counts. Missing prices
    // retry on the next ratings refresh, independent of visitor activity.
    const due = board.forecasts.filter(f => {
      const g = games.get(f.id);
      return g && !g.void && !g.final && !g.experimental &&
        Date.parse(g.tip) > now && Date.parse(g.tip) - now <= 24 * hour;
    });
    let changed = false;
    const worker = async () => {
      for (let f = due.shift(); f; f = due.shift()) {
        const g = games.get(f.id)!;
        const projected = seasonHomeMargin(f.homeWin);
        if (projected == null || g.experimental || this.now() >= Date.parse(g.tip)) continue;
        const quote = await (this.options.quote ?? publicSpread)(f).catch(() => undefined);
        const at = this.now();
        // A shared preview can predate this pass by up to a minute. The
        // observation itself must fall in the final 24 hours before tip.
        if (!quote || this.data !== data || data.checked !== board.checked ||
            quote.observed < Date.parse(g.tip) - 24 * hour ||
            !(quote.observed <= at && at - quote.observed <= 60_000 && at < Date.parse(g.tip))) continue;
        const candidate = record.safeParse({ ...g, experimental: {
          book: quote.book, homeLine: quote.homeLine, observed: new Date(quote.observed).toISOString(),
          captured: new Date(at).toISOString(), homeWin: f.homeWin, margin: Math.round(projected * 10) / 10,
        } });
        if (!candidate.success) continue;
        g.experimental = candidate.data.experimental;
        changed = true;
      }
    };
    await Promise.all([worker(), worker()]);
    if (changed) await this.persist();
  }
  // Only published Best Bets sides qualify, never an implied handicap
  // from Elo. The database may be asleep or have no quote for this game.
  async recordSpreads(bets: BestGameBet[]) {
    if (!this.data || !bets.length) return;
    let changed = false;
    const now = this.now();
    for (const bet of bets) {
      if (bet.market !== "spread" || !bet.observedAt || !bet.generatedAt ||
          !(Date.parse(bet.observedAt) <= Date.parse(bet.generatedAt) && Date.parse(bet.generatedAt) <= now) ||
          ("isPregame" in bet && bet.isPregame === false) ||
          !(Date.parse(bet.gameDate) > now) || typeof bet.gameLabel !== "string" ||
          !identifiedBook(bet.bookSource) ||
          !Number.isFinite(bet.modelValue) || !Number.isFinite(bet.bookLine)) continue;
      const [away, home] = bet.gameLabel.split(" @ ").map(code => aliases[code] ?? code);
      const game = this.data.games.find(g => g.tip === bet.gameDate && g.home === home && g.away === away);
      const edge = bet.modelValue + bet.bookLine;
      if (!game || game.void || game.spread || !edge || bet.side !== (edge > 0 ? "home" : "away")) continue;
      const candidate = record.safeParse({ ...game, spread: {
        side: bet.side, homeLine: bet.bookLine, book: bet.bookSource, captured: new Date(now).toISOString(),
      } });
      if (!candidate.success) continue;
      game.spread = candidate.data.spread;
      changed = true;
    }
    if (changed) await this.persist();
  }
  read() {
    if (!this.data) return;
    return {
      ...this.data, volatile: this.volatile,
      stale: this.stale || this.now() - Date.parse(this.data.checked) > hour,
    };
  }
}
