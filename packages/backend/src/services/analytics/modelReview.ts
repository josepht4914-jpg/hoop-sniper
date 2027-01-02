import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AccuracyLedger } from "./accuracy";
import type { SeasonRatings } from "./seasonElo";
import type { Snapshot } from "../slates/slateInputs";
import type { BestBetsResult } from "../bestBets/computeBestBets";
import { publicPrices } from "../slates/publicModel";
import { seasonTotal } from "./seasonTotal";
import { fetchPostgameBox, type PostgameBox } from "./postgameBox";
import {
  assessCalibration,
  correctedForecast,
  type CalibrationResult,
  type CalibrationRow,
} from "./walkForward";
import {
  alias,
  bestRows,
  eligibleForecast,
  gradeForecast,
  matchupRows,
  prediction,
  publicRows,
  slateModel,
  target,
  type Forecast,
} from "./reviewPredictions";

type History = NonNullable<ReturnType<AccuracyLedger["read"]>>;
type Fixture = Pick<History["games"][number], "id" | "tip" | "home" | "away">;
type Decision = Pick<CalibrationResult, "market" | "model" | "status" | "adjustment"> & {
  at: string;
  candidate?: number; // Persist the frozen trial even while adjustment is zero.
};
const hour = 3600000;
function seasonAt(time: number) {
  const d = new Date(time),
    start = d.getUTCFullYear() - (d.getUTCMonth() < 8 ? 1 : 0);
  return start + "-" + String(start + 1).slice(-2);
}
const iso = (ms: number) => new Date(ms).toISOString();
const id = /^[1-9]\d{0,11}$/;
const stamp = z.string().datetime();
const team = z.string().regex(/^[A-Z]{2,4}$/);
const saved = z
  .object({
    id: z.string().regex(id),
    tip: stamp,
    home: team,
    away: team,
    rows: z.array(prediction),
    rosterChecks: z.record(stamp).optional(),
    void: z.boolean().optional(),
    final: z.object({ home: z.number().int(), away: z.number().int() }).optional(),
    settled: stamp.optional(),
    boxAt: stamp.optional(),
    box: z
      .custom<PostgameBox>((b) => {
        const x = b as PostgameBox;
        return (
          !!x?.home &&
          !!x.away &&
          Array.isArray(x.players) &&
          x.players.every((p) => p && typeof p.name === "string")
        );
      })
      .optional(),
    inputs: z.record(z.number()).optional(),
  })
  .refine(
    (g) =>
      g.home !== g.away &&
      g.rows.every(
        (r) =>
          Date.parse(r.captured) < Date.parse(g.tip) &&
          (!r.observed || Date.parse(r.observed) < Date.parse(g.tip)) &&
          (!r.odds || Date.parse(r.odds.observed) < Date.parse(g.tip)),
      ) &&
      (!g.final ||
        (g.settled && Date.parse(g.settled) > Date.parse(g.tip) && g.final.home !== g.final.away)) &&
      (!g.box ||
        (g.boxAt &&
          Date.parse(g.boxAt) > Date.parse(g.tip) &&
          g.box.id === g.id &&
          g.box.home.team === g.home &&
          g.box.away.team === g.away &&
          g.box.home.pts === g.final?.home &&
          g.box.away.pts === g.final.away)),
  );
type Game = z.infer<typeof saved>;
const same = (a: Fixture, b: Fixture) => a.tip === b.tip && a.home === b.home && a.away === b.away;
const role = (r: Forecast) =>
  r.rotation && r.min ? (r.predicted * r.rotation.minutes) / r.min : r.predicted;
type Options = {
  folder?: string;
  now?: () => number;
  warn?: (s: string) => void;
  box?: typeof fetchPostgameBox;
  prices?: typeof publicPrices;
};

