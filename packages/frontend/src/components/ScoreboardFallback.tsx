import { useState } from "react";
import { Link } from "react-router-dom";
import type { DayOffset } from "../lib/espnScoreboard";
import { useScoreboard } from "../hooks/useScoreboard";
import { TeamLogo } from "./TeamLogo";
import { ModelNotice } from "./NbaShared";

// A primary outage can follow a slow response. Keep the selected ESPN
// slate mounted until the main feed succeeds or the visitor changes day.
export function ScoreboardFallback({ retry, chooseDay }: { retry?: () => void; chooseDay?: boolean }) {
  const [offset, setOffset] = useState<DayOffset>(0);
  return (
    <>
      <ModelNotice label="The Hoop Sniper schedule is" retry={retry} />
      <section aria-label="ESPN scoreboard" style={{ marginTop: "1rem" }}>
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
  const { board, failed } = useScoreboard(offset);

  if (!board) return (
    <p role="status">{failed
      ? <>ESPN scores are unavailable. <a href="https://www.espn.com/nba/scoreboard" target="_blank" rel="noopener noreferrer">Open ESPN ↗</a></>
      : "Checking ESPN scores…"}</p>
  );
  const day = new Date(Date.UTC(+board.day.slice(0, 4), +board.day.slice(4, 6) - 1, +board.day.slice(6)));
  return (
    <>
      <h2 style={{ fontSize: "1.1rem" }}>ESPN scoreboard</h2>
      <p className="dash-hero-sub" style={{ marginBlock: ".5rem 1rem" }}>
        {day.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" })} ET
        {" · "}Checked {board.checked.toLocaleString("en-US", {
          timeZone: "America/New_York", month: "short", day: "numeric",
          hour: "numeric", minute: "2-digit",
        })} ET. {failed ? "Latest update failed. Showing the last successful check." : "Scores may be delayed."}
      </p>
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
