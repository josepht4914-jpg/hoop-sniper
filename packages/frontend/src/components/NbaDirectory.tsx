import { BackLink, useViewState } from "./NavigationHistory";
import { Link, useNavigate, useParams } from "react-router-dom";
import { filterNbaPlayers, NbaPlayer, useNbaFeed } from "../hooks/useNbaFeed";
import { DocumentHead } from "./DocumentHead";
import { FeedFailure } from "./FeedFailure";
import { Headshot, SourceLine } from "./NbaShared";

function TeamPicker({ current = "" }: { current?: string }) {
  const teams = useNbaFeed("teams");
  const navigate = useNavigate();
  if (teams.status === "unavailable") return <FeedFailure label="team names" retry={teams.retry} />;
  return (
    <label className="nba-picker">
      <span>Browse by team</span>
      <select className="lfg-select" value={current} disabled={!teams.value}
        onChange={event => navigate(event.target.value ? "/nba/rosters/" + event.target.value : "/players")}>
        <option value="">{teams.value ? "All players" : "Loading teams…"}</option>
        {teams.value?.data.teams.map(team => <option key={team.id} value={team.id}>{team.name}</option>)}
      </select>
    </label>
  );
}

function PlayerList({ players, query = "" }: { players: NbaPlayer[]; query?: string }) {
  const [limit, setLimit] = useViewState("playerLimit", 48);
  const matches = filterNbaPlayers(players, query);
  return (
    <>
      <p role="status" className="nba-source">{matches.length === 0
        ? "No matching players. Try a last name or clear the search."
        : matches.length + (matches.length === 1 ? " player" : " players")}</p>
      <div className="nba-list">
        {matches.slice(0, limit).map(player => (
          <Link key={player.id} to={"/nba/players/" + player.id} className="nba-player">
            <Headshot player={player} />
            <strong>{player.name}</strong>
            <span className="nba-meta">{[player.position, player.jersey && "#" + player.jersey].filter(Boolean).join(" · ")}</span>
          </Link>
        ))}
      </div>
      {limit < matches.length && (
        <button type="button" className="lfg-btn nba-more" onClick={() => setLimit(n => n + 48)}>Show more players</button>
      )}
    </>
  );
}

export function NbaDirectory({ query }: { query: string }) {
  const feed = useNbaFeed("directory");
  return (
    <section className="nba" aria-label="ESPN player directory">
      <div className="nba-bar">
        <div>
          <h2>NBA player directory</h2>
          {feed.value && <SourceLine checked={feed.value.checked}>Active players</SourceLine>}
        </div>
        <TeamPicker />
      </div>
      {feed.status === "unavailable" ? <FeedFailure label="the ESPN player directory" retry={feed.retry} />
        : !feed.value ? <p role="status">Loading the ESPN directory…</p>
          : <PlayerList players={feed.value.data.players} query={query} />}
    </section>
  );
}

export function NbaRosterPage() {
  const { id = "" } = useParams();
  const feed = useNbaFeed("roster", id);
  const roster = feed.value?.data;
  return (
    <section className="nba">
      <DocumentHead title={roster ? roster.team.name + " roster" : "NBA roster"} />
      <BackLink to="/players">← Players</BackLink>
      <div className="nba-bar">
        <div>
          <h1>{roster?.team.name || "NBA roster"}</h1>
          {feed.value && <SourceLine checked={feed.value.checked}>{roster?.season} roster</SourceLine>}
        </div>
        <TeamPicker current={id} />
      </div>
      {feed.status === "unavailable" ? <FeedFailure label="the ESPN roster" retry={feed.retry} />
        : !roster ? <p role="status">Loading roster…</p> : <PlayerList players={roster.players} />}
    </section>
  );
}
