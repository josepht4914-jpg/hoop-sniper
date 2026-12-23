import { useState } from "react";
import { Link } from "react-router-dom";
import { Logo } from "../components/Logo";
import { DocumentHead } from "../components/DocumentHead";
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
      <div className="lp-kicker">Example · Simulated game log</div>
      <h2 id="sample-heading">Points in the last 10 games</h2>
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
        Move the points line <strong>{line.toFixed(1)}</strong>
      </label>
      <input id="sample-line" type="range" min="15.5" max="33.5" step="1"
        value={line} onChange={(event) => setLine(event.target.valueAsNumber)}
        aria-valuetext={`${line} points`} />
      <output htmlFor="sample-line">
        <strong>{above} of 10</strong> games above the line
      </output>
      <p>This counts past results. It can’t tell you the odds for the next game.</p>
      <details>
        <summary>Read the game log</summary>
        <p>Oldest to newest</p>
        <p>{example.join(" · ")}</p>
      </details>
    </section>
  );
}

export function LandingPage() {
  return (
    <div className="lp-page">
      <DocumentHead title="NBA game board and player projections" canonical="/" />
      <header className="lp-nav">
        <Logo size={26} withWordmark />
        <nav aria-label="Basketball tools">
          <Link to="/upcoming">Schedule</Link>
          <Link to="/players">Players</Link>
          <Link to="/elo">Team ratings</Link>
        </nav>
      </header>
      <main className="lp-hero">
        <section className="lp-intro">
          <div className="lp-kicker">NBA · Player projections</div>
          <h1>Who gets the <em>extra shots?</em></h1>
          <p>
            When a starter sits, someone else gets those minutes.
            Check recent box scores, compare defenders and see how
            a lineup change could affect a player’s numbers.
          </p>
          <Link className="lp-open" to="/dashboard"
            onClick={() => track("open_app_clicked", { source: "landing" })}>
            Open game board <span aria-hidden="true">→</span>
          </Link>
          <div className="lp-access">Free to explore. No account required.</div>
        </section>
        <LineExample />
      </main>
      <nav className="lp-index" aria-label="Explore Hoop Sniper">
        <Link to="/players"><span>01</span> Player game logs <span aria-hidden="true">↗</span></Link>
        <Link to="/matchups"><span>02</span> Matchup explorer <span aria-hidden="true">↗</span></Link>
        <Link to="/elo"><span>03</span> Team Elo ratings <span aria-hidden="true">↗</span></Link>
      </nav>
      <footer className="lp-footer">
        <p>
          For educational use only. Projections are estimates. 21+.
          For gambling support, visit{" "}
          <a href="https://www.ncpgambling.org/" target="_blank" rel="noreferrer">ncpgambling.org</a>.
        </p>
        <a href="mailto:support@hoopsniper.app">Contact</a>
      </footer>
    </div>
  );
}
