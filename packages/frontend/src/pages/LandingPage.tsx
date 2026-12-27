import { SkipLink, useViewState } from "../components/NavigationHistory";
import { ForecastPicker, useSeasonRatings } from "../components/SeasonRatings";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Projections } from "../components/Projections";
import { useSlate, type Forecast } from "../hooks/useSlate";
import { scoreboardDay } from "../lib/espnScoreboard";
import { Logo } from "../components/Logo";
import { DocumentHead } from "../components/DocumentHead";
import { TeamLogo } from "../components/TeamLogo";
import { useScoreboard } from "../hooks/useScoreboard";
import { teamColor } from "../lib/teamColors";
import { track } from "../lib/analytics";

// An explicitly fictional game log keeps the tutorial usable in the
// offseason and separate from the real board and its data feeds.
const example = [21, 28, 26, 16, 33, 24, 20, 31, 19, 29];
const chartMax = 40;

function LineExample() {
  const [line, setLine] = useState(24.5);
  const above = example.filter((score) => score > line).length;

  return (
    <section className="lp-example" aria-labelledby="sample-heading">
      <div className="lp-kicker">Example · Simulated scores</div>
      <h2 id="sample-heading">How often did a player clear the line?</h2>
      <div className="lp-plot" aria-hidden="true">
        {example.map((score, i) => (
          <div className="lp-bar" key={i} data-above={score > line}
            style={{ height: `${(score / chartMax) * 100}%` }}>
            <span>{score}</span>
          </div>
        ))}
        <div className="lp-threshold" style={{ bottom: `${(line / chartMax) * 100}%` }} />
      </div>
      <div className="lp-axis"><span>10 games ago</span><span>Latest</span></div>
      <label htmlFor="sample-line">
        Points line <strong>{line.toFixed(1)}</strong>
      </label>
      <input id="sample-line" type="range" min="15.5" max="33.5" step="1"
        value={line} onChange={(event) => setLine(event.target.valueAsNumber)}
        aria-valuetext={`${line} points`} />
      <output htmlFor="sample-line">
        <strong>{above} of 10</strong> games above the line
      </output>
      <p>Move the slider to count scores above a different line. These sample scores don’t predict the next game.</p>
      <details>
        <summary>Show all ten scores</summary>
        <p>Oldest to newest</p>
        <p>{example.join(" · ")}</p>
      </details>
    </section>
  );
}

