import { useCallback } from "react";
import { useViewState } from "../components/NavigationHistory";
import { Link } from "react-router-dom";
import { DocumentHead } from "../components/DocumentHead";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { useMinuteClock } from "../hooks/useMinuteClock";
import { checkedHistory, grade, summary, type History, type Market } from "../lib/accuracy";
import { publicFeed } from "../lib/publicFeed";
import "./accuracy.css";

const markets = [
  ["winner", "Moneyline", "Season Elo winner"],
  ["experimental", "Elo spread", "Experimental · ESPN lines"],
  ["spread", "Best Bets spread", "Published picks only"],
] as const;
const date = (stamp: string, clock = true) => new Date(stamp).toLocaleString("en-US", {
  month: "short", day: "numeric", timeZone: "America/New_York",
  ...(clock ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } : {}),
});
const method = {
  winner: <>The first <Link to="/elo">season Elo</Link> forecast counts once per game. A 50–50 game is a pass. This measures who won outright, without sportsbook prices or returns.</>,
  experimental: <>We convert the current Elo win chance to a projected home margin, rounded to 0.1 point. We save it with the first verified pair of opposite spreads ESPN shows within 24 hours of tip. Equal projections and lines are passes.</>,
  spread: <>We save the first <Link to="/best-bets">Best Bets</Link> spread served before tip for a tracked game. A missing price, offline feed or unviewed board can leave a game untracked. This record is separate from Elo.</>,
};
async function fetchHistory() {
  const response = await publicFeed("/api/accuracy");
  if (!response.ok) throw Error("History unavailable");
  return checkedHistory(await response.json());
}

export function AccuracyPage() {
  const now = useMinuteClock();
  const refresh = Math.floor(+now / 300_000);
  const feed = useBoardFeed(useCallback(() => fetchHistory(), [refresh]));
  const [selection, setSelection] = useViewState<Selection>("accuracy", {
    market: "winner", days: 0, limit: 20,
  });
  return (
    <div className="accuracy">
      <DocumentHead title="Forecast accuracy" canonical="/accuracy" />
      <header>
        <h1 className="lfg-page-title">Forecast accuracy</h1>
        <nav className="acc-links" aria-label="Forecast tools">
          <Link to="/intelligence">Game reviews</Link>
          <Link to="/intelligence?view=calibration">Calibration</Link>
          <Link to="/admin">Private results</Link>
        </nav>
      </header>
      <p>Pregame forecasts graded against ESPN finals. Only wins and losses count toward the hit rate.</p>
      {feed.status === "loading" && <p role="status">Checking saved forecasts…</p>}
      {feed.status === "unavailable" && (
        <p role="alert">Forecast history is unavailable. <button className="lfg-btn" onClick={feed.retry}>Try again</button></p>
      )}
      {feed.value && <TrackRecord history={feed.value} now={+now} {...selection} choose={setSelection} />}
    </div>
  );
}

type Selection = { market: Market; days: number; limit: number };
function TrackRecord({ history, now, market, days, limit, choose }: Selection & {
  history: History; now: number; choose: (next: Selection) => void;
}) {
  const games = history.games.filter(g => {
    const tip = Date.parse(g.tip);
    return !days || (tip > now - days * 86_400_000 && tip <= now);
  });
  const active = summary(games, market);
  // Lead with the next tips, then list past games from newest to oldest.
  const visible = games.map(g => ({ g, ...grade(g, market) }))
    .filter(g => g.result !== "No line")
    .sort(({ g: a }, { g: b }) => {
      const left = Date.parse(a.tip), right = Date.parse(b.tip);
      if (left > now && right > now) return left - right;
      return right - left;
    });
  return (
    <>
      <div className="acc-filter">
        <span>{history.season} · Tracking since {date(history.started, false)} · Checked {date(history.checked)}</span>
        <select className="lfg-select" value={days} aria-label="Accuracy window"
          onChange={e => { choose({ market, days: Number(e.target.value), limit: 20 }); }}>
          <option value={0}>This season</option>
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
        </select>
      </div>
      {history.stale && <p role="alert">The score feed is delayed. Recent games may still show as pending.</p>}
      {history.volatile && <p role="alert">Storage is unavailable. New records may be lost on restart.</p>}
      <div className="acc-markets" role="group" aria-label="Choose a record">
        {markets.map(([key, label, detail]) => {
          const s = summary(games, key);
          return (
            <button key={key} type="button" aria-pressed={market === key} onClick={() => { choose({ market: key, days, limit: 20 }); }}>
              <span><b>{label}</b><small>{detail}</small></span>
              <strong>{s.rate}</strong>
              <span>{s.wins}W · {s.losses}L{key !== "winner" && " · " + s.pushes + "P"}</span>
              <small>{s.decided} decided · {s.pending} pending</small>
            </button>
          );
        })}
      </div>
      <p>{method[market]}</p>
      <div className="acc-lines" aria-live="polite">
        <h2>{markets.find(([key]) => key === market)?.[1]} history</h2>
        <p>
          {active.passes} passes · {active.voids} void
          {market !== "winner" && <> · {active.pushes} {active.pushes === 1 ? "push" : "pushes"} · {active.missing} without a saved line</>}
        </p>
        {!visible.length && <p>{games.length ? "No verified picks in this window." : "Waiting for the first pregame forecasts in this window."}</p>}
        {visible.slice(0, limit).map(({ g, result, pick, note, captured }) => (
          <article key={g.id}>
            <span>
              <Link to={"/nba/games/" + g.id}>{g.away} at {g.home}</Link>
              <small>Tip {date(g.tip)}</small>
              {!g.void && <small><Link to={"/intelligence?game=" + g.id}>Review forecast</Link></small>}
            </span>
            <span><b>{pick ?? "—"}</b><small>{note}</small></span>
            <span><b data-result={result}>{result}</b>
              {g.final && <small>{g.away} {g.final.away} · {g.home} {g.final.home}</small>}
            </span>
            <small>{captured ? "Saved " + date(captured) : "Schedule changed"}</small>
          </article>
        ))}
        {visible.length > limit && <button className="lfg-btn" onClick={() => choose({ market, days, limit: limit + 20 })}>Show more games</button>}
      </div>
    </>
  );
}
