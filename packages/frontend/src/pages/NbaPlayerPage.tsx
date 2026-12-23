import { Link, useParams } from "react-router-dom";
import { DocumentHead } from "../components/DocumentHead";
import { FeedFailure } from "../components/FeedFailure";
import { Headshot, SourceLine } from "../components/NbaShared";
import { StatLine } from "../components/NbaStats";
import { useNbaFeed, validNbaId } from "../hooks/useNbaFeed";

export function NbaPlayerPage() {
  const { id = "" } = useParams();
  const directory = useNbaFeed("directory");
  const feed = useNbaFeed("overview", id);
  const player = directory.value?.data.players.find(p => p.id === id);
  const stats = feed.value?.data;
  return (
    <section className="nba">
      <DocumentHead title={player ? player.name + " | NBA stats" : "NBA player stats"} />
      <div className="nba-bar">
        <Link to="/players">← Players</Link>
        {validNbaId(id) && (
          <a href={"https://www.espn.com/nba/player/_/id/" + id} target="_blank" rel="noopener noreferrer">Open on ESPN ↗</a>
        )}
      </div>
      {directory.status === "unavailable" && <FeedFailure label="player details" retry={directory.retry} />}
      <div className="nba-profile">
        {player && <Headshot key={id} large player={player} />}
        <div>
          <h1>{player?.name || (directory.value ? "Player outside active directory" : "NBA player stats")}</h1>
          {feed.value && <SourceLine checked={feed.value.checked}>Per-game averages</SourceLine>}
        </div>
      </div>
      {feed.status === "unavailable" && <FeedFailure label="ESPN player statistics" retry={feed.retry} />}
      {!stats && feed.status === "loading" && <p role="status">Loading stats…</p>}
      {stats && (
        <>
          <div className="nba-columns">
            {stats.splits.map(split => <StatLine key={split.label} stats={split} />)}
          </div>
          <section>
            <h2>Recent games</h2>
            {stats.recent.length === 0 ? <p>No recent game logs listed.</p> : (
              <div className="lfg-table-wrap">
                <div className="lfg-table-scroll">
                  <table className="lfg-table" aria-label="Recent game stats">
                    <thead><tr>
                      <th>Date (ET)</th><th>Opponent</th><th>Result</th><th>PTS</th><th>REB</th>
                      <th>AST</th><th>MIN</th><th>FG%</th><th>3P%</th><th>STL</th><th>BLK</th>
                    </tr></thead>
                    <tbody>
                      {stats.recent.map(game => (
                        <tr key={game.id}>
                          <td><time dateTime={game.date}>{new Date(game.date).toLocaleDateString("en-US", {
                            timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
                          })}</time></td>
                          <td><Link to={"/nba/games/" + game.id}>{game.at} {game.opponent}</Link></td>
                          <td>{game.result || "—"}</td><td><strong>{game.pts || "—"}</strong></td>
                          <td>{game.reb || "—"}</td><td>{game.ast || "—"}</td><td>{game.min || "—"}</td>
                          <td>{game.fg || "—"}</td><td>{game.three || "—"}</td><td>{game.stl || "—"}</td><td>{game.blk || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </section>
  );
}
