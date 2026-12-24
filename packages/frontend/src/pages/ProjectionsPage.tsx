import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DocumentHead } from "../components/DocumentHead";
import { FeedFailure } from "../components/FeedFailure";
import { Projections } from "../components/Projections";
import { useSlate } from "../hooks/useSlate";

const clean = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]/g, "");

export function ProjectionsPage() {
  const { games, failed, loading, retry } = useSlate();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const term = clean(query);
  const selected = games.find(g => g.id === params.get("game")) ?? games[0];
  const visible = term ? games.map(game => ({
    ...game, players: game.players.filter(p => clean(p.name).includes(term) || clean(p.team) === term),
  })).filter(game => game.players.length) : selected ? [selected] : [];
  return (
    <div className="forecast-board">
      <DocumentHead title="NBA player projections" canonical="/projections"
        description="Find a player and compare projected points, rebounds and assists by game." />
      <header className="dash-hero">
        <div className="dash-hero-content">
          <h1 className="dash-hero-title">Player projections</h1>
          <p className="dash-hero-sub">Estimated totals if a player takes the court. For comparisons with posted lines, see <Link to="/best-bets">Best Bets</Link>.</p>
        </div>
      </header>
      {loading && <p role="status">Loading player projections…</p>}
      {!games.length && failed && <FeedFailure label="player projections" retry={retry} />}
      {!games.length && !failed && !loading && <p>There are no player projections on this slate yet. <Link to="/upcoming">View the schedule →</Link></p>}
      {!!games.length && (
        <>
          <div className="forecast-controls">
            <label>Game
              <select value={term ? "" : selected.id} onChange={event => {
                setQuery("");
                setParams({ game: event.target.value }, { replace: true });
              }}>
                {term && <option value="" disabled>All games</option>}
                {games.map(game => <option key={game.id} value={game.id}>
                  {game.away} at {game.home} · {new Date(game.tip).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                  {game.phase === "locked" ? " · Locked" : ""}
                </option>)}
              </select>
            </label>
            <label>Search all games
              <input type="search" value={query} placeholder="Player or team code" onChange={e => setQuery(e.target.value)} />
            </label>
          </div>
          {!term && params.has("game") && selected.id !== params.get("game") &&
            <p role="status">That game has left the board. Showing the next available matchup.</p>}
          {!visible.length && <p role="status">No matches. Try another player or team code.</p>}
          {visible.map(game => <Projections key={game.id} game={game} failed={failed} />)}
          <details>
            <summary>How projections are updated</summary>
            <p>We aim to preview each game a day ahead, refresh about three hours before tipoff and check availability again in the last 30 minutes. Injury reports can still change. The board locks at tipoff.</p>
            <p>When our full matchup model is unavailable, we use ESPN data to estimate playing time and production per minute. We combine season totals with up to three recent games, giving league averages more weight when a player has logged few minutes. We cap each team’s projected minutes at 240 for regulation.</p>
          </details>
        </>
      )}
    </div>
  );
}
