import { useCallback, useRef } from "react";
import { useViewState } from "./NavigationHistory";
import type { FieldGoal, ShotFeed, ShotLog } from "../../api/shots";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { validNbaId } from "../hooks/useNbaFeed";
import { publicFeed } from "../lib/publicFeed";
import { FeedFailure } from "./FeedFailure";
import "./game-shots.css";

type RecentGames = { id: string; date: string; at: string; opponent: string }[];
const pending = new Map<string, Promise<ShotFeed>>();
const cached = new Map<string, { expires: number; data: ShotFeed }>();

async function getShots(game: string): Promise<ShotFeed> {
  if (!validNbaId(game)) throw new Error("Invalid game");
  const hit = cached.get(game);
  if (hit && hit.expires > Date.now()) return hit.data;
  const prior = pending.get(game);
  if (prior) return prior;
  const load = publicFeed("/api/shots?game=" + game).then(async response => {
    if (!response.ok) throw new Error("Shots unavailable");
    const data: ShotFeed = await response.json();
    if (data?.game !== game || !data.players || !Object.keys(data.players).length ||
        !Object.values(data.players).every(validLog)) throw new Error("Invalid shot feed");
    if (cached.size >= 20) cached.delete(cached.keys().next().value!);
    cached.set(game, { data, expires: Date.now() + 300_000 });
    return data;
  }).finally(() => pending.delete(game));
  pending.set(game, load);
  return load;
}

function validLog(log: ShotLog) {
  return [log?.fg, log?.three].every(f => f === null || (typeof f === "string" && /^\d{1,2}-\d{1,2}$/.test(f))) &&
    Array.isArray(log.attempts) && log.attempts.every(s => s && typeof s.id === "string" &&
      typeof s.made === "boolean" && typeof s.type === "string" && typeof s.clock === "string" &&
      Number.isInteger(s.period) && (s.points === 2 || s.points === 3) &&
      (s.feet === null || Number.isFinite(s.feet)) && (s.location === null ||
        (Number.isFinite(s.location?.x) && Number.isFinite(s.location?.y) &&
          s.location.x >= 0 && s.location.x <= 50 && s.location.y >= -5.25 && s.location.y <= 88.75)));
}

const period = (s: FieldGoal) => (s.period > 4 ? "OT" + (s.period - 4) : "Q" + s.period) + " " + s.clock;
const detail = (s: FieldGoal) => s.points + "PT · " + s.type + (s.feet == null ? "" : " · " + s.feet + " ft");
const outcome = (s: FieldGoal) => s.made ? "Made" : "Missed";
const where = (s: FieldGoal) => !s.location ? "Location missing" : s.location.y > 41.75 ? "Beyond half court" : "";
const split = (shots: FieldGoal[]) => shots.filter(s => s.made).length + "-" + shots.length;

function Court({ shots, active, select }: {
  shots: FieldGoal[]; active?: FieldGoal; select: (s: FieldGoal) => void;
}) {
  // One drawing unit per foot. The hoop is 5.25 ft from the baseline.
  const arcY = 41.75 - Math.sqrt(23.75 ** 2 - 22 ** 2);
  return (
    <svg className="game-shots-court" viewBox="-1.5 -1.5 53 50" role="img"
      aria-label="Shot locations on the offensive half court. Makes are circles and misses are crosses. Each attempt is listed below.">
      <g stroke="currentColor" strokeWidth=".16" fill="none">
        <path d="M0 0H50V47H0Z M19 0a6 6 0 0 0 12 0" />
        <path d="M17 47V28H33V47" fill="var(--app-surface-2)" />
        <path d="M19 47V28a6 6 0 0 1 12 0V47 M21 41.75a4 4 0 0 1 8 0" />
        <path d="M19 28a6 6 0 0 0 12 0" strokeDasharray=".6 .5" />
        <path d={`M3 47V${arcY}A23.75 23.75 0 0 1 47 ${arcY}V47`} />
        <path d="M22 43H28" strokeWidth=".38" />
        <circle cx="25" cy="41.75" r=".75" stroke="var(--app-accent)" strokeWidth=".3" />
      </g>
      {shots.map(s => !s.location || where(s) ? null : (
        <g key={s.id} transform={`translate(${s.location.x} ${41.75 - s.location.y})`}
          className="game-shots-point" onClick={() => select(s)} onMouseEnter={() => select(s)}>
          <title>{period(s)} · {detail(s)} · {outcome(s)}</title>
          <circle r="1.55" fill="transparent" />
          {s.made ? <circle r=".8" fill="var(--app-pos)" stroke="var(--app-bg)" strokeWidth=".16" /> :
            <path d="M-.62 -.62L.62 .62M-.62 .62L.62 -.62" stroke="var(--app-neg)" strokeWidth=".46" strokeLinecap="round" />}
        </g>
      ))}
      {active?.location && !where(active) && (
        <circle cx={active.location.x} cy={41.75 - active.location.y} r="1.35" stroke="var(--app-text)"
          strokeWidth=".2" fill="none" pointerEvents="none" />
      )}
    </svg>
  );
}

