import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import type { GameLog, PlayedGame } from "../../api/gamelog";
import type { NbaPlayer } from "../hooks/useNbaFeed";
import { averages, fetchLog, sizeOf, windows, type PlayerWindow } from "../lib/playerWindows";
import { teamBadgeText, teamColor } from "../lib/teamColors";
import { useViewState } from "./NavigationHistory";
import { GameShotChart } from "./GameShotChart";
import { Headshot, SourceLine } from "./NbaShared";
import "./player-history.css";

const PAGE = 20;
const date = (value: string) => new Date(value).toLocaleDateString("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
});
const format = (split: PlayedGame["fg"]) => split ? split.join("–") : "—";

// Load earlier regular seasons only if requested. A failed historical
// request must leave the current season, selected game and chart intact.
function useEarlier(first: GameLog, requested: number) {
  const [history, setHistory] = useState<GameLog[]>([]);
  const [failure, setFailure] = useState(false);
  const games = [first, ...history].flatMap(s => s.games).slice(0, 100);
  const previous = (history[history.length - 1] ?? first).previous;
  const more = !!previous && games.length < 100 && history.length < 3;
  const loading = more && games.length < requested && !failure;
  useEffect(() => {
    if (!loading || !previous) return;
    let live = true;
    fetchLog(first.player, previous).then(
      log => { if (live) setHistory(prior => [...prior, log]); },
      () => { if (live) setFailure(true); },
    );
    return () => { live = false; };
  }, [loading, first.player, previous]);
  return { games, more, loading, failure: failure && games.length < requested, retry: () => setFailure(false) };
}

export function PlayerHistory({ log, player }: { log: GameLog; player?: NbaPlayer }) {
  const [choice, setChoice] = useViewState<PlayerWindow>("window:" + log.player, 15);
  const [page, setPage] = useViewState("page:" + log.player, 0);
  const [requested, setRequested] = useViewState("requested:" + log.player, 0);
  const [selected, setSelected] = useViewState("shot:" + log.player, log.games[0].id);
  const chart = useRef<HTMLDivElement>(null);
  const history = useEarlier(log, Math.max(sizeOf(choice), requested, page * PAGE + 1));
  const { games, more } = history;
  const sample = choice === "Season" ? log.games : games.slice(0, sizeOf(choice));
  const stats = averages(sample);
  const team = log.games[0].team;
  const color = teamColor(team);
  // A restored page can need the prior season. Keep a usable page on
  // screen until it arrives, including if the earlier season is offline.
  const visiblePage = Math.min(page, Math.max(0, Math.ceil(games.length / PAGE) - 1));
  const start = visiblePage * PAGE;
  const pageGames = games.slice(start, start + PAGE);
  const older = start + PAGE < games.length;
  const season = (log.season - 1) + "–" + String(log.season).slice(-2);
  const sampleLabel = choice === "Season" ? season + " · " + sample.length :
    choice === "All" ? "All " + sample.length :
    sample.length < choice ? sample.length + " of " + choice + " requested" : "Last " + choice;
  const active = games.some(g => g.id === selected) ? selected : games[0].id;
  const rememberGame = (game: string) => {
    setSelected(game);
    const depth = games.findIndex(g => g.id === game) + 1;
    if (depth > log.games.length) setRequested(n => Math.max(n, depth));
  };
  const select = (game: string) => {
    rememberGame(game);
    chart.current?.focus({ preventScroll: true });
    chart.current?.scrollIntoView({ block: "start" });
  };
  return (
    <div className="player-history" style={{ "--team": color, "--team-text": teamBadgeText(color) } as CSSProperties}>
      <div className="history-hero">
        <div className="nba-profile">
          {player && <Headshot large player={player} />}
          <div>
            <h1>{player?.name || "NBA player stats"}</h1>
            <span className="history-team">{team}</span>
            {player?.jersey && "  #" + player.jersey}{player?.position && " · " + player.position}
          </div>
        </div>
        <div className="history-window" role="group" aria-label="Recent-games averaging window">
          <span>Last</span>
          {windows.map(w => (
            <button key={w} type="button" aria-pressed={w === choice}
              aria-label={typeof w === "number" ? "Last " + w + " games" : w}
              onClick={() => setChoice(w)}>{w}</button>
          ))}
        </div>
        <p className="nba-source" role="status">
          <strong>{sampleLabel}</strong> regular-season {sample.length === 1 ? "game" : "games"}
          {" · "}{date(sample[sample.length - 1].date)} – {date(sample[0].date)}
          {history.loading && " · Loading older games…"}
        </p>
        <dl className="nba-stats">
          {Object.entries(stats).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
        </dl>
        <SourceLine checked={log.checked}>Shooting percentages use total makes and attempts. “All” covers up to 100 games.</SourceLine>
        {history.failure && <div className="nba-note" role="alert">
          Couldn’t load the previous season. The averages use the games shown.
          <button type="button" className="dash-refresh" onClick={history.retry}>Try again</button>
        </div>}
      </div>
      <div ref={chart} tabIndex={-1} className="history-chart">
        <GameShotChart player={log.player} games={games} selected={active} onSelect={rememberGame} />
      </div>
      <section>
        <div className="nba-bar">
          <div>
            <h2>Recent games</h2>
            <p className="nba-source" role="status">Games {start + 1}–{start + pageGames.length} of {games.length} loaded</p>
          </div>
          <div className="history-controls" role="group" aria-label="Recent games pagination">
            <button type="button" disabled={!visiblePage} aria-label="Previous 20 games" onClick={() => setPage(visiblePage - 1)}>Previous</button>
            <button type="button" disabled={(!older && !more) || history.loading} aria-label={older ? "Next 20 games" : "Load older games"}
              onClick={() => {
                if (older) setPage(visiblePage + 1);
                if (more) { history.retry(); setRequested(n => Math.max(n, start + PAGE * 2)); }
              }}>{older ? "Next" : more ? "Load older games" : "Next"}</button>
          </div>
        </div>
        <div className="lfg-table-wrap"><div className="lfg-table-scroll">
          <table className="lfg-table" aria-label="Recent game stats">
            <thead><tr>
              <th>Date (ET)</th><th>Opponent</th><th>Result</th><th>PTS</th><th>REB</th>
              <th>AST</th><th>MIN</th><th>FG</th><th>3PT</th><th>FT</th><th>STL</th><th>BLK</th><th>TO</th><th>PF</th>
            </tr></thead>
            <tbody>{pageGames.map(g => (
              <tr key={g.id} className={active === g.id ? "history-selected" : ""}>
                <td><button type="button" aria-pressed={active === g.id} className="history-game"
                  aria-label={"Show shot chart for " + date(g.date) + " " + g.at + " " + g.opponent}
                  onClick={() => select(g.id)}><time dateTime={g.date}>{date(g.date)}</time> · Shots</button></td>
                <td><Link to={"/nba/games/" + g.id}>{g.at} {g.opponent}</Link></td>
                <td>{g.result}</td><td><strong>{g.pts}</strong></td><td>{g.reb}</td><td>{g.ast}</td><td>{g.min}</td>
                <td>{format(g.fg)}</td><td>{format(g.three)}</td><td>{format(g.ft)}</td>
                <td>{g.stl ?? "—"}</td><td>{g.blk ?? "—"}</td><td>{g.tov ?? "—"}</td><td>{g.pf ?? "—"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div></div>
      </section>
    </div>
  );
}
