import { useNbaFeed } from "../hooks/useNbaFeed";
import { FeedFailure } from "./FeedFailure";
import { RosterLink, SourceLine } from "./NbaShared";

export function NbaStandings() {
  const feed = useNbaFeed("standings");
  if (feed.status === "unavailable") return <FeedFailure label="ESPN standings" retry={feed.retry} />;
  if (!feed.value) return <p role="status">Loading conference standings…</p>;
  const { season, conferences } = feed.value.data;
  return (
    <section className="nba">
      <h2>{season} NBA standings</h2>
      <SourceLine checked={feed.value.checked}>Ordered by win percentage. Select a team for its roster.</SourceLine>
      <div className="nba-columns">
        {conferences.map(group => (
          <section key={group.name}>
            <h3>{group.name}</h3>
            <div className="lfg-table-wrap">
              <div className="lfg-table-scroll">
                <table className="lfg-table" aria-label={group.name + " standings"}>
                  <thead><tr><th>Team</th><th>W</th><th>L</th><th>PCT</th><th>GB</th><th>L10</th><th>STRK</th></tr></thead>
                  <tbody>
                    {group.teams.map(team => (
                      <tr key={team.id}>
                        <td><RosterLink team={team} /></td><td>{team.wins}</td><td>{team.losses}</td>
                        <td>{team.pct || "—"}</td><td>{team.gb || "—"}</td><td>{team.lastTen || "—"}</td><td>{team.streak || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        ))}
      </div>
    </section>
  );
}
