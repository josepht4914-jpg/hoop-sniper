import { Link } from "react-router-dom";
import { useNbaFeed } from "../hooks/useNbaFeed";
import { useTheme } from "../hooks/useTheme";
import { readableTeamColor } from "../lib/teamColors";
import { FeedFailure } from "./FeedFailure";
import { RosterLink, SourceLine } from "./NbaShared";
import { useSeasonRatings } from "./SeasonRatings";
import { TeamLogo } from "./TeamLogo";

export function NbaStandings() {
  const feed = useSeasonRatings();
  const { theme } = useTheme();
  if (feed.status === "unavailable") return <Records retry={feed.retry} />;
  if (!feed.value) return <p role="status">Loading season Elo…</p>;
  const { season, checked, stale, rows } = feed.value;
  return (
    <section className="nba">
      <header>
        <h2>
          {season} · All {rows.length} teams
        </h2>
        <SourceLine checked={checked}>
          {stale && "Last saved ratings · "}Based on {rows.reduce((n, t) => n + t.wins, 0)} final scores. Select a team
          for its rating history.
        </SourceLine>
        <details className="nba-source">
          <summary style={{ cursor: "pointer" }}>How season Elo works</summary>
          Each team starts at 1,505. After each game, the winner gains as many Elo points as the loser gives up. Beating
          a stronger opponent or winning by a larger margin usually earns more points. The Last 5 column shows the net
          change over the team’s five most recent games. Those results already count toward the rating, so the forecast
          adds no extra bonus for a hot streak.
          <br />
          Win chances depend on the gap between the teams’ ratings after adjusting for home court and rest. The rank
          shows where a team stands in the league. Two teams can be several places apart and still have similar ratings.
          Season Elo excludes preseason, exhibitions and the Cup final. It uses this season’s results and does not
          account for injuries.
        </details>
      </header>
      <div className="lfg-table-wrap">
        <div className="lfg-table-scroll">
          <table className="lfg-table elo-table" aria-label="NBA team Elo rankings">
            <thead>
              <tr>
                <th>#</th>
                <th>Team</th>
                <th>Elo</th>
                <th>W–L</th>
                <th>Last 5</th>
                <th>Roster</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t, i) => (
                <tr key={t.teamId}>
                  <td>{i + 1}</td>
                  <td>
                    <Link
                      to={"/elo/season-" + t.teamId}
                      aria-label={t.teamName + " rating history"}
                      style={{ color: readableTeamColor(t.abbreviation, theme) }}
                    >
                      <TeamLogo abbr={t.abbreviation} size={26} />
                      <span className="elo-short">{t.abbreviation}</span>
                      <span className="elo-long">{t.teamName}</span>
                    </Link>
                  </td>
                  <td>{Math.round(t.rating)}</td>
                  <td>
                    {t.wins}–{t.losses}
                  </td>
                  <td style={{ color: t.trend5 > 0 ? "var(--success)" : t.trend5 < 0 ? "var(--danger)" : undefined }}>
                    {t.trend5 > 0 ? "+" : ""}
                    {t.trend5.toFixed(1)}
                  </td>
                  <td>
                    <Link to={"/nba/rosters/" + t.teamId} aria-label={t.teamName + " roster"}>
                      Players
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

// If both ratings feeds fail, still expose a single league table and
// clearly distinguish actual records from calculated Elo ratings.
function Records({ retry }: { retry: () => void }) {
  const feed = useNbaFeed("standings");
  if (feed.status === "unavailable") return <FeedFailure label="team ratings" retry={retry} />;
  if (!feed.value) return <p role="status">Loading records…</p>;
  const teams = feed.value.data.conferences
    .flatMap((c) => c.teams)
    .sort(
      (a, b) => b.wins / (b.wins + b.losses || 1) - a.wins / (a.wins + a.losses || 1) || a.name.localeCompare(b.name),
    );
  return (
    <section className="nba">
      <h2>{feed.value.data.season} NBA standings</h2>
      <div className="nba-note">
        <span>Elo is unavailable. Teams are ordered by win percentage.</span>
        <button className="dash-refresh" onClick={retry}>
          Retry Elo
        </button>
      </div>
      <div className="lfg-table-wrap">
        <div className="lfg-table-scroll">
          <table className="lfg-table" aria-label="League standings">
            <thead>
              <tr>
                <th>Team</th>
                <th>W</th>
                <th>L</th>
                <th>PCT</th>
                <th>L10</th>
                <th>STRK</th>
              </tr>
            </thead>
            <tbody>
              {teams.map((t) => (
                <tr key={t.id}>
                  <td>
                    <RosterLink team={t} />
                  </td>
                  <td>{t.wins}</td>
                  <td>{t.losses}</td>
                  <td>{t.pct || "—"}</td>
                  <td>{t.lastTen || "—"}</td>
                  <td>{t.streak || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
