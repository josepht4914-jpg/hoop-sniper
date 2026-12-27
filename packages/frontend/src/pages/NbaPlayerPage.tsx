import { BackLink } from "../components/NavigationHistory";
import { useCallback, useState } from "react";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { fetchLog } from "../lib/playerWindows";
import { PlayerHistory } from "../components/PlayerHistory";
import { Link, useParams } from "react-router-dom";
import { DocumentHead } from "../components/DocumentHead";
import { GameShotChart } from "../components/GameShotChart";
import { FeedFailure } from "../components/FeedFailure";
import { Headshot, SourceLine } from "../components/NbaShared";
import { StatLine } from "../components/NbaStats";
import { useNbaFeed, validNbaId } from "../hooks/useNbaFeed";

export function NbaPlayerPage() {
  const { id = "" } = useParams();
  const log = useBoardFeed(useCallback(() => fetchLog(id), [id]));
  const directory = useNbaFeed("directory");
  const player = directory.value?.data.players.find(p => p.id === id);
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="nba">
      <DocumentHead title={player ? player.name + " | NBA stats" : "NBA player stats"} />
      <div className="nba-bar">
        <BackLink to="/players">← Players</BackLink>
        {validNbaId(id) && (
          <a href={"https://www.espn.com/nba/player/_/id/" + id} target="_blank" rel="noopener noreferrer">Open on ESPN ↗</a>
        )}
      </div>
      {directory.status === "unavailable" && <FeedFailure label="player details" retry={directory.retry} />}
      {log.value ? (
        <>
          <PlayerHistory key={id} log={log.value} player={player} />
          <details className="history-stats" onToggle={e => setExpanded(e.currentTarget.open)}>
            <summary>ESPN season and career averages</summary>
            {expanded && <Overview id={id} />}
          </details>
        </>
      ) : (
        <>
          <div className="nba-profile">
            {player && <Headshot key={id} large player={player} />}
            <h1>{player?.name || (directory.value ? "Player outside active directory" : "NBA player stats")}</h1>
          </div>
          {log.status === "unavailable" && <FeedFailure label="the full game log" retry={log.retry} />}
          {log.status === "unavailable" || log.delayed
            ? <Overview key={id} id={id} fallback />
            : <p role="status">Loading game log…</p>}
        </>
      )}
    </section>
  );
}

// Fetch the secondary overview only on demand or when the primary game
// history is slow or unavailable. The chart works with either set of IDs.
function Overview({ id, fallback = false }: { id: string; fallback?: boolean }) {
  const feed = useNbaFeed("overview", id);
  const stats = feed.value?.data;
  return (
    <>
      {feed.value && <SourceLine checked={feed.value.checked}>
        {fallback ? "Per-game averages" : "Summary totals can lag the latest box score."}
      </SourceLine>}
      {feed.status === "unavailable" && <FeedFailure label="ESPN player statistics" retry={feed.retry} />}
      {!stats && feed.status === "loading" && <p role="status">Loading stats…</p>}
      {stats && (
        <>
          <div className="nba-columns">
            {stats.splits.map(split => <StatLine key={split.label} stats={split} />)}
          </div>
          {fallback && stats.recent.length > 0 && <GameShotChart key={id} player={id} games={stats.recent} />}
          {fallback && <section>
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
          </section>}
        </>
      )}
    </>
  );
}
