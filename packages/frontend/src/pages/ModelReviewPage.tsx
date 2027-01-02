import { useCallback } from "react";
import { BackLink, useViewState } from "../components/NavigationHistory";
import { Link, useSearchParams } from "react-router-dom";
import { DocumentHead } from "../components/DocumentHead";
import { ModelValidation, type CalibrationResult } from "../components/ModelValidation";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { useMinuteClock } from "../hooks/useMinuteClock";
import { isRow } from "../lib/boardPayload";
import { publicFeed } from "../lib/publicFeed";
import "./modelReview.css";

type Game = {
  id: string;
  tip: string;
  home: string;
  away: string;
  final?: { home: number; away: number };
  count: number;
};
type Pattern = { label: string; market: string; model: string; games: number; bias: number; error: number };
type Index = {
  patterns?: Pattern[];
  games: Game[];
  checks: CalibrationResult[];
  history: (Pick<CalibrationResult, "market" | "model" | "adjustment" | "status"> & { at: string })[];
  stale: boolean;
  volatile: boolean;
  checked?: string;
};
type Stats = {
  team: string;
  pts?: number;
  fgm?: number;
  fga?: number;
  tpm?: number;
  tpa?: number;
  ftm?: number;
  fta?: number;
  reb?: number;
  oreb?: number;
  ast?: number;
  turnovers?: number;
  fouls?: number;
  quarters?: number[];
};
type Player = Stats & {
  name: string;
  min?: number;
  starter?: boolean;
  threes?: number;
  dnp: boolean;
  reason?: string;
};
type Box = { home: Stats; away: Stats; players: Player[]; pace?: number; overtime?: number };
type Row = {
  market: string;
  model: string;
  captured: string;
  previous?: boolean;
  generated?: string;
  predicted: number;
  actual?: number;
  error?: number;
  adjusted?: number;
  rule?: string;
  result: string;
  name?: string;
  team?: string;
  baseline?: number;
  player?: Player;
  min?: number;
  seasonMin?: number;
  recentMin?: number;
  line?: number;
  book?: string;
  observed?: string;
  odds?: { home: number; away: number; observed: string };
  pick?: string;
  cover?: number;
  loss?: number;
  out?: string[];
  status?: string;
  rotation?: { minutes: number; games: number; absences: string[] };
  minutesDelta?: number;
  rateDelta?: number;
  shots?: Stats;
  pace?: number;
  rest?: number;
  defense?: number;
  factors?: { label: string; delta: number }[];
};
type Detail = Game & { rows: Row[]; box?: Box; inputs?: Record<string, number> };
const labels: Record<string, string> = {
  winner: "Moneyline",
  margin: "Spread",
  total: "Game total",
  points: "Points",
  rebounds: "Rebounds",
  assists: "Assists",
  pra: "PRA",
  threes: "Made threes",
};
const date = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
    timeZoneName: "short",
  });
const fmt = (x?: number, signed = false, n = 1) =>
  x == null || !Number.isFinite(x) ? "—" : (signed && x > 0 ? "+" : "") + Number(x.toFixed(n)).toString();
