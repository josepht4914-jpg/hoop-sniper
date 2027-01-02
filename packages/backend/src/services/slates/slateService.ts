import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { getGameAvailability, projectPublicGame } from "./publicModel";
import { PLAYER_PROJECTION_VERSION } from "../analytics/projectionVersion";
import { checkpoint, dayKey, DaySchedule, Fixture, ModelGame, modelKey, Player, schedule, Snapshot, snapshot } from "./slateInputs";

const minute = 60_000, hour = 60 * minute;
const persisted = z.object({
  updatedAt: z.string().datetime(),
  entries: z.array(z.object({
    lastModelAt: z.string().datetime().optional(),
    forecast: snapshot, checkedAt: z.string().datetime(), flags: z.string().optional(),
  })).max(60),
});
type Entry = z.infer<typeof persisted>["entries"][number];
type Dependencies = {
  now?: () => number;
  schedule?: (key: string) => Promise<DaySchedule>;
  availability?: (game: Fixture) => Promise<{ name: string; team: string; status: string }[]>;
  project?: (game: Fixture) => Promise<Player[]>;
  warn?: (issue: string) => void;
  file?: string;
};
export { checkpoint } from "./slateInputs";

// A public fallback may temporarily displace a model after a lineup change.
// Keep the accepted model timestamp across that transition and restarts.
// Entries are discarded when the tip, teams or fixture identity changes.
function lastModelTime(entry?: Entry) {
  return entry?.forecast.source === "model" ? entry.forecast.generatedAt : entry?.lastModelAt;
}

function identity(p: { name: string; team: string }) {
  return p.team + "/" + p.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]/g, "").replace(/(jr|sr|iii|ii|iv)$/, "");
}
function applyFlags(players: Player[], flags: Map<string, string>): Player[] {
  return players.flatMap(p => {
    const status = flags.get(identity(p));
    if (status && /^(out|doubtful|suspended|inactive|ofs|ir|out for season)$/i.test(status)) return [];
    return [{ ...p, status }];
  });
}

// The clock owns all refreshes. HTTP reads only access a compact last-good
// snapshot; neither page visits nor a failing provider can fan out SQL.
export class SlateService {
  private entries = new Map<string, Entry>();
  private models = new Map<string, ModelGame>();
  private updatedAt?: string;
  private stale = false;
  private nextScan = 0;
  private flight?: Promise<void>;
  private readonly now: () => number;
  constructor(private readonly deps: Dependencies = {}) {
    this.now = deps.now ?? Date.now;
  }

  async restore(): Promise<void> {
    if (!this.deps.file) return;
    try {
      const saved = persisted.parse(JSON.parse(await readFile(this.deps.file, "utf8")));
      const now = this.now();
      if (Date.parse(saved.updatedAt) > now || now - Date.parse(saved.updatedAt) > 48 * hour) return;
      for (const entry of saved.entries) {
        if (Date.parse(entry.checkedAt) <= now && Date.parse(entry.forecast.generatedAt) <= now &&
            dayKey(Date.parse(entry.forecast.tip)) >= dayKey(now)) {
          // A prior release saved public numbers without the inputs needed
          // to explain them. Keep them available until the first successful
          // refresh, even if the new feed is slow. Never rewrite a final.
          const legacy = entry.forecast.source === "public" && entry.forecast.players.some(p => !p.basis?.out);
          if (legacy) entry.flags = undefined;
          this.entries.set(entry.forecast.id, entry);
        }
      }
      if (this.entries.size) {
        this.updatedAt = saved.updatedAt;
        this.stale = [...this.entries.values()].some(({ forecast, checkedAt }) =>
          Date.parse(forecast.tip) > now && checkpoint(Date.parse(forecast.tip) - now) !==
          checkpoint(Date.parse(forecast.tip) - Date.parse(checkedAt)));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.deps.warn?.("Cannot read saved slate");
    }
  }

  private async persist() {
    const file = this.deps.file;
    if (!file || !this.updatedAt) return;
    const tmp = file + "." + process.pid + ".tmp";
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(tmp, JSON.stringify({ updatedAt: this.updatedAt, entries: [...this.entries.values()] }), { mode: 0o600 });
      await rename(tmp, file);
    } catch { this.deps.warn?.("Cannot persist slate, keeping in-memory copy"); }
  }

