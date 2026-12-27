import { useSeasonRatings } from "./SeasonRatings";
import { useViewState } from "./NavigationHistory";
import { Link } from "react-router-dom";
import type { DayOffset } from "../lib/espnScoreboard";
import { useScoreboard } from "../hooks/useScoreboard";
import { TeamLogo } from "./TeamLogo";
import { ModelNotice } from "./NbaShared";

// A primary outage can follow a slow response. Keep the selected ESPN
// slate mounted until the main feed succeeds or the visitor changes day.
export function ScoreboardFallback({ retry, chooseDay, hasForecasts }: {
  retry?: () => void; chooseDay?: boolean; hasForecasts?: boolean;
}) {
  const ratings = useSeasonRatings();
  const available = !!ratings.value?.forecasts.length && !ratings.value.stale;
  const [offset, setOffset] = useViewState<DayOffset>("scoreboardOffset", 0);
  return (
    <>
      <ModelNotice label={available || hasForecasts ? "Game spreads and totals are" : "Game projections are"} retry={retry} />
      <section aria-label="ESPN scoreboard" className="scoreboard-backup">
        {chooseDay && (
          <div className="nba-days" role="group" aria-label="Game date in Eastern time">
            {([-1, 0, 1] as const).map(d => (
              <button key={d} type="button" aria-pressed={offset === d} onClick={() => setOffset(d)}>
                {["Yesterday", "Today", "Tomorrow"][d + 1]}
              </button>
            ))}
          </div>
        )}
        <ScoreboardDay key={offset} offset={offset} />
      </section>
    </>
  );
}

function ScoreboardDay({ offset }: { offset: DayOffset }) {
  const { board, failed, retry } = useScoreboard(offset);

  const failure = failed && (
    <div className="scoreboard-backup-status" role="status">
      <span>{board ? "Refresh failed. Showing the last successful check." : "ESPN scores are unavailable."}</span>
      <button className="dash-refresh" type="button" onClick={retry}>Retry ESPN scores</button>
      {!board && <a href="https://www.espn.com/nba/scoreboard" target="_blank" rel="noopener noreferrer">Open ESPN ↗</a>}
    </div>
  );
  if (!board) return failure || <p role="status">Checking ESPN scores…</p>;
  const day = new Date(Date.UTC(+board.day.slice(0, 4), +board.day.slice(4, 6) - 1, +board.day.slice(6)));
  return (
    <>
      <h2 className="scoreboard-backup-title">ESPN scoreboard</h2>
      <p className="dash-hero-sub" style={{ marginBlock: ".5rem 1rem" }}>
        {day.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" })} ET
        {" · "}Checked {board.checked.toLocaleString("en-US", {
          timeZone: "America/New_York", month: "short", day: "numeric",
          hour: "numeric", minute: "2-digit",
        })} ET. Scores may be delayed.
      </p>
      {failure}
      {board.games.length === 0 && <p>ESPN lists no games for this date.</p>}
      <div className="dash-game-list">
        {board.games.map(game => (
          <Link key={game.id} className="dash-game-row" to={"/nba/games/" + game.id}>
            <span className="dash-game-time" style={{ overflowWrap: "anywhere" }}>{game.status}</span>
            <span className="dash-game-team">
              <TeamLogo abbr={game.away} size={25} />{game.away}<span className="dash-game-score">{game.awayScore}</span>
            </span>
            <span className="dash-game-at">@</span>
            <span className="dash-game-team">
              <TeamLogo abbr={game.home} size={25} />{game.home}<span className="dash-game-score">{game.homeScore}</span>
            </span>
            <span className="dash-game-arrow" aria-hidden="true">→</span>
          </Link>
        ))}
      </div>
    </>
  );
}
