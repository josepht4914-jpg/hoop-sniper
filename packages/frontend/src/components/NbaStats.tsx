import { useState } from "react";
import { Link } from "react-router-dom";
import { filterNbaPlayers, NbaPlayer, NbaStats, useNbaFeed } from "../hooks/useNbaFeed";
import { FeedFailure } from "./FeedFailure";
import { Headshot, SourceLine } from "./NbaShared";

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

function ComparePicker({ label, players, selected, setSelected, exclude }: {
  label: string; players: NbaPlayer[]; selected?: NbaPlayer; setSelected: (p?: NbaPlayer) => void; exclude?: string;
}) {
  const [query, setQuery] = useState("");
  const matches = filterNbaPlayers(players, query).filter(p => p.id !== exclude);
  return (
    <section className="nba-comparison">
      {selected ? (
        <>
          <div className="nba-bar">
            <Link className="nba-team" to={"/nba/players/" + selected.id}>
              <Headshot player={selected} /><strong>{selected.name}</strong>
            </Link>
            <button type="button" className="dash-refresh" onClick={() => { setSelected(); setQuery(""); }}>Change</button>
          </div>
          <PlayerAverages id={selected.id} />
        </>
      ) : (
        <>
          <label className="nba-picker">
            <span>{label}</span>
            <input className="lfg-input" type="search" autoComplete="off" placeholder="Search players…"
              value={query} onChange={e => setQuery(e.target.value)} />
          </label>
          <p className="nba-source" role="status">{matches.length ? "Select a player" : "No matching players"}</p>
          {matches.slice(0, 8).map(p => (
            <button className="nba-player" type="button" key={p.id} onClick={() => setSelected(p)}>
              <Headshot player={p} /><strong>{p.name}</strong>
            </button>
          ))}
        </>
      )}
    </section>
  );
}

export function NbaComparison({ onInteract }: { onInteract: () => void }) {
  const feed = useNbaFeed("directory");
  const [first, setFirst] = useState<NbaPlayer>();
  const [second, setSecond] = useState<NbaPlayer>();
  return (
    <section className="nba">
      <div>
        <h1>Compare player averages</h1>
        <p className="lfg-page-lead">ESPN per-game stats across all opponents. Individual defensive matchups require the tracking feed.</p>
      </div>
      {feed.status === "unavailable" ? <FeedFailure label="the player directory" retry={feed.retry} />
        : !feed.value ? <p role="status">Loading players…</p>
          : (
            <div className="nba-columns" onInputCapture={onInteract} onClickCapture={onInteract}>
              <ComparePicker label="First player" players={feed.value.data.players} selected={first} setSelected={setFirst} exclude={second?.id} />
              <ComparePicker label="Second player" players={feed.value.data.players} selected={second} setSelected={setSecond} exclude={first?.id} />
            </div>
          )}
    </section>
  );
}