const filters: Record<string, (s: FieldGoal) => boolean> = {
  All: () => true, "2PT": s => s.points === 2, "3PT": s => s.points === 3,
  Made: s => s.made, Missed: s => !s.made,
};

function AttemptList({ log, scope }: { log: ShotLog; scope: string }) {
  const [filter, setFilter] = useViewState("filter:" + scope, "All");
  const [selected, setSelected] = useViewState("attempt:" + scope, "");
  const list = useRef<HTMLDivElement>(null);
  const shots = log.attempts.filter(filters[filter]);
  const active = shots.find(s => s.id === selected) ?? shots[0];
  const made = shots.filter(s => s.made).length;
  const missing = shots.filter(where).length;
  const threes = split(log.attempts.filter(s => s.points === 3));
  const mismatch = (log.fg && log.fg !== split(log.attempts)) || (log.three && log.three !== threes);
  const select = (s: FieldGoal) => {
    setSelected(s.id);
    const container = list.current;
    const button = container?.children.item(shots.indexOf(s)) as HTMLButtonElement | null;
    if (container && button) container.scrollTop = button.offsetTop - (container.clientHeight - button.offsetHeight) / 2;
  };
  return (
    <>
      <div className="game-shots-toolbar">
        <div className="nba-days" role="group" aria-label="Filter shots">
          {Object.keys(filters).map(name => (
            <button type="button" key={name} aria-label={name === "All" ? "All shots" : undefined} aria-pressed={name === filter} onClick={() => {
              setFilter(name); setSelected(""); if (list.current) list.current.scrollTop = 0;
            }}>{name}</button>
          ))}
        </div>
        <div className="game-shots-summary" role="status">
          <span><b className="shot-made">●</b> {made} made</span>
          <span><b className="shot-missed">×</b> {shots.length - made} missed</span>
        </div>
      </div>
      {mismatch && (
        <p className="nba-note">The play log differs from the box score ({log.fg ? log.fg + " FG" : ""}
          {log.three ? " · " + log.three + " 3PT" : ""}). Markers follow the play log.</p>
      )}
      {missing > 0 && <p className="nba-source">{missing} {missing === 1 ? "attempt is" : "attempts are"} listed without a marker.</p>}
      {active ? (
        <div className="game-shots-body">
          <div>
            <Court shots={shots} active={active} select={select} />
            <p className="game-shots-caption" aria-live="polite">
              <strong className={active.made ? "shot-made" : "shot-missed"}>{outcome(active)}</strong>
              {" · " + period(active) + " · " + detail(active)}{where(active) && " · " + where(active)}
            </p>
          </div>
          <div className="game-shots-list" ref={list} role="group" aria-label="Shot attempts">
            {shots.map(s => (
              <button type="button" key={s.id} aria-pressed={s.id === active.id}
                onClick={() => setSelected(s.id)} onFocus={() => setSelected(s.id)}>
                <span>{period(s)}</span><span>{detail(s)}{where(s) && <small>{where(s)}</small>}</span>
                <strong className={s.made ? "shot-made" : "shot-missed"}>{outcome(s)}</strong>
              </button>
            ))}
          </div>
        </div>
      ) : <p role="status">No attempts match this filter.</p>}
    </>
  );
}

export function GameShotChart({ player, games, selected, onSelect }: {
  player: string; games: RecentGames; selected?: string; onSelect?: (id: string) => void;
}) {
  const [choice, setChoice] = useViewState("chart:" + player, "");
  const game = games.find(g => g.id === (selected ?? choice)) ?? games[0];
  const feed = useBoardFeed(useCallback(() => getShots(game.id), [game.id]));
  const log = feed.value?.players[player];
  return (
    <section className="game-shots" aria-label="Shot chart">
      <div className="game-shots-toolbar">
        <div><h2>Shot chart</h2><p className="nba-source">ESPN play-by-play · Field goals only</p></div>
        <label className="nba-picker">Recent game
          <select value={game.id} onChange={e => (onSelect ?? setChoice)(e.target.value)}>
            {games.map(g => <option key={g.id} value={g.id}>
              {new Date(g.date).toLocaleDateString("en-US", {
                timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
              })} · {g.at} {g.opponent}
            </option>)}
          </select>
        </label>
      </div>
      {feed.status === "loading" && <p role="status">Loading shot locations…</p>}
      {feed.status === "unavailable" && <FeedFailure label="this game’s shot log" retry={feed.retry} />}
      {feed.status === "ready" && (log?.attempts.length ? <AttemptList key={game.id} log={log} scope={player + ":" + game.id} /> :
        <p>{log?.fg === "0-0" ? "No field goals attempted in this game." :
          "No shot log is available for this player in this game."}</p>)}
    </section>
  );
}
