import { useViewState } from "../components/NavigationHistory";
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
  const [query, setQuery] = useViewState("projectionSearch", "");
  const term = clean(query);
  const selected = games.find(g => g.id === params.get("game"));
  const visible = term ? games.map(game => ({
    ...game, players: game.players.filter(p => clean(p.name).includes(term) || clean(p.team) === term),
  })).filter(game => game.players.length) : selected ? [selected] : games;
  const playerCount = visible.reduce((sum, game) => sum + game.players.length, 0);
  return (
    <div className="forecast-board">
      <DocumentHead title="NBA player projections" canonical="/projections"
        description="Find a player and compare projected points, rebounds and assists by game." />
      <header className="dash-hero">
        <div className="dash-hero-content">
          <h1 className="dash-hero-title">Player projections</h1>
          <p className="dash-hero-sub">Projected points, rebounds and assists if a player takes the court. Select a player to see how the forecast was calculated.</p>
        </div>
      </header>
      {loading && <p role="status">Loading player projections…</p>}
      {!games.length && failed && <FeedFailure label="player projections" retry={retry} />}
      {!games.length && !failed && !loading && <p>There are no player projections on this slate yet. <Link to="/upcoming">View the schedule →</Link></p>}
      {!!games.length && (
        <>
          <div className="forecast-controls">
            <label>Game
              <select value={term ? "" : selected?.id ?? ""} onChange={event => {
                setQuery("");
                setParams(event.target.value ? { game: event.target.value } : {});
              }}>
                <option value="">All games ({games.length})</option>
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
          {!term && params.has("game") && !selected &&
            <p role="status">That game has left the board. Showing all available matchups.</p>}
          {!!visible.length && <div className="forecast-count" role="status">
            {playerCount} {playerCount === 1 ? "player" : "players"} · {visible.length} {visible.length === 1 ? "game" : "games"}
            {(term || selected) && <button type="button" onClick={() => { setQuery(""); setParams({}); }}>Show all games</button>}
          </div>}
          {!visible.length && <p role="status">No matches. Try another player or team code.</p>}
          {visible.map(game => <Projections key={game.id} game={game} failed={failed} />)}
          <details>
            <summary>How projections are updated</summary>
            <p>We aim to preview each game a day ahead, refresh about three hours before tipoff and check availability again in the last 30 minutes. Injury reports can still change. The board locks at tipoff.</p>
            <p>The Bayesian forecast uses ESPN data. We separate the last three team games from older results. Up to six older games inform minutes and up to twelve inform production. The rate prior carries 72 minutes of peer data, so it matters more for players with limited playing time.</p>
            <p>We limit a team to 240 regulation minutes and exclude unavailable or doubtful players. We adjust for pace, what the opponent allows per possession, court and playing on consecutive days when those inputs are available. The opponent adjustment covers a team’s defense as a whole. It cannot tell us who will guard a player.</p>
            <p>When available, the full matchup model takes priority. Its scoring factors and baseline appear under the player’s name. <Link to="/best-bets">Best Bets</Link> compares projections with posted lines.</p>
          </details>
        </>
      )}
    </div>
  );
}
