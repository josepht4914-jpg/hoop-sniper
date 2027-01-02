import { BackLink } from "../components/NavigationHistory";
import { GameOdds } from "../components/SeasonRatings";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { DocumentHead } from "../components/DocumentHead";
import { FeedFailure } from "../components/FeedFailure";
import { GameProjections } from "../components/Projections";
import { RosterLink, SourceLine } from "../components/NbaShared";
import { NbaGame, useNbaFeed, validNbaId } from "../hooks/useNbaFeed";

function PlayerBox({ team }: { team: NbaGame["away"] }) {
  if (!team.players.length) return null;
  return (
    <section>
      <h3>{team.name}</h3>
      <div className="lfg-table-wrap">
        <div className="lfg-table-scroll">
          <table className="lfg-table" aria-label={team.name + " box score"}>
            <thead><tr><th>Player</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>STL</th><th>BLK</th></tr></thead>
            <tbody>
              {team.players.map(player => (
                <tr key={player.id}>
                  <td><Link to={"/nba/players/" + player.id}>{player.name}</Link></td>
                  <td>{player.min || "—"}</td><td><strong>{player.pts || "—"}</strong></td>
                  <td>{player.reb || "—"}</td><td>{player.ast || "—"}</td>
                  <td>{player.stl || "—"}</td><td>{player.blk || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function GameCard({ game, checked }: { game: NbaGame; checked: string }) {
  const teams = [game.away, game.home];
  const periods = Array.from({ length: Math.max(...teams.map(t => t.periods.length)) }, (_, i) => i);
  const tip = new Date(game.date).toLocaleString("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", year: "numeric",
    ...(game.scheduled ? { hour: "numeric", minute: "2-digit" } : {}),
  });
  return (
    <>
      <div>
        <p className="lfg-eyebrow">{tip} ET{!game.scheduled && " · " + game.status}</p>
        <h1>{game.away.code} at {game.home.code}</h1>
        <SourceLine checked={checked}>{game.venue}</SourceLine>
      </div>
      {game.scheduled && <GameOdds game={{id: game.id, tip:game.date, home:game.home.code, away:game.away.code}}/>}
      <div className="lfg-table-wrap">
        <div className="lfg-table-scroll">
          <table className="lfg-table nba-score" aria-label="Teams and scoring">
            <thead><tr>
              <th>Team</th>{!game.started && <th>Record</th>}
              {periods.map(i => <th key={i}>{i < 4 ? "Q" + (i + 1) : "OT" + (i - 3)}</th>)}
              {game.started && <th>Score</th>}
            </tr></thead>
            <tbody>
              {teams.map(team => (
                <tr key={team.id}>
                  <td><RosterLink team={team} /></td>
                  {!game.started && <td>{team.record || "—"}</td>}
                  {periods.map(i => <td key={i}>{team.periods[i] ?? "—"}</td>)}
                  {game.started && <td><strong>{team.score}</strong></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {teams.some(t => t.players.length) ? (
        <div className="nba-columns">{teams.map(team => <PlayerBox key={team.id} team={team} />)}</div>
      ) : (
        <p className="nba-source">
          {game.scheduled ? "Player stats appear after tipoff." : "Player stats unavailable."} Select a team for its roster.
        </p>
      )}
    </>
  );
}

export function NbaGamePage() {
  const { id = "" } = useParams();
  const feed = useNbaFeed("game", id);
  const [last, setLast] = useState<typeof feed.value>();
  const snapshot = feed.value ?? (last?.data.id === id ? last : undefined);
  const game = snapshot?.data;
  const retry = feed.retry;
  useEffect(() => {
    if (feed.value) setLast(feed.value);
  }, [feed.value]);
  useEffect(() => {
    if (!game || feed.status === "loading" || !(game.live || game.scheduled)) return;
    // Pregame starts checking shortly before tip. A live game uses a
    // minute cadence. The current box score remains visible on refresh.
    const delay = game.live ? 60_000 : Math.max(60_000, Math.min(Date.parse(game.date) - Date.now(), 900_000));
    const timer = window.setTimeout(retry, delay);
    return () => window.clearTimeout(timer);
  }, [game, feed.status, retry]);
  return (
    <section className="nba">
      <DocumentHead title={game ? game.away.code + " at " + game.home.code + " | NBA game" : "NBA game"} />
      <div className="nba-bar">
        <BackLink to="/upcoming">← NBA schedule</BackLink>
        {validNbaId(id) && (
          <a href={"https://www.espn.com/nba/game/_/gameId/" + id} target="_blank" rel="noopener noreferrer">Open on ESPN ↗</a>
        )}
      </div>
      {feed.status === "unavailable" && <FeedFailure label="the latest ESPN game update" retry={retry} />}
      {feed.status === "loading" && !snapshot && <p role="status">Loading game details…</p>}
      {snapshot && <GameCard game={snapshot.data} checked={snapshot.checked} />}
      {validNbaId(id) && <GameProjections id={id} fixture={game} />}
    </section>
  );
}