const pair = (a?: number, b?: number) => (a == null || b == null ? "—" : fmt(a) + "/" + fmt(b));
const winner = (g: Game) => (g.final ? (g.final.home > g.final.away ? g.home : g.away) : "—");
function forecast(r: Row, g: Game, value = r.predicted) {
  return r.market === "winner"
    ? g.home + " " + fmt(100 * value) + "%"
    : r.market === "margin"
      ? g.home + " " + fmt(value, true)
      : fmt(value);
}
function line(r: Row, g: Game) {
  if (r.market === "winner") return r.pick === "neutral" ? "Pass" : r.pick === "home" ? g.home : g.away;
  if (r.line == null) return "No line";
  if (r.pick === "neutral") return "Pass";
  if (r.market === "margin")
    return r.pick === "home" ? g.home + " " + fmt(r.line, true) : g.away + " " + fmt(-r.line, true);
  return (r.pick === "over" ? "Over " : "Under ") + fmt(r.line);
}
function boxRows(b: Box) {
  const count = (s: Stats) => [
    s.pts,
    pair(s.fgm, s.fga),
    pair(s.tpm, s.tpa),
    pair(s.ftm, s.fta),
    s.reb,
    s.oreb,
    s.ast,
    s.turnovers,
    s.fouls,
  ];
  const a = count(b.away),
    h = count(b.home);
  return ["Points", "FG", "3PT", "FT", "Rebounds", "Offensive rebounds", "Assists", "Turnovers", "Fouls"].map(
    (label, i) => [label, a[i], h[i]],
  );
}
function TeamReview({ box: b }: { box: Box }) {
  const a = b.away,
    h = b.home;
  const rows = boxRows(b);
  const qa = a.quarters,
    qh = h.quarters;
  const swings = qa && qh ? qa.map((x, i) => ({ diff: x - qh[i], label: i < 4 ? "Q" + (i + 1) : "OT" + (i - 3) })) : [];
  const swing = [...swings].sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff))[0];
  const delta = a.tpm != null && h.tpm != null ? (a.tpm - h.tpm) * 3 : 0;
  return (
    <section className="mr-team">
      <div>
        <h2>Where the score separated</h2>
        {swing?.diff !== 0 && swing && (
          <p>
            {swing.diff > 0 ? a.team : h.team} won {swing.label} by <b>{Math.abs(swing.diff)}</b>, the largest period
            gap.
          </p>
        )}
        {delta !== 0 && (
          <p>
            {delta > 0 ? a.team : h.team} scored <b>{Math.abs(delta)} more points</b> from threes.
          </p>
        )}
        {a.turnovers != null && h.turnovers != null && a.turnovers !== h.turnovers && (
          <p>
            {a.turnovers < h.turnovers ? a.team : h.team} committed{" "}
            <b>{Math.abs(a.turnovers - h.turnovers)} fewer turnovers</b>.
          </p>
        )}
        {b.pace != null && <p>Estimated pace was {fmt(b.pace)} possessions per team per 48 minutes.</p>}
        <small>These comparisons describe the game. They can’t establish what caused a miss.</small>
        {swings.length > 0 && (
          <div className="mr-period">
            {swings.map((s, i) => (
              <span key={i}>
                {s.label}
                <strong>
                  {qa![i]}–{qh![i]}
                </strong>
              </span>
            ))}
          </div>
        )}
      </div>
      <table>
        <thead>
          <tr>
            <th>Final box</th>
            <th>{a.team}</th>
            <th>{h.team}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, x, y]) => (
            <tr key={label}>
              <th>{label}</th>
              <td>{x ?? "—"}</td>
              <td>{y ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
function PlayerLine({ p }: { p: Player }) {
  return (
    <p>
      {p.name} ·{" "}
      {p.dnp
        ? "Did not play"
        : (p.starter ? "Starter · " : "") +
          fmt(p.min) +
          " min · " +
          fmt(p.pts) +
          " pts · " +
          fmt(p.reb) +
          " reb · " +
          fmt(p.ast) +
          " ast · " +
          pair(p.fgm, p.fga) +
          " FG · " +
          pair(p.threes, p.tpa) +
          " 3PT · " +
          pair(p.ftm, p.fta) +
          " FT · " +
          fmt(p.fouls) +
          " fouls · " +
          fmt(p.turnovers) +
          " turnovers"}
    </p>
  );
}
function Breakdown({ r, g }: { r: Row; g: Detail }) {
  const p = r.player,
    w = r.market === "winner",
    i = g.inputs;
  return (
    <div className="mr-note">
      <small>
        {r.model} · Saved {date(r.captured)}
        {r.previous
          ? " · Earlier forecast, excluded from calibration"
          : r.model.endsWith(" legacy") || (r.model.startsWith("Best Bets ") && (!r.generated || !r.observed))
            ? " · Missing original time or version, excluded from calibration"
            : ""}
      </small>
      {r.book && (
        <p>
          {r.book}{" "}
          {r.odds ? g.away + " " + fmt(r.odds.away, true) + " · " + g.home + " " + fmt(r.odds.home, true) : line(r, g)}{" "}
          · {r.odds?.observed || r.observed ? "Line saved " + date(r.odds?.observed ?? r.observed!) : "Quote time unavailable"}
        </p>
      )}
      {w && (
        <p>
          The model gave {g.away} {fmt((1 - r.predicted) * 100)}% and {g.home} {fmt(r.predicted * 100)}%.{" "}
          {r.loss != null
            ? "Brier score " +
              fmt(r.loss, false, 4) +
              " (lower is better). A single loss can happen even with a sound probability."
            : ""}
        </p>
      )}
      {w && r.model.startsWith("Season Elo") && (
        <p>
          {i && (
            <>
              Elo ratings were {fmt(i.awayRating)} for {g.away} and {fmt(i.homeRating)} for {g.home}. Home court
              contributed {fmt(i.homeCourt, true)} Elo points. Rest contributed {fmt(i.homeRest - i.awayRest, true)} to
              the home advantage.{" "}
            </>
          )}
          This model uses team results, venue and rest. It has no direct injury input.
        </p>
      )}
      {r.market === "margin" && (
        <p>
          Margins show {g.home} minus {g.away}. A positive value favors {g.home}.
        </p>
      )}
      {r.cover != null && (
        <p>
          {line(r, g)}{" "}
          {r.cover === 0
            ? "pushed"
            : r.cover > 0
              ? "cleared the line by " + fmt(r.cover)
              : "fell short by " + fmt(-r.cover)}
          .
        </p>
      )}
      {r.market === "total" && r.model.startsWith("Season") && (
        <p>This benchmark averages both teams’ past game totals, pulling small samples toward the league mean.</p>
      )}
      {r.baseline != null && (
        <p>
          Starting estimate {fmt(r.baseline)} · Final forecast {fmt(r.predicted)}.{" "}
          {r.factors?.map((f) => f.label + " " + fmt(f.delta, true)).join(" · ")}
        </p>
      )}
      {r.min != null && (
        <p>
          Minutes · Season {fmt(r.seasonMin)} · Recent {fmt(r.recentMin)} · Expected {fmt(r.min)} · Actual {fmt(p?.min)}
        </p>
      )}
      {r.minutesDelta != null && (
        <p>
          <strong>{fmt(r.error, true)} overall</strong> = {fmt(r.minutesDelta, true)} from playing time +{" "}
          {fmt(r.rateDelta, true)} from production per minute. This holds the projected rate fixed for the first step.
          Values are rounded.
        </p>
      )}
      {r.shots && (
        <p>
          At projected minutes, season shooting rates implied {pair(r.shots.fgm, r.shots.fga)} FG,{" "}
          {pair(r.shots.tpm, r.shots.tpa)} threes and {fmt(r.shots.fta)} free throw attempts.
        </p>
      )}
      {p && <PlayerLine p={p} />}
      {p?.threes != null &&
      p.tpa != null &&
      r.shots?.tpa &&
      r.shots.tpm != null &&
      (r.market === "threes" || r.market === "points") ? (
        <p>
          Compared with season rates at the expected minutes, the difference in made threes breaks down to{" "}
          {fmt(((p.tpa - r.shots.tpa) * r.shots.tpm) / r.shots.tpa, true)} from shot volume and{" "}
          {fmt(p.threes - (p.tpa * r.shots.tpm) / r.shots.tpa, true)} from shooting percentage. This is a separate
          comparison from the minutes breakdown.
        </p>
      ) : null}
      {r.name && !p && g.box && <p>No verified player match. This row is excluded from grading.</p>}
      {r.status && <p>Pregame status · {r.status}</p>}
      {r.out && (
        <p>
          Reported out for {r.team} · {r.out.join(", ") || "None listed"}
        </p>
      )}
      {r.rotation && (
        <p>
          Role test · {fmt(r.rotation.minutes)} minutes based on {r.rotation.games} recent games without{" "}
          {r.rotation.absences.join(", ")}. Only the difference from expected minutes is tested.
        </p>
      )}
      {r.min != null && (
        <p>
          Pregame factors · {r.pace != null && <>Tempo {fmt(r.pace, false, 3)}× · </>}
          {r.defense != null && <>Opponent {fmt(r.defense, false, 3)}× · </>}Back-to-back reduction {fmt(r.rest)}%
        </p>
      )}
      {r.adjusted != null && (
        <p>
          {r.rule} trial · Review only {forecast(r, g, r.adjusted)}
          {r.actual != null ? " · Adjusted error " + fmt(r.actual - r.adjusted, true, 3) : ""}
        </p>
      )}
    </div>
  );
}
function GamePanel({ g }: { g: Detail }) {
  const [market, setMarket] = useViewState("market:" + g.id, ""),
    [search, setSearch] = useViewState("search:" + g.id, ""),
    [earlier, setEarlier] = useViewState("earlier:" + g.id, false);
  const rows = g.rows
    .filter(
      (r) =>
        (earlier || !r.previous) &&
        (!market || r.market === market) &&
        (!search.trim() || (r.name ?? "").toLowerCase().includes(search.trim().toLowerCase())),
    )
    .sort(
      (a, b) =>
        Number(!!a.name) - Number(!!b.name) ||
        Number(!!a.previous) - Number(!!b.previous) ||
        (a.name ?? "").localeCompare(b.name ?? ""),
    );
  return (
    <>
      <div className="mr-score">
        <h2>
          {g.away} {g.final?.away} <span>at</span> {g.home} {g.final?.home}
        </h2>
        <Link to={"/nba/games/" + g.id}>Game details →</Link>
      </div>
      {g.box ? (
        <TeamReview box={g.box} />
      ) : (
        <p>
          {g.final
            ? "Final scores verified. Detailed stats are pending."
            : "Pregame forecasts are saved before tip. Results appear after the final."}
        </p>
      )}
      <div className="mr-filters">
        <h2>Forecasts</h2>
        <input
          placeholder="Find a player"
          aria-label="Find a player"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label="Forecast type" value={market} onChange={(e) => setMarket(e.target.value)}>
          <option value="">All types</option>
          {Object.entries(labels).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {g.rows.some((r) => r.previous) && (
        <label>
          <input type="checkbox" checked={earlier} onChange={(e) => setEarlier(e.target.checked)} /> Include earlier
          versions
        </label>
      )}
      <p>
        Open a row to see its inputs. Error is actual minus forecast. A projection without a saved line gets a numeric
        error only.
      </p>
      {!g.rows.some((r) => r.name) && <p>No pregame player forecasts were archived for this game.</p>}
      <div className="mr-grid mr-labels">
        <span>Forecast / pick</span>
        <span>Model</span>
        <span>Actual</span>
        <span>Error</span>
      </div>
      {!rows.length && <p>No matching forecasts for this game.</p>}
      {rows.map((r) => (
        <details key={[r.model, r.team, r.name, r.market, r.captured, r.generated].join("-")}>
          <summary className="mr-grid">
            <span>
              <b>
                {r.name ? r.name + " · " : ""}
                {labels[r.market]}
              </b>
              <small>
                {r.model} · {line(r, g)}
                {r.previous ? " · Earlier" : ""}
              </small>
            </span>
            <span>{forecast(r, g)}</span>
            <span>{r.market === "winner" ? winner(g) : fmt(r.actual, r.market === "margin")}</span>
            <span>
              {r.market === "winner" ? r.result : fmt(r.error, true)}
              {r.market !== "winner" && r.result !== "Projection" && <small>{r.result}</small>}
            </span>
          </summary>
          <Breakdown r={r} g={g} />
        </details>
      ))}
      {g.box && (
        <details className="mr-players">
          <summary>All player box scores</summary>
          {g.box.players.map((p) => (
            <PlayerLine key={p.team + p.name} p={p} />
          ))}
        </details>
      )}
    </>
  );
}
// A malformed response must leave the page navigable with a working retry.
const time = (x: unknown) => typeof x === "string" && Number.isFinite(Date.parse(x));
const count = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const text = (x: unknown) => typeof x === "string" && !!x.trim();
const list = (xs: unknown, valid: (item: Record<string, unknown>) => boolean) =>
  Array.isArray(xs) && xs.every((x) => isRow(x) && valid(x));
function validGame(g: Record<string, unknown>) {
  return (
    typeof g.id === "string" &&
    /^[1-9]\d{0,11}$/.test(g.id) &&
    time(g.tip) &&
    text(g.home) &&
    text(g.away) &&
    g.home !== g.away &&
    (g.final == null || (isRow(g.final) && count(g.final.home) && count(g.final.away) && g.final.home !== g.final.away))
  );
}
const experiment = (r: Record<string, unknown>) =>
  text(r.model) &&
  text(r.market) &&
  typeof r.status === "string" &&
  ["collecting", "testing", "validated", "rejected"].includes(r.status) &&
  Number.isFinite(r.adjustment);
function validIndex(data: Record<string, unknown>) {
  return (
    list(data.games, validGame) &&
    (data.checked == null || time(data.checked)) &&
    list(
      data.checks,
      (c) =>
        experiment(c) &&
        [c.games, c.trainingGames, c.testGames, c.windows].every(count) &&
        (c.trainingDays == null || count(c.trainingDays)) &&
        [c.bias, c.candidate].every(Number.isFinite) &&
        (c.metric === "Brier" || c.metric === "MAE") &&
        ((c.baseline === null && c.challenger === null) || [c.baseline, c.challenger].every(Number.isFinite)),
    ) &&
    (data.history == null || list(data.history, (d) => experiment(d) && time(d.at))) &&
    (data.patterns == null ||
      list(
        data.patterns,
        (p) =>
          text(p.model) &&
          text(p.market) &&
          text(p.label) &&
          count(p.games) &&
          [p.bias, p.error].every(Number.isFinite),
      ))
  );
}
function validDetail(g: Record<string, unknown>, id: string) {
  const box = g.box;
  return (
    validGame(g) &&
    g.id === id &&
    (box == null ||
      (isRow(box) &&
        isRow(box.home) &&
        isRow(box.away) &&
        box.home.team === g.home &&
        box.away.team === g.away &&
        isRow(g.final) &&
        box.home.pts === g.final.home &&
        box.away.pts === g.final.away &&
        [box.home, box.away].every(
          (t) => t.quarters == null || (Array.isArray(t.quarters) && t.quarters.every(count)),
        ) &&
        list(box.players, (p) => text(p.name) && text(p.team)))) &&
    list(
      g.rows,
      (r) =>
        text(r.model) &&
        text(r.market) &&
        text(r.result) &&
        time(r.captured) &&
        Number.isFinite(r.predicted) &&
        (r.name == null || text(r.name)) &&
        [r.error, r.actual, r.adjusted, r.line, r.loss].every((n) => n == null || Number.isFinite(n)) &&
        (r.out == null || Array.isArray(r.out)) &&
        (r.rotation == null || (isRow(r.rotation) && Array.isArray(r.rotation.absences))) &&
        (r.factors == null || list(r.factors, (f) => typeof f.label === "string" && Number.isFinite(f.delta))),
    )
  );
}
async function get<T>(key = "") {
  const res = await publicFeed("/api/reviews" + (key ? "?game=" + key : ""));
  if (!res.ok) throw Error("No review");
  const data: unknown = await res.json();
  if (!isRow(data) || !(key ? validDetail(data, key) : validIndex(data))) throw Error("Invalid review");
  return data as T;
}
export default function ModelReviewPage() {
  const [params, set] = useSearchParams();
  const refresh = Math.floor(+useMinuteClock() / 300000);
  const feed = useBoardFeed(useCallback(() => get<Index>(), [refresh]));
  const data = feed.value;
  const games = data?.games ?? [];
  const selected = params.get("game");
  const calibration = params.get("view") === "calibration";
  const chosen = selected
    ? games.find((g) => g.id === selected)
    : (games.find((g) => g.final) ?? games[games.length - 1]);
  const id = calibration ? undefined : chosen?.id;
  const gamePath = "/intelligence" + (selected ? "?game=" + encodeURIComponent(selected) : "");
  const game = useBoardFeed(useCallback(() => (id ? get<Detail>(id) : Promise.resolve(undefined)), [id, refresh]));
  return (
    <div className="mr">
      <DocumentHead title={calibration ? "Calibration" : "Game reviews"} canonical="/intelligence" />
      <BackLink to="/accuracy">← Forecast accuracy</BackLink>
      <h1>Forecast review</h1>
      <nav className="mr-tabs" aria-label="Review sections">
        <Link aria-current={!calibration ? "page" : undefined} to={gamePath}>
          Game review
        </Link>
        <Link
          aria-current={calibration ? "page" : undefined}
          to={gamePath + (selected ? "&" : "?") + "view=calibration"}
        >
          Calibration
        </Link>
      </nav>
      {feed.status === "loading" && <p role="status">Loading forecast history…</p>}
      {feed.status === "unavailable" && (
        <p role="alert">
          Forecast history is unavailable. <button onClick={feed.retry}>Retry</button>
        </p>
      )}
      {data && (
        <>
          {data.stale && <p role="alert">The score feed is delayed. Adjustments are paused.</p>}
          {data.volatile && <p role="alert">Storage is incomplete. Adjustments are paused.</p>}
          {calibration ? (
            <>
              <ModelValidation checks={data.checks} history={data.history ?? []} />
              {data.checked && <small>Checked {date(data.checked)}</small>}
              <Patterns patterns={data.patterns} />
            </>
          ) : !games.length ? (
            <p>Waiting for the first verified pregame records.</p>
          ) : (
            <>
              <div className="mr-pick">
                <select value={id ?? ""} aria-label="Choose game" onChange={(e) => set({ game: e.target.value })}>
                  {!id && (
                    <option disabled value="">
                      Choose a saved game
                    </option>
                  )}
                  {games.map((x) => (
                    <option value={x.id} key={x.id}>
                      {x.away} at {x.home} · {date(x.tip)} · {x.final ? "Final" : "Pending"}
                    </option>
                  ))}
                </select>
                <small>{data.checked ? "Checked " + date(data.checked) : "Waiting for refresh"}</small>
              </div>
              {selected && selected !== id && <p>This game has no saved review. Choose another game above.</p>}
              {game.status === "loading" && <p role="status">Loading game…</p>}
              {game.status === "unavailable" && (
                <p role="alert">
                  Game review unavailable. <button onClick={game.retry}>Retry</button>
                </p>
              )}
              {game.value && <GamePanel key={id} g={game.value} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

function Patterns({ patterns }: { patterns?: Pattern[] }) {
  return (
    <section className="mr-patterns">
      <h2>Recurring errors</h2>
      <p>
        These comparisons appear after 10 games in a group. They don’t change the model. Positive bias means the
        forecast ran low. Each game counts once per group.
      </p>
      {!patterns?.length ? (
        <small>Collecting game results.</small>
      ) : (
        <details>
          <summary>Compare {patterns.length} groups</summary>
          {patterns.map((x) => {
            const amount = (n: number, signed = false) =>
              x.market === "winner" ? fmt(n * 100, signed) + " pp" : fmt(n, signed, 2);
            return (
              <div className="mr-slice" key={x.model + x.market + x.label}>
                <span>
                  <b>{x.label}</b>
                  <small>
                    {labels[x.market]} · {x.model} · {x.games} games
                  </small>
                </span>
                <span>Bias {amount(x.bias, true)}</span>
                <span>Avg. miss {amount(x.error)}</span>
              </div>
            );
          })}
          <p>
            Win probabilities compare the predicted favorite’s win chance with results in percentage points (pp).
            Spreads use home margin. Average miss uses absolute differences.
          </p>
        </details>
      )}
    </section>
  );
}
