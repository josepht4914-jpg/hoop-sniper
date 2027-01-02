import { useViewState } from "./NavigationHistory";
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { type Forecast, type ForecastPlayer, useSlate } from "../hooks/useSlate";
import { ForecastPicker, GameOdds } from "./SeasonRatings";
import "./projections.css";

const phases = {
  preview: "Early preview",
  pregame: "Pregame update",
  lineup: "Late update",
  locked: "Locked at tip",
};
const stamp = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
// The scoreboard groups games by Eastern day. Keep its preview tip in
// that same zone, while "Updated" timestamps remain reader-local.
const scoreboardTip = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  timeZone: "America/New_York", timeZoneName: "short",
});
const stats = { pts: "Points", reb: "Rebounds", ast: "Assists" };
type Stat = keyof typeof stats;

const peerName = { G: "guards", F: "forwards", C: "centers", NBA: "NBA players" };
function signed(value: number, places = 1) {
  const magnitude = Math.abs(value).toFixed(places);
  return Number(magnitude) === 0 ? magnitude : (value < 0 ? "−" : "+") + magnitude;
}
const pct = (multiplier: number) => signed((multiplier - 1) * 100) + "%";
function LineRow({ label, line, pctMode }: {
  label: string; line: Pick<ForecastPlayer, Stat>; pctMode?: boolean;
}) {
  return <div className="forecast-metrics">
    <span>{label}</span>
    {(["pts", "reb", "ast"] as const).map(key =>
      <span key={key}>{pctMode ? pct(line[key]) : line[key].toFixed(1)}</span>)}
  </div>;
}

function Explanation({ player: p, opponent }: { player: ForecastPlayer; opponent: string }) {
  const b = p.basis;
  const model = p.model;
  const base = b?.base ?? model?.base;
  return (
    <div className="forecast-explanation">
      <div className="forecast-metrics">
        <strong>{p.name}</strong><span>PTS</span><span>REB</span><span>AST</span>
      </div>
      {b && <LineRow label={"Season · " + b.games + " GP"} line={b.season}/>}
      {b?.recent && <LineRow label={"Recent · " + b.recent.games + " GP"} line={b.recent}/>}
      {base && <LineRow label={b ? "Before matchup" : "Model baseline"} line={base}/>}
      {b?.matchup && <LineRow label={opponent + " defense"} line={b.matchup.defense} pctMode/>}
      <LineRow label="Projection" line={p}/>
      {b && <>
        <p><b>Playing time</b> · {b.min.toFixed(1)} projected minutes, compared with {b.season.min.toFixed(1)} this season{b.recent && " and " + b.recent.min.toFixed(1) + " in recent appearances"}.</p>
        <p><b>Bayesian shrinkage</b> · The per-minute rates give {b.priorPct.toFixed(1)}% weight to other {peerName[b.prior]} and {(100 - b.priorPct).toFixed(1)}% to this player’s results.</p>
        {b.matchup ? <p><b>Matchup</b> · Pace changes the estimate by {pct(b.matchup.pace)}. The defense row compares what {opponent} allowed per possession over {b.matchup.games} games with league rates, after shrinkage.</p> :
          <p>Pace and opponent adjustments are unavailable for this forecast.</p>}
        {b.venue && <p><b>{b.venue === "neutral" ? "Neutral court" : b.venue === "home" ? "Home court" : "Road game"}</b> · {b.venue === "neutral" ? "No venue adjustment." :
          signed(b.court * .25, 2) + " points and " + signed(b.court * .10, 2) + " each for rebounds and assists."}</p>}
        {b.backToBackPct > 0 && <p><b>Back-to-back</b> · Lowered by {b.backToBackPct}% after playing yesterday.</p>}
        {!b.recent && <p>Recent games could not be separated from the season totals. The forecast uses season rates and peer data.</p>}
        {p.id && <Link to={"/nba/players/" + p.id}>Player stats →</Link>}
      </>}
      {model && <>
        {model.seasonPts !== undefined && <p>Season scoring average · {model.seasonPts.toFixed(1)} PPG</p>}
        {model.factors.length > 0 && <p><b>Largest scoring adjustments</b> · {model.factors.map(f => f.label + " " + signed(f.delta)).join(" · ")}</p>}
      </>}
    </div>
  );
}