function TodaysGames({ forecasts }: { forecasts: Forecast[] }) {
  const { board, failed, retry } = useScoreboard(0);
  const { value: ratings } = useSeasonRatings();
  // An empty Eastern day can still have a full set of previews for
  // tomorrow. Reuse their schedule without polling a second scoreboard.
  const tomorrow = board && !board.games.length ? scoreboardDay(board.checked, 1) : undefined;
  const previews = tomorrow ? forecasts.filter(g => g.phase !== "locked" && scoreboardDay(new Date(g.tip)) === tomorrow)
    .map(g => ({
      id: g.id, home: g.home, away: g.away, tip: new Date(g.tip), homeScore: null, awayScore: null, scheduled: true,
      status: new Date(g.tip).toLocaleTimeString("en-US", {
        hour: "numeric", minute: "2-digit", timeZone: "America/New_York",
      }) + " ET",
    })) : [];
  const showingTomorrow = previews.length > 0;
  const games = showingTomorrow ? previews : board?.games ?? [];
  const now = Date.now();
  // Require the same scheduled fixture, both sides and tip. A delayed feed
  // must not put pregame odds beside a live game or an unrelated result.
  const fixtures = games.map(game => {
    const forecast = game.scheduled && +game.tip > now && ratings && !ratings.stale
      ? ratings.forecasts.find(f => f.id === game.id && f.home === game.home &&
          f.away === game.away && Date.parse(f.tip) === +game.tip)
      : undefined;
    return { game, home: forecast ? Math.round(forecast.homeWin * 100) : null };
  });
  const record = (abbr: string) => {
    const team = ratings?.rows.find(row => row.abbreviation === abbr);
    return team && <span className="lp-record-line" aria-label={team.wins + " wins, " + team.losses + " losses"}>
      {team.wins}–{team.losses}
    </span>;
  };
  const date = showingTomorrow ? previews[0].tip : board?.checked;
  return (
    <section className="lp-fixtures" aria-labelledby="scores-title">
      <div className="lp-dateline">
        <h1 id="scores-title">{showingTomorrow ? "Tomorrow" : "Today"} in the NBA</h1>
        {date && <span>{date.toLocaleDateString("en-US", {
          weekday: "short", month: "short", day: "numeric", timeZone: "America/New_York",
        })} ET</span>}
        <Link className="lp-open" to="/dashboard"
          onClick={() => track("open_app_clicked", { source: "landing" })}>
          Open game board
        </Link>
      </div>
      {!board ? (
        <p role="status">{failed ? "We couldn’t reach ESPN for today’s games." : "Checking today’s games…"}</p>
      ) : !games.length ? (
        <p>ESPN lists no NBA games today. <Link to="/upcoming">Check the schedule</Link></p>
      ) : (
        <>
          {showingTomorrow && <p>No NBA games today. Here’s tomorrow’s preview.</p>}
          <div className="lp-columns">
            <span>Away</span>
            <span>Tip / score</span>
            <span>Home</span>
          </div>
          {fixtures.map(({ game, home }) => (
              <Link key={game.id} className="lp-game" to={"/nba/games/" + game.id}>
                <span className="lp-team">
                  <span className="lp-emblem" aria-hidden="true"><TeamLogo abbr={game.away} size={34} /></span>
                  <span>{game.away}{home !== null && record(game.away)}</span>
                </span>
                {home === null ? <strong>{game.awayScore}</strong> :
                  <span className="lp-odds" aria-label={game.away + " Elo win chance " + (100 - home) + "%"}>{100 - home}%</span>}
                <span className="lp-status">
                  {game.status}
                  {home !== null && <span className="lp-balance" aria-hidden="true">
                    <span style={{ width: (100 - home) + "%", background: teamColor(game.away) }} />
                    <span style={{ width: home + "%", background: teamColor(game.home) }} />
                  </span>}
                </span>
                {home === null ? <strong>{game.homeScore}</strong> :
                  <span className="lp-odds" aria-label={game.home + " Elo win chance " + home + "%"}>{home}%</span>}
                <span className="lp-team">
                  <span>{game.home}{home !== null && record(game.home)}</span>
                  <span className="lp-emblem" aria-hidden="true"><TeamLogo abbr={game.home} size={34} /></span>
                </span>
              </Link>
          ))}
          {fixtures.some(f => f.home !== null) && (
            <p className="lp-key">Percentages show <Link to="/elo">pregame Elo win chances</Link>. Records show wins and losses.</p>
          )}
          {showingTomorrow ? (
            <small>ESPN schedule · Games with player projections · Times may change</small>
          ) : (
            <small>
              ESPN · {games.length} {games.length === 1 ? "game" : "games"} · Checked{" "}
              {board.checked.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} ET
              {" · Scores may lag"}
            </small>
          )}
        </>
      )}
      {failed && (
        <div className="scoreboard-backup-status">
          {board && <span role="status">Refresh failed. Showing the last successful check.</span>}
          <button className="dash-refresh" type="button" onClick={retry}>Retry ESPN scores</button>
        </div>
      )}
    </section>
  );
}

export function LandingPage() {
  const slate = useSlate();
  const [choice,setChoice] = useViewState("previewGame", "");
  const selected = slate.games.find(g=>g.id===choice) ?? slate.games[0];
  return (
    <div className="lp-page">
      <DocumentHead title="NBA scores, player projections and matchups" canonical="/" />
      <SkipLink target="scores">Skip to scores</SkipLink>
      <header className="lp-nav">
        <Logo size={32} withWordmark variant="mono" />
        <nav aria-label="Basketball tools">
          <Link to="/projections">Projections</Link>
          <Link to="/upcoming">Schedule</Link>
          <Link to="/players">Players</Link>
          <Link to="/matchups">Matchups</Link>
          <Link to="/elo">Elo</Link>
          <Link className="lp-record" to="/accuracy">Accuracy</Link>
        </nav>
      </header>
      <main className="lp-hero" id="scores" tabIndex={-1}>
        <TodaysGames forecasts={slate.games} />
        {slate.loading ? (
          <div className="forecast-pending" role="status">Loading player projections…</div>
        ) : slate.games.length ? (
          <div className="lp-forecast">
            <ForecastPicker games={slate.games} value={selected.id} onChange={setChoice}/>
            <Projections key={selected.id} game={selected} failed={slate.failed} view="preview" />
            <details className="lp-tutorial">
              <summary>Try a sample points line</summary>
              <LineExample />
            </details>
          </div>
        ) : (
          <div>
            {slate.failed && <p className="lp-unavailable" role="status">
              Player projections are unavailable. <button onClick={slate.retry}>Retry projections</button>
            </p>}
            <LineExample />
          </div>
        )}
      </main>
      <footer className="lp-footer">
        <p>
          For educational use only. Projections are estimates. 21+.
          For gambling support, visit{" "}
          <a href="https://www.ncpgambling.org/" target="_blank" rel="noreferrer">ncpgambling.org</a>.
        </p>
        <Link to="/players">Find a player</Link>
      </footer>
    </div>
  );
}