  read() {
    if (!this.updatedAt) return;
    const now = this.now(), today = dayKey(now);
    const games = [...this.entries.values()].map(e => ({ ...e.forecast, checkedAt: e.checkedAt }))
      .filter(g => dayKey(Date.parse(g.tip)) >= today && Date.parse(g.generatedAt) <= now)
      .map(g => Date.parse(g.tip) <= now ? { ...g, phase: "locked" as const } : g)
      .sort((a, b) => Date.parse(a.tip) - Date.parse(b.tip));
    return { updatedAt: this.updatedAt, games, stale: this.stale };
  }

  async acceptModels(models: ModelGame[]) {
    if (this.flight) await this.flight;
    this.models = new Map(models.map(m => [modelKey(m), m]));
    this.nextScan = 0;
    await this.tick();
  }

  tick(): Promise<void> {
    if (this.flight) return this.flight;
    if (this.now() < this.nextScan) return Promise.resolve();
    this.flight = this.refresh().catch(() => {
      this.stale = true;
      this.deps.warn?.("Slate update failed, retaining previous projections");
      this.nextScan = this.now() + 5 * minute;
    }).finally(() => { this.flight = undefined; });
    return this.flight;
  }

  private async refresh() {
    const now = this.now(), today = dayKey(now);
    const requests = [today, dayKey(now, 1)].map(async day => {
      const games = await (this.deps.schedule ?? schedule)(day);
      return { day, games };
    });
    const days = await Promise.allSettled(requests);
    const fixtures = new Map<string, Fixture>();
    const completeDays = new Set<string>();
    let failed = false;
    for (const result of days) {
      if (result.status === "rejected") { failed = true; continue; }
      if (result.value.games.partial) failed = true;
      else completeDays.add(result.value.day);
      for (const game of result.value.games) fixtures.set(game.id, game);
    }
    if (!completeDays.size && !fixtures.size) throw new Error("Schedule unavailable");
    let changed = false;
    for (const [id, previous] of this.entries) {
      const g = previous.forecast, day = dayKey(Date.parse(g.tip));
      const current = fixtures.get(id);
      if (day < today || current?.state === "removed" ||
          (current && (current.tip !== g.tip || current.home !== g.home || current.away !== g.away)) ||
          (!current && completeDays.has(day) && Date.parse(g.tip) > now)) {
        this.entries.delete(id);
        changed = true;
      } else if ((current?.state === "started" || Date.parse(g.tip) <= now) && g.phase !== "locked") {
        previous.forecast = { ...g, phase: "locked" };
        changed = true;
      }
    }
    const nextDayPreview = completeDays.has(today) && ![...fixtures.values()].some(g =>
      dayKey(Date.parse(g.tip)) === today && g.state === "scheduled" && Date.parse(g.tip) > now);
    let next = now + hour;
    const jobs: Fixture[] = [];
    for (const game of fixtures.values()) {
      const tip = Date.parse(game.tip), stage = checkpoint(tip - now);
      const previous = this.entries.get(game.id);
      if (game.state !== "scheduled" || stage === "locked" || previous?.forecast.phase === "locked") continue;
      for (const lead of [24 * hour, 3 * hour, 30 * minute, 0]) {
        if (tip - lead > now) next = Math.min(next, tip - lead);
      }
      // On off days show the next slate early, then refresh it again at 24h.
      if (stage === "early" && (!nextDayPreview || tip - now > 48 * hour)) continue;
      const candidate = this.modelFor(game);
      const upgraded = candidate && (!previous || previous.forecast.source !== "model" ||
        Date.parse(candidate.generatedAt) > Date.parse(previous.forecast.generatedAt));
      if (!previous || previous.flags === undefined || checkpoint(tip - Date.parse(previous.checkedAt)) !== stage ||
          upgraded) jobs.push(game);
    }

    const worker = async () => {
      for (let game = jobs.shift(); game; game = jobs.shift()) {
        try {
          const entry = await this.update(game);
          if (entry) {
            this.entries.set(game.id, entry);
            this.updatedAt = entry.checkedAt;
            changed = true;
          }
        } catch {
          failed = true;
          this.deps.warn?.("Could not refresh pregame estimates for ESPN game " + game.id);
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (!this.updatedAt && !failed) this.updatedAt = new Date(this.now()).toISOString();
    if (changed) {
      this.updatedAt = new Date(this.now()).toISOString();
      await this.persist();
    }
    this.stale = failed;
    this.nextScan = failed ? Math.min(next, this.now() + 5 * minute) : next;
  }

  private modelFor(game: Fixture) {
    const m = this.models.get(modelKey(game));
    if (!m) return;
    const now = this.now(), timestamp = Date.parse(m.generatedAt);
    const ageLimit = Date.parse(game.tip) - now <= 3 * hour ? 8 * hour : 24 * hour;
    // Team and day are just the lookup key. A shifted start must not
    // re-label the old pregame model with a new tip or extend its lock.
    if (Date.parse(m.tip) !== Date.parse(game.tip) ||
        timestamp > now || timestamp >= Date.parse(game.tip) || now - timestamp > ageLimit) return;
    const prior = lastModelTime(this.entries.get(game.id));
    if (prior && timestamp < Date.parse(prior)) return;
    return m;
  }

  private async update(game: Fixture): Promise<Entry | undefined> {
    const previous = this.entries.get(game.id);
    const tip = Date.parse(game.tip);
    const stage = checkpoint(tip - this.now());
    if (stage === "locked") return;
    const availability = await (this.deps.availability ?? getGameAvailability)(game);
    const flags = new Map(availability.map(p => [identity(p), p.status]));
    const key = JSON.stringify([...flags.entries()].sort());
    const model = this.modelFor(game);
    let source: Snapshot["source"] = "public";
    let generatedAt: string | undefined;
    let projectionVersion: string | undefined;
    let players: Player[] | undefined;
    if (model) {
      const candidates = applyFlags(model.players, flags);
      if ([game.home, game.away].every(team => candidates.some(p => p.team === team))) {
        players = candidates;
        generatedAt = model.generatedAt;
        source = "model";
        projectionVersion = PLAYER_PROJECTION_VERSION;
      }
    }
    if (!players && previous && key === previous.flags) {
      // After a restart, keep a recent full forecast until the next model
      // batch. Never treat an old preview as a fresh game-day projection.
      const age = this.now() - Date.parse(previous.forecast.generatedAt);
      const recentModel = previous.forecast.source === "model" &&
        age < (tip - this.now() <= 3 * hour ? 8 * hour : 24 * hour);
      const unchanged = previous.forecast.source === "public" && stage === "lineup" &&
        previous.forecast.phase === "pregame" && age <= 3 * hour;
      if (recentModel || unchanged) ({ players, generatedAt, source, projectionVersion } = previous.forecast);
    }
    if (!players) players = await (this.deps.project ?? projectPublicGame)(game);
    const ended = this.now();
    if (ended >= tip) return;
    if (checkpoint(tip - ended) !== stage) throw new Error("Next check already due");
    const checkedAt = new Date(ended).toISOString();
    const forecast = snapshot.parse({
      id: game.id, tip: game.tip, home: game.home, away: game.away, players,
      phase: stage === "early" ? "preview" : stage, generatedAt: generatedAt ?? checkedAt, source, projectionVersion,
    });
    const lastModelAt = source === "model" ? forecast.generatedAt : lastModelTime(previous);
    return { forecast, checkedAt, flags: key, lastModelAt };
  }
}