function StatTable({ game, limit }: { game: Forecast; limit?: number }) {
  const [expanded, setExpanded] = useViewState("expanded:" + game.id, "");
  const [sort, setSort] = useViewState<{ key: Stat; desc: boolean }>("sort:" + game.id, { key: "pts", desc: true });
  // The bars compare only the displayed players within this game's active sort.
  const rows = [...game.players].sort((a, b) => (b[sort.key] - a[sort.key]) * (sort.desc ? 1 : -1));
  const visible = rows.slice(0, limit);
  const max = visible.reduce((value, player) => Math.max(value, player[sort.key]), 0);
  return (
    <table aria-label={game.away + " at " + game.home + " player projections"}>
      <thead><tr>
        <th scope="col">Player</th>
        {(Object.keys(stats) as Stat[]).map(key => (
          <th scope="col" key={key} aria-sort={sort.key !== key ? undefined : sort.desc ? "descending" : "ascending"}>
            <button type="button" aria-label={"Sort by " + stats[key].toLowerCase()}
              onClick={() => setSort({ key, desc: sort.key !== key || !sort.desc })}>
              {key.toUpperCase()}<span aria-hidden>{sort.key === key && (sort.desc ? "↓" : "↑")}</span>
            </button>
          </th>
        ))}
      </tr></thead>
      <tbody>
        {visible.map(player => {
          const key = player.team + "/" + (player.id ?? player.name);
          const open = expanded === key;
          return (
            <Fragment key={key}>
              <tr>
                <th scope="row">
                  {player.basis || player.model ? (
                    <button type="button" className="forecast-name" aria-expanded={open}
                      aria-label={"Explain projection for " + player.name}
                      onClick={() => setExpanded(open ? "" : key)}>
                      {player.name} <span aria-hidden>{open ? "−" : "+"}</span>
                      <small>{player.team}{player.status && <strong> · {player.status}</strong>}</small>
                    </button>
                  ) : <>{player.name}<small>{player.team}{player.status && <strong> · {player.status}</strong>}</small></>}
                </th>
                {(Object.keys(stats) as Stat[]).map(stat => (
                  <td key={stat} className={stat === sort.key ? "forecast-selected" : undefined}>
                    {player[stat].toFixed(1)}
                    {stat === sort.key && max > 0 && (
                      <span className="forecast-meter" aria-hidden="true">
                        <span style={{ width: (100 * Math.max(0, player[stat]) / max) + "%" }} />
                      </span>
                    )}
                  </td>
                ))}
              </tr>
              {open && <tr><td colSpan={4}>
                <Explanation player={player} opponent={player.team === game.home ? game.away : game.home}/>
              </td></tr>}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

type Props = {
  game: Forecast;
  failed: boolean;
  view?: "preview" | "game" | "full";
};

export function Projections({ game, failed, view = "full" }: Props) {
  const preview = view === "preview";
  const matchup = game.away + " at " + game.home;
  const tip = (preview ? scoreboardTip : stamp).format(new Date(game.tip));
  const checked = game.checkedAt && Date.parse(game.checkedAt) - Date.parse(game.generatedAt) >= 60_000
    ? game.checkedAt : undefined;
  return (
    <section className="forecast">
      <div className="forecast-head">
        <span className="forecast-phase">{phases[game.phase]}</span>
        {view === "full" && <Link to={"/nba/games/" + game.id}>Game details →</Link>}
      </div>
      <h2>{view === "full" ? matchup : "Player projections"}</h2>
      <div className="forecast-match">
        {view !== "full" && matchup + " · "}<time dateTime={game.tip}>{tip}</time>
      </div>
      {failed && <p role="status">Refresh failed. Showing the last saved estimates.</p>}
      <p className="forecast-source">
        {game.source === "model" ? "Hoop Sniper model" : game.players.some(p => p.basis)
          ? "Bayesian projections · ESPN data" : "Hoop Sniper estimates from ESPN data"}
        <br />Updated <time dateTime={game.generatedAt}>{stamp.format(new Date(game.generatedAt))}</time>
        {checked && <><br />Availability checked <time dateTime={checked}>{stamp.format(new Date(checked))}</time></>}
      </p>
      {view === "full" && <GameOdds game={game}/> }
      <StatTable key={game.id} game={game} limit={preview ? 5 : undefined} />
      {view !== "full" && <div className="forecast-links">
        {preview && <Link className="forecast-link" to={"/projections?game=" + game.id}>
          Full matchup
        </Link>}
        <Link className="forecast-link" to="/projections">
          All player projections
        </Link>
      </div>}
    </section>
  );
}

export function ProjectionPreview({ fallback }: { fallback: ReactNode }) {
  const { games, failed, loading } = useSlate();
  const [gameId, setGameId] = useViewState("previewGame", "");
  if (loading) return <div className="forecast-pending" role="status">Loading player projections…</div>;
  if (!games.length) return <>{fallback}</>;
  const game = games.find(g => g.id === gameId) ?? games[0];
  return <>
    <ForecastPicker games={games} value={game.id} onChange={setGameId} />
    <Projections game={game} failed={failed} view="preview" />
  </>;
}

export function GameProjections({ id, fixture }: {
  id: string;
  fixture?: { date: string; home: { code: string }; away: { code: string } };
}) {
  const { games, failed } = useSlate();
  const game = games.find(g => g.id === id && (!fixture || (
    g.home === fixture.home.code && g.away === fixture.away.code && Date.parse(g.tip) === Date.parse(fixture.date)
  )));
  return game ? <Projections game={game} failed={failed} view="game" /> : null;
}