// Single worker, atomic per-event files. No model fitting, database reads or
// upstream calls on the HTTP read path. Wall clock controls every write.
export class ModelReview {
  private games = new Map<string, Game>();
  private dirty = new Set<string>();
  private blocked = new Set<string>();
  private retry = new Map<string, number>();
  private checks: CalibrationResult[] = [];
  private patterns: {
    label: string;
    market: string;
    model: string;
    games: number;
    bias: number;
    error: number;
  }[] = [];
  private history: Decision[] = [];
  private running = false;
  private writing = Promise.resolve();
  private pending: { home: string; away: string; tip: string; rows: Forecast[] }[] = [];
  private queued = false;
  private queueSave() {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      void this.flush();
    });
  }
  async close() {
    await this.flush();
  }

  private volatile = false;
  private checked?: string;
  private stale = true;
  private analysisDirty = true;
  private decisionsDirty = false;
  private season = "";
  constructor(private opts: Options = {}) {}
  private now() {
    return (this.opts.now ?? Date.now)();
  }
  private warn() {
    this.volatile = true;
    this.opts.warn?.("Review storage unavailable or incomplete");
  }
  async restore() {
    const dir = this.opts.folder;
    if (!dir) return;
    try {
      await mkdir(dir, { recursive: true });
      for (const file of await readdir(dir)) {
        if (!/^(?:[1-9]\d{0,11}|history)\.json$/.test(file)) continue;
        try {
          const raw = JSON.parse(await readFile(join(dir, file), "utf8"));
          if (file === "history.json") {
            this.history = z
              .array(
                z.object({
                  at: stamp,
                  market: z.string(),
                  model: z.string(),
                  status: z.enum(["collecting", "testing", "validated", "rejected"]),
                  adjustment: z.number(),
                  candidate: z.number().finite().optional(),
                }),
              )
              .parse(raw);
            continue;
          }
          const g = saved.parse(raw);
          if (
            g.id + ".json" !== file ||
            [g.settled, g.boxAt, ...g.rows.map((r) => r.captured)].some(
              (t) => t && Date.parse(t) > this.now(),
            )
          )
            throw Error("Invalid clock");
          if (seasonAt(Date.parse(g.tip)) === seasonAt(this.now())) this.games.set(g.id, g);
        } catch {
          this.blocked.add(file);
          this.warn();
        }
      }
    } catch {
      this.warn();
    }
  }
  private flush() {
    this.writing = this.writing.then(() => this.store()).catch(() => this.warn());
    return this.writing;
  }
  private async store() {
    const dir = this.opts.folder;
    if (!dir) return;
    const write = async (file: string, data: unknown) => {
      if (this.blocked.has(file)) return;
      const path = join(dir, file),
        tmp = path + "." + process.pid + ".tmp";
      await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
      await rename(tmp, path);
    };
    for (const key of [...this.dirty]) {
      this.dirty.delete(key);
      try {
        await write(key + ".json", this.games.get(key));
      } catch {
        this.dirty.add(key);
        this.warn();
      }
    }
    if (this.decisionsDirty) {
      this.decisionsDirty = false;
      try {
        await write("history.json", this.history);
      } catch {
        this.decisionsDirty = true;
        this.warn();
      }
    }
  }
  private ensure(f: Fixture) {
    if (!id.test(f.id) || !Number.isFinite(Date.parse(f.tip)) || f.home === f.away) return;
    let g = this.games.get(f.id);
    if (!g) {
      g = { id: f.id, home: f.home, away: f.away, tip: f.tip, rows: [] };
      this.games.set(g.id, g);
      this.dirty.add(g.id);
    }
    if (!same(g, f)) {
      g.void = true;
      this.dirty.add(g.id);
      this.analysisDirty = true;
    }
    if (!g.void) return g;
  }
  private put(g: Game, raw: Forecast, imported = false) {
    if (g.void || (!imported && (g.final || Date.parse(g.tip) <= this.now()))) return;
    const parsed = prediction.safeParse(raw);
    if (!parsed.success) return;
    const r = parsed.data;
    if (
      Date.parse(r.captured) >= Date.parse(g.tip) ||
      Date.parse(r.captured) > this.now() ||
      (r.team && r.team !== g.home && r.team !== g.away)
    )
      return;
    const old = g.rows.find(
      (p) => !p.previous && p.market === r.market && p.model === r.model && target(p) === target(r),
    );
    if (old) {
      if (imported || r.model.startsWith("Best Bets") || !r.generated) return;
      const priorIssue = Date.parse(old.generated ?? old.captured);
      const issue = Date.parse(r.generated);
      if (issue < priorIssue) return;
      if (issue === priorIssue) {
        // A new price updates the comparison, not the original forecast
        // or the calibration decision that was available when issued.
        if (
          !old.generated || !r.model.startsWith("Matchup ") || !r.name ||
          r.predicted !== old.predicted || !r.book || r.line == null || r.line <= 0 ||
          !r.observed || Date.parse(r.observed) <= Date.parse(old.observed ?? old.captured)
        )
          return;
        if (r.book === old.book && r.line === old.line) {
          // Keep the latest verified quote clock without creating another
          // pick. Otherwise a delayed intermediate price could replace it.
          old.observed = r.observed;
          old.captured = r.captured;
          this.dirty.add(g.id);
          return;
        }
        g.rows.push({
          ...old, captured: r.captured, observed: r.observed, book: r.book, line: r.line, side: r.side,
        });
        old.previous = true;
        this.dirty.add(g.id);
        return;
      }
      old.previous = true;
    }
    // Never retroactively adjust imported records or choose a winner after tip.
    if (
      !imported &&
      eligibleForecast(r) &&
      !this.stale &&
      !this.volatile &&
      this.checked &&
      this.now() - Date.parse(this.checked) < hour
    ) {
      // A pending forecast may have waited for a matching fixture. Use the
      // original issue time, not when we retrieved it from a cache.
      const tests = this.checks.filter((t) => {
        if (t.market !== r.market || t.status !== "validated") return false;
        const decision = this.history.find((h) => h.market === t.market && h.model === t.model);
        return decision?.status === "validated" &&
          Date.parse(decision.at) < Date.parse(r.generated ?? r.captured);
      });
      const paired = tests.find((t) => t.model === r.model + " rotation");
      const global = tests.find((t) => t.model === r.model);
      if (paired) {
        r.rule = "Rotation";
        r.adjusted = role(r);
      } else if (global?.adjustment) {
        r.rule = "Bias";
        r.adjusted = correctedForecast(r.market, r.predicted, global.adjustment);
      }
    }
    g.rows.push(r);
    this.dirty.add(g.id);
  }
  private match(home: string, away: string, tip: string) {
    const matches = [...this.games.values()].filter(
      (g) => g.home === alias(home) && g.away === alias(away) && g.tip === tip && !g.void && !g.final,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  matchup(home: string, away: string, tip: string, m: unknown, players: unknown, generated: string) {
    if (!(Date.parse(tip) > this.now())) return;
    this.capture(
      home,
      away,
      tip,
      matchupRows(alias(home), alias(away), m, players, generated, iso(this.now()), tip),
    );
  }
  private capture(home: string, away: string, tip: string, rows: Forecast[]) {
    if (!(Date.parse(tip) > this.now()) || !rows.length) return;
    const g = this.match(home, away, tip);
    if (!g) {
      if (this.pending.length < 1024) this.pending.push({ home, away, tip, rows });
      return;
    }
    const head = rows.find(r => r.market === "winner" && r.model.startsWith("Matchup "));
    if (head?.generated && !head.model.endsWith(" legacy") &&
        rows.every(r => r.model === head.model && r.generated === head.generated &&
          prediction.safeParse(r).success && Date.parse(r.captured) <= this.now() && Date.parse(r.captured) < Date.parse(tip))) {
      const issue = Date.parse(head.generated);
      const prior = g.rows.filter(r => r.model === head.model && r.generated);
      if (prior.some(r => Date.parse(r.generated!) > issue)) return;
      // Both teams and a game forecast identify a full generation. Never
      // retire another player on a quote-only or one-team update.
      const players = rows.filter(r => r.name && r.market === "points");
      if ([g.home, g.away].every(team => players.some(r => r.team === team))) {
        const current = new Set(players.map(target));
        for (const old of prior) {
          if (!old.previous && old.name && Date.parse(old.generated!) < issue && !current.has(target(old))) {
            old.previous = true;
            this.dirty.add(g.id);
          }
        }
      }
    }
    for (const row of rows) {
      // A delayed quote from a retired player must not revive the row.
      if (row.name && row.model.startsWith("Matchup ") && row.generated &&
          g.rows.some(r => r.model === row.model && r.market === "winner" && r.generated &&
            Date.parse(r.generated) > Date.parse(row.generated!))) continue;
      this.put(g, row);
    }
    this.queueSave();
  }
  best(bets: BestBetsResult) {
    bestRows(bets, iso(this.now()), (label, tip, r) => {
      const [away, home] = label.split(" @ ");
      this.capture(home, away, tip, [r]);
    });
  }
  private observe(history: History | undefined, slate: Snapshot[]) {
    this.stale = !history || history.stale || history.volatile;
    for (const f of history?.games ?? []) {
      if (seasonAt(Date.parse(f.tip)) !== this.season) continue;
      const g = this.ensure(f);
      if (!g) continue;
      if (f.void) {
        g.void = true;
        this.dirty.add(g.id);
        this.analysisDirty = true;
        continue;
      }
      if (!g.inputs && f.inputs) {
        g.inputs = f.inputs;
        this.dirty.add(g.id);
      }
      if (!g.final) {
        const add = (r: Forecast) =>
          this.put(
            g,
            r,
            !this.checked ||
              Date.parse(r.captured) < Date.parse(this.checked) ||
              Date.parse(g.tip) <= this.now() ||
              !!f.final,
          );
        add({ market: "winner", model: "Season Elo v1", predicted: f.homeWin, captured: f.captured });
        const q = f.experimental;
        if (q)
          add({
            market: "margin",
            model: "Season Elo v1",
            predicted: q.margin,
            line: q.homeLine,
            book: q.book,
            observed: q.observed,
            captured: q.captured,
          });
      }
      if (
        f.final &&
        Date.parse(g.tip) < this.now() &&
        (f.final.home !== g.final?.home || f.final.away !== g.final?.away)
      ) {
        g.final = { ...f.final };
        g.settled = iso(this.now());
        delete g.box;
        delete g.boxAt;
        this.retry.delete(g.id);
        this.dirty.add(g.id);
        this.analysisDirty = true;
      }
    }
    for (const s of slate) {
      if (
        seasonAt(Date.parse(s.tip)) !== this.season ||
        s.phase === "locked" ||
        Date.parse(s.tip) <= this.now() ||
        Date.parse(s.generatedAt) > this.now()
      )
        continue;
      const g = this.ensure(s);
      if (!g || g.final) continue;
      const model = slateModel(s);
      const checked = s.checkedAt ?? s.generatedAt;
      const issue = Date.parse(s.generatedAt);
      const check = Date.parse(checked);
      // Only a complete two-team slate can retire omitted forecasts. This
      // never runs for partial matchup repricing or individual Best Bets.
      if (!Number.isFinite(check) || check < issue || check > this.now() ||
          check >= Date.parse(g.tip) || ![g.home, g.away].every(team => s.players.some(p => p.team === team)) ||
          s.players.some(p => p.team !== g.home && p.team !== g.away)) continue;
      const prior = g.rows.filter(r => r.model === model && r.name && r.generated);
      const latest = Math.max(0, ...prior.map(r => Date.parse(r.generated!)));
      const lastCheck = Date.parse(g.rosterChecks?.[model] ?? iso(latest));
      if (issue < latest || (issue === latest && check <= lastCheck)) continue;
      const rows = publicRows(s, iso(this.now()));
      if (!rows.length || rows.some(r => !prediction.safeParse(r).success)) continue;
      const key = (r: Forecast) => [r.model, r.market, target(r)].join(":");
      const next = new Map(rows.map(r => [key(r), r]));
      if (next.size !== rows.length) continue;
      for (const old of g.rows) {
        if (old.previous || !old.name || !old.generated || Date.parse(old.generated) > issue) continue;
        const derived = s.source === "public" && ["Combined v1", "Season rate v1"].includes(old.model);
        if (old.model !== model && !derived) continue;
        const replacement = next.get(key(old));
        if (!replacement || (old.generated === s.generatedAt && old.status !== replacement.status &&
            old.predicted === replacement.predicted)) old.previous = true;
      }
      for (const r of rows) this.put(g, r);
      (g.rosterChecks ??= {})[model] = checked;
      this.dirty.add(g.id);
    }
  }
  private evaluate() {
    if (!this.analysisDirty) return;
    const rows: CalibrationRow[] = [];
    // These fixed slices are descriptive only. A game has one vote per
    // slice regardless of the number of players, revisions or offers.
    const slices = new Map<string, Map<string, number[]>>();
    function observeSlice(r: Forecast, g: Game, label: string, value: number) {
      const key = JSON.stringify([r.model, r.market, label]);
      const games = slices.get(key) ?? new Map<string, number[]>();
      const values = games.get(g.id) ?? [];
      values.push(value);
      games.set(g.id, values);
      slices.set(key, games);
    }
    for (const g of this.games.values()) {
      if (!g.final || g.void || !g.settled) continue;
      for (const r of g.rows) {
        if (r.previous || !eligibleForecast(r)) continue;
        const { actual } = gradeForecast(r, g.final, g.box);
        if (actual == null) continue;
        const row = {
          gameId: g.id,
          targetId: target(r),
          model: r.model,
          market: r.market,
          tip: g.tip,
          captured: r.captured,
          generated: r.generated,
          settled: r.name ? g.boxAt! : g.settled,
          predicted: r.predicted,
          actual,
        };
        rows.push(row);
        if (r.market === "winner") {
          const confidence = Math.max(r.predicted, 1 - r.predicted);
          if (confidence > 0.5)
            observeSlice(
              r,
              g,
              confidence >= 0.7 ? "Favorite at 70% or above" : "Favorite below 70%",
              (r.predicted > 0.5 ? 1 : -1) * (actual - r.predicted),
            );
        } else {
          const error = actual - r.predicted;
          if (r.market === "margin")
            observeSlice(r, g, r.predicted >= 0 ? "Home favored" : "Away favored", error);
          if (r.market === "total" && r.line != null)
            observeSlice(r, g, r.predicted > r.line ? "Above total line" : "At or below total line", error);
          if (r.out) observeSlice(r, g, r.out.length ? "Teammate out" : "No teammate listed out", error);
          if (r.rest != null) observeSlice(r, g, r.rest > 0 ? "Back-to-back" : "No rest reduction", error);
        }
        if (r.min) rows.push({ ...row, model: r.model + " rotation", challenger: role(r) });
      }
    }
    const mean = (a: number[]) => a.reduce((sum, x) => sum + x, 0) / a.length;
    this.patterns = [];
    for (const [key, byGame] of slices) {
      const [model, market, label] = JSON.parse(key) as string[];
      const values = [...byGame.values()];
      if (values.length < 10) continue;
      this.patterns.push({
        model,
        market,
        label,
        games: values.length,
        bias: mean(values.map(mean)),
        error: mean(values.map((xs) => mean(xs.map(Math.abs)))),
      });
    }
    this.checks = assessCalibration(rows, this.now());
    for (const check of this.checks) {
      const { market, model } = check;
      const prior = this.history.filter((h) => h.market === market && h.model === model);
      const prev = prior[0];
      // A delayed box or corrected score can change the training cohort or
      // move games across test boundaries. Update the descriptive scores,
      // but don't retry a failed trial or substitute a newly fitted offset.
      // Only a new model version or season starts another experiment.
      const frozen = prior.find((h) => h.candidate != null)?.candidate;
      const changed = frozen != null && check.status !== "collecting" &&
        Math.abs(check.candidate - frozen) > 1e-10;
      if (changed || prior.some((h) => h.status === "rejected")) {
        check.status = "rejected";
        check.adjustment = 0;
      }
      const { status, adjustment } = check;
      if (prev?.status === status && prev.adjustment === adjustment) continue;
      const candidate = status === "testing" || status === "validated" ? check.candidate : undefined;
      this.history.unshift({ market, model, status, adjustment, candidate, at: iso(this.now()) });
      this.decisionsDirty = true;
    }
    this.analysisDirty = false;
  }
  async tick(history: History | undefined, slate: Snapshot[], ratings?: Pick<SeasonRatings, "read">) {
    if (this.running) return;
    this.running = true;
    try {
      const season = history?.season ?? seasonAt(this.now());
      if (season !== this.season) {
        await this.flush();
        this.season = season;
        this.analysisDirty = true;
        this.checked = undefined;
        for (const [key, g] of this.games) if (seasonAt(Date.parse(g.tip)) !== season) this.games.delete(key);
        this.history = this.history.filter((h) => seasonAt(Date.parse(h.at)) === season);
        this.evaluate();
      }
      this.observe(history, slate);
      const queued = this.pending.splice(0);
      for (const q of queued) this.capture(q.home, q.away, q.tip, q.rows);
      this.checked = iso(this.now());
      this.evaluate();
      await this.flush();
      const now = this.now();
      const due = [...this.games.values()]
        .filter((g) => {
          if (g.void || (this.retry.get(g.id) ?? 0) > now) return false;
          const age = now - Date.parse(g.tip);
          // A slate can exist without a season Elo forecast. For that case
          // a complete, time-matched ESPN final is independent evidence.
          if (
            !g.final &&
            age >= 3 * hour &&
            age < 7 * 24 * hour &&
            !g.rows.some((r) => r.model === "Season Elo v1")
          )
            return true;
          return g.final
            ? age < 7 * 24 * hour &&
                (!g.box || (age > 18 * hour && Date.parse(g.boxAt!) - Date.parse(g.tip) < 18 * hour))
            : ratings &&
                history &&
                !history.stale &&
                age < 0 &&
                age >= -24 * hour &&
                (!g.rows.some((r) => r.model === "Season total v1" && r.line != null) ||
                  !g.rows.some((r) => r.odds));
        })
        .sort((a, b) => Number(!!b.final) - Number(!!a.final))
        .slice(0, 12);
      const worker = async () => {
        for (let g = due.shift(); g; g = due.shift()) {
          this.retry.set(g.id, now + (g.final ? 15 : 20) * 60000);
          if (g.final || Date.parse(g.tip) <= now) {
            const box = await (this.opts.box ?? fetchPostgameBox)(g);
            if (!box) continue;
            if (!g.final) {
              g.final = { home: box.home.pts, away: box.away.pts };
              g.settled = iso(this.now());
            }
            if (JSON.stringify(g.box) !== JSON.stringify(box)) {
              g.box = box;
              g.boxAt = iso(this.now());
              this.dirty.add(g.id);
              this.analysisDirty = true;
            }
            if (now - Date.parse(g.tip) > 18 * hour) this.retry.set(g.id, Infinity);
          } else if (ratings) {
            const predicted = seasonTotal(ratings, g, this.now());

            const q = await (this.opts.prices ?? publicPrices)(g).catch(() => undefined);
            const captured = iso(this.now());
            if (predicted != null)
              this.put(g, { model: "Season total v1", market: "total", predicted, captured });
            if (
              !q ||
              Date.parse(q.observed) > Date.parse(captured) ||
              Date.parse(captured) >= Date.parse(g.tip)
            )
              continue;
            const t = g.rows.find((r) => r.model === "Season total v1");
            if (t && t.line == null && q.total) {
              t.line = q.total;
              t.book = q.book;
              t.observed = q.observed;
              this.dirty.add(g.id);
            }
            const w = g.rows.find((r) => r.model === "Season Elo v1" && r.market === "winner");
            if (w && q.odds && !w.odds) {
              w.odds = { ...q.odds, observed: q.observed };
              w.book = q.book;
              this.dirty.add(g.id);
            }
          }
        }
      };
      await Promise.all([worker(), worker()]);
      this.evaluate();
      await this.flush();
    } finally {
      this.running = false;
    }
  }
  read(key?: string) {
    if (key) {
      const g = this.games.get(key);
      if (!g || g.void) return;
      return { ...g, rows: g.rows.map((r) => gradeForecast(r, g.final, g.box)) };
    }
    return {
      season: this.season,
      checked: this.checked,
      stale: this.stale || !this.checked || this.now() - Date.parse(this.checked) > hour,
      volatile: this.volatile,
      patterns: this.patterns,
      checks: this.checks,
      history: this.history.slice(0, 100).map(({ candidate, ...entry }) => entry),
      games: [...this.games.values()]
        .filter((g) => !g.void && g.rows.length)
        .sort((a, b) => b.tip.localeCompare(a.tip))
        .map((g) => ({
          id: g.id,
          tip: g.tip,
          home: g.home,
          away: g.away,
          final: g.final,
          box: !!g.box,
          count: g.rows.filter((r) => !r.previous).length,
        })),
    };
  }
}
