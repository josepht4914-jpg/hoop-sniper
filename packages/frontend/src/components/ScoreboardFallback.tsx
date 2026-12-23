import { useEffect, useState } from "react";
import { loadScoreboard } from "../lib/espnScoreboard";
import { FeedFailure } from "./FeedFailure";

// Mount once for a slow or unavailable schedule. On primary failure
// reveal retry without restarting ESPN. On recovery unmount and abort it.
export function ScoreboardFallback({ retry }: { retry?: () => void }) {
  const [board, setBoard] = useState<Awaited<ReturnType<typeof loadScoreboard>> | null>();
  useEffect(() => {
    let active = true;
    let controller: AbortController;
    let timer: number;
    async function update() {
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 5000);
      try {
        const result = await loadScoreboard(controller.signal);
        if (active) setBoard(result);
      } catch {
        if (active) setBoard(null);
      } finally {
        window.clearTimeout(timeout);
        if (active) timer = window.setTimeout(update, 60_000);
      }
    }
    void update();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);

  return (
    <>
      {retry ? <FeedFailure label="the Hoop Sniper schedule" retry={retry} />
        : <p role="status">The Hoop Sniper schedule is still loading.</p>}
      <section aria-label="ESPN scoreboard" style={{ marginTop: "1rem" }}>
        {!board ? (
          <p role="status">{board === null ? "ESPN scores are unavailable." : "Checking ESPN scores…"}</p>
        ) : (
          <>
            <h2 style={{ fontSize: "1.1rem" }}>ESPN scoreboard</h2>
            <p className="dash-hero-sub" style={{ marginBlock: ".5rem 1rem" }}>
              Checked {board.checked.toLocaleString("en-US", {
                timeZone: "America/New_York", month: "short", day: "numeric",
                hour: "numeric", minute: "2-digit",
              })} ET. Scores may be delayed. Game links open on ESPN.
            </p>
            {board.games.length === 0 && <p>ESPN lists no games for this date.</p>}
            <div className="dash-game-list">
              {board.games.map(game => (
                <a key={game.id} className="dash-game-row"
                  href={`https://www.espn.com/nba/game/_/gameId/${game.id}`}
                  target="_blank" rel="noopener noreferrer">
                  <span className="dash-game-time" style={{ overflowWrap: "anywhere" }}>{game.status}</span>
                  <span className="dash-game-team">{game.away}<span className="dash-game-score">{game.awayScore}</span></span>
                  <span className="dash-game-at">@</span>
                  <span className="dash-game-team">{game.home}<span className="dash-game-score">{game.homeScore}</span></span>
                  <span className="dash-game-arrow" aria-hidden="true">↗</span>
                </a>
              ))}
            </div>
          </>
        )}
      </section>
    </>
  );
}
