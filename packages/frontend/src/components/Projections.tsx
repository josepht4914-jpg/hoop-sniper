import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { type Forecast, useSlate } from "../hooks/useSlate";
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
const stats = { pts: "Points", reb: "Rebounds", ast: "Assists" };
type Stat = keyof typeof stats;

function StatTable({ game, limit }: { game: Forecast; limit?: number }) {
  const [sort, setSort] = useState<{ key: Stat; desc: boolean }>({ key: "pts", desc: true });
  const rows = [...game.players].sort((a, b) => (b[sort.key] - a[sort.key]) * (sort.desc ? 1 : -1));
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
        {rows.slice(0, limit).map((player, i) => (
          <tr key={player.team + player.name + i}>
            <th scope="row">
              {player.name}
              <small>{player.team}{player.status && <strong> · {player.status}</strong>}</small>
            </th>
            <td>{player.pts.toFixed(1)}</td>
            <td>{player.reb.toFixed(1)}</td>
            <td>{player.ast.toFixed(1)}</td>
          </tr>
        ))}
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
  const tip = stamp.format(new Date(game.tip));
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
        {game.source === "model" ? "Hoop Sniper model" : "Hoop Sniper estimates from ESPN data"}
        <br />Updated <time dateTime={game.generatedAt}>{stamp.format(new Date(game.generatedAt))}</time>
        {checked && <><br />Availability checked <time dateTime={checked}>{stamp.format(new Date(checked))}</time></>}
      </p>
      <StatTable game={game} limit={preview ? 5 : undefined} />
      {view !== "full" && <Link className="forecast-link" to={"/projections?game=" + game.id}>All player projections →</Link>}
    </section>
  );
}

export function ProjectionPreview({ fallback }: { fallback: ReactNode }) {
  const { games, failed, loading } = useSlate();
  if (loading) return <div className="forecast-pending" role="status">Loading player projections…</div>;
  if (!games.length) return <>{fallback}</>;
  return <Projections game={games[0]} failed={failed} view="preview" />;
}

export function GameProjections({ id }: { id: string }) {
  const { games, failed } = useSlate();
  const game = games.find(g => g.id === id);
  return game ? <Projections game={game} failed={failed} view="game" /> : null;
}
