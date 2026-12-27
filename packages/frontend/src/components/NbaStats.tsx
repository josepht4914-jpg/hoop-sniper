import { useViewState } from "./NavigationHistory";
import { Link } from "react-router-dom";
import { filterNbaPlayers, NbaPlayer, NbaStats, useNbaFeed } from "../hooks/useNbaFeed";
import { FeedFailure } from "./FeedFailure";
import { Headshot, SourceLine } from "./NbaShared";
import { clock, DefenderTracking, useTracking } from "./DefenderTracking";
import type { DefenderRow } from "../../api/defenders";

export function StatLine({ stats }: { stats: NbaStats }) {
  return (
    <div>
      <h3>{stats.label}{stats.games && <small> · {stats.games} GP</small>}</h3>
      <dl className="nba-stats">
        {[
          ["PTS", stats.pts], ["REB", stats.reb], ["AST", stats.ast], ["MIN", stats.min],
          ["FG%", stats.fg], ["3P%", stats.three], ["STL", stats.stl], ["BLK", stats.blk],
        ].map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value || "—"}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function PlayerAverages({ id }: { id: string }) {
  const feed = useNbaFeed("overview", id);
  if (feed.status === "unavailable") return <FeedFailure label="player stats" retry={feed.retry} />;
  if (!feed.value) return <p role="status">Loading stats…</p>;
  return (
    <>
      <SourceLine checked={feed.value.checked} />
      {!feed.value.data.splits.length && <p>No averages listed.</p>}
      {feed.value.data.splits.map(split => <StatLine key={split.label} stats={split} />)}
    </>
  );
}

function ComparePicker({ label, players, selected, setSelected, exclude, defenders }: {
  label: string; players: NbaPlayer[]; selected?: NbaPlayer; setSelected: (p?: NbaPlayer) => void;
  exclude?: string; defenders?: DefenderRow[];
}) {
  const [query, setQuery] = useViewState("comparisonSearch:" + label, "");
  const tracked = new Map(defenders?.map(item => [item.id, item]));
  const matches = filterNbaPlayers(players, query).filter(p => p.id !== exclude);
  if (tracked.size) matches.sort((a, b) =>
    (tracked.get(b.id)?.seconds ?? 0) - (tracked.get(a.id)?.seconds ?? 0));
  return (
    <section className="nba-comparison">
      {selected ? (
        <>
          <span className="tracking-role">{label}</span>
          <div className="nba-bar">
            <Link className="nba-team" to={"/nba/players/" + selected.id}>
              <Headshot key={selected.id} player={selected} /><strong>{selected.name}</strong>
            </Link>
            <button type="button" className="dash-refresh" aria-label={"Change " + label.toLowerCase()}
              onClick={() => { setSelected(); setQuery(""); }}>Change</button>
          </div>
        </>
      ) : (
        <>
          <label className="nba-picker">
            <span>{label}</span>
            <input className="lfg-input" type="search" autoComplete="off" placeholder="Search players…"
              value={query} onChange={e => setQuery(e.target.value)} />
          </label>
          <p className="nba-source" role="status">
            {!matches.length ? "No matching players" : tracked.size ? "Most time guarding this scorer first" : "Select a player"}
          </p>
          {matches.slice(0, 6).map(p => {
            const line = tracked.get(p.id);
            return (
              <button className="nba-player" type="button" key={p.id} onClick={() => setSelected(p)}>
                <Headshot player={p} /><strong>{p.name}</strong>
                {line && <span className="nba-meta">{clock(line.seconds)} · {line.points} PTS</span>}
              </button>
            );
          })}
        </>
      )}
    </section>
  );
}

export function NbaComparison({ onInteract }: { onInteract: () => void }) {
  const feed = useNbaFeed("directory");
  // Resolve restored ESPN IDs against the current directory. Never carry
  // stale player records or send these IDs to the primary matchup API.
  const [scorerId, setScorerId] = useViewState("nbaScorer", "");
  const [defenderId, setDefenderId] = useViewState("nbaDefender", "");
  const [previous, setPrevious] = useViewState("previousSeason", false);
  const first = feed.value?.data.players.find(p => p.id === scorerId);
  const second = feed.value?.data.players.find(p => p.id === defenderId);
  const setFirst = (player?: NbaPlayer) => setScorerId(player?.id ?? "");
  const setSecond = (player?: NbaPlayer) => setDefenderId(player?.id ?? "");
  const tracking = useTracking(first?.id, previous);
  return (
    <section className="nba" onInputCapture={onInteract} onClickCapture={onInteract}>
      <div>
        <h1>Scorer vs. defender</h1>
        <p className="lfg-page-lead">Pick a scorer to see who guarded them, then choose a defender to see the points and shots NBA tracking credits to that matchup.</p>
      </div>
      {feed.status === "unavailable" ? <FeedFailure label="the player directory" retry={feed.retry} />
        : !feed.value ? <p role="status">Loading players…</p>
          : (
            <>
              <div className="tracking-controls">
                <label className="nba-picker">
                  <span>Matchup season</span>
                  <select className="lfg-input" value={previous ? "prior" : "current"} onChange={e => setPrevious(e.target.value === "prior")}>
                    <option value="current">Current season</option>
                    <option value="prior">Previous season</option>
                  </select>
                </label>
                {first && second && (
                  <button type="button" className="dash-refresh" onClick={() => {
                    setFirst(second);
                    setSecond(first);
                  }}>Swap roles</button>
                )}
              </div>
              <div className="tracking-pickers">
                <ComparePicker label="Scorer" players={feed.value.data.players} selected={first} setSelected={setFirst} exclude={second?.id} />
                <ComparePicker label="Defender" players={feed.value.data.players} selected={second} setSelected={setSecond}
                  exclude={first?.id} defenders={tracking.value?.defenders} />
              </div>
              {first && <DefenderTracking feed={tracking} offense={first} defense={second}
                players={feed.value.data.players} choose={setSecond} />}
              {(first || second) && (
                <section>
                  <h2>Player averages</h2>
                  <p className="nba-source">ESPN per-game stats against all opponents for the current season and career.</p>
                  <div className="nba-columns">
                    {[first, second].map(player => player && (
                      <div key={player.id}>
                        <h3>{player.name}</h3>
                        <PlayerAverages id={player.id} />
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
    </section>
  );
}
