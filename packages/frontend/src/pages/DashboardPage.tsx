import { useViewState } from "../components/NavigationHistory";
import { ForecastPicker, GameForecasts } from "../components/SeasonRatings";
import { Link } from "react-router-dom";
import { BestBet, UpcomingGame } from "../api";
import { useBestBetsFeed, useGameBoardFeed } from "../hooks/useBoardFeed";
import { useMinuteClock } from "../hooks/useMinuteClock";
import { useSlate } from "../hooks/useSlate";
import { Projections } from "../components/Projections";
import { ScoreboardFallback } from "../components/ScoreboardFallback";
import { FeedFailure } from "../components/FeedFailure";
import { readableTeamColor } from "../lib/teamColors";
import { useTheme } from "../hooks/useTheme";
import { TeamLogo } from "../components/TeamLogo";
import { DocumentHead } from "../components/DocumentHead";

const STAT_LABEL: Record<string, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

export function DashboardPage() {
  const now = useMinuteClock();
  const props = useBestBetsFeed(now);
  const slate = useSlate();
  const [choice, setChoice] = useViewState("previewGame", "");
  const forecast = slate.games.find(g=>g.id===choice) ?? slate.games[0];
  const schedule = useGameBoardFeed(now);
  const usesBackup = schedule.status === "unavailable" || (schedule.status === "loading" && schedule.delayed);
  const picks = props.value?.data ?? [];
  const upcoming = schedule.value?.data ?? [];
  const { theme } = useTheme();
  const finalCount = upcoming.filter((g) => g.isFinal).length;

  // Top 4 picks, prioritized by strength tier then edge magnitude.
  const heroPicks = [...picks]
    .sort((a, b) => {
      const tierRank = { strong: 0, moderate: 1, lean: 2 };
      const ta = tierRank[a.strengthTier];
      const tb = tierRank[b.strengthTier];
      if (ta !== tb) return ta - tb;
      return Math.abs(b.edge) - Math.abs(a.edge);
    })
    .slice(0, 4);

  return (
    <div className="dash">
      <DocumentHead
        title="NBA game board"
        description="Check NBA scores, tip times and player projections."
        canonical="/dashboard"
      />

      <header className="dash-hero">
        <div className="dash-hero-content">
          <span className="dash-hero-eyebrow">
            {now.toLocaleDateString("en-US", {
              weekday: "long", month: "long", day: "numeric",
              timeZone: usesBackup ? "America/New_York" : "America/Chicago",
            })}{usesBackup ? " · ET" : " · CT"}
          </span>
          <h1 className="dash-hero-title">NBA game board</h1>
          {!usesBackup && (schedule.status === "loading" || upcoming.length > 0) && (
            <p className="dash-hero-sub" role="status">
              {schedule.status === "loading" ? "Checking the schedule…"
                : `${upcoming.length} ${upcoming.length === 1 ? "game" : "games"} · ${finalCount} final · Times shown in your time zone`}
            </p>
          )}
        </div>
        <Link className="dash-accuracy" to="/accuracy">Forecast accuracy</Link>
      </header>

      {usesBackup && <GameForecasts/>}
      <div className="forecast-split">
        <section className="dash-section">
          <div className="dash-section-head">
            <h2>Games</h2>
            <Link to="/upcoming" className="dash-section-link">
              View all games →
            </Link>
          </div>
          {usesBackup ? (
            <ScoreboardFallback chooseDay hasForecasts={!!forecast} retry={schedule.status === "unavailable" ? schedule.retry : undefined} />
          ) : schedule.status === "loading" ? (
            <div className="dash-game-list">
              {[0, 1, 2].map((i) => (
                <GameRowSkeleton key={i} />
              ))}
            </div>
          ) : upcoming.length === 0 ? (
            <EmptyState
              title="No games listed"
              body="The schedule feed returned no matchups. Check back for the next slate."
            />
          ) : (
            <div className="dash-game-list">
              {upcoming.slice(0, 6).map((g) => (
                <GameRow key={g.id} g={g} theme={theme} />
              ))}
            </div>
          )}
        </section>
        {forecast && <div>
          <ForecastPicker games={slate.games} value={forecast.id} onChange={setChoice}/>
          <Projections key={forecast.id} game={forecast} failed={slate.failed} view="preview" />
        </div>}
      </div>

      {/* ─── Best Bets — the main event ───────────────────────── */}
      <section className="dash-section">
        <div className="dash-section-head">
          <h2>Player props</h2>
          <Link to="/best-bets" className="dash-section-link">
            See all picks →
          </Link>
        </div>
        {props.status === "unavailable" ? (
          forecast ? (
            <div className="nba-note" role="status">
              <span>Current prop lines are unavailable. You can still browse <Link to="/projections">player projections</Link>.</span>
              <button className="dash-refresh" type="button" onClick={props.retry}>Retry lines</button>
            </div>
          ) : <FeedFailure label="player props" retry={props.retry} />
        ) : props.status === "loading" ? (
          <>
            {props.delayed ? <p role="status" className="dash-hero-sub">Checking projections against available lines…</p> : (
              <div className="dash-pick-grid" aria-hidden>
                {[0, 1, 2, 3].map((i) => (
                  <PickSkeleton key={i} />
                ))}
              </div>
            )}
          </>
        ) : heroPicks.length === 0 ? (
          <EmptyState
            title="No player props listed"
            body="When a projection qualifies, you’ll see the player, the line and the model estimate here."
          />
        ) : (
          <div className="dash-pick-grid">
            {heroPicks.map((pick) => (
              <PickCard key={`${pick.gameId}-${pick.playerId}-${pick.stat}-${pick.side}`} pick={pick} theme={theme} />
            ))}
          </div>
        )}
      </section>

      {/* ─── Quick-jump rail ──────────────────────────────────── */}
      <section className="dash-section">
        <div className="dash-quick-grid">
          <Link to="/best-bets" className="dash-quick-card">
            <span className="dash-quick-icon" aria-hidden>
              <QuickIconBoard />
            </span>
            <span className="dash-quick-title">Full picks board</span>
            <span className="dash-quick-sub">Browse game lines and player props</span>
          </Link>
          <Link to="/players" className="dash-quick-card">
            <span className="dash-quick-icon" aria-hidden>
              <QuickIconSearch />
            </span>
            <span className="dash-quick-title">Player search</span>
            <span className="dash-quick-sub">Check recent box scores</span>
          </Link>
          <Link to="/matchups" className="dash-quick-card">
            <span className="dash-quick-icon" aria-hidden>
              <QuickIconMatchup />
            </span>
            <span className="dash-quick-title">Matchup explorer</span>
            <span className="dash-quick-sub">Compare a player and defender</span>
          </Link>
        </div>
      </section>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Quick-jump icons — minimalist line marks. The prior
// emoji-as-icon row (▤, ○, ◇) read as "AI placeholder" because it
// mixed glyph weights and broke the typography rhythm of the rest
// of the page. Replacing with stroked inline SVGs at 22px gives the
// rail a designed-on-purpose feel while staying theme-aware via
// currentColor — the icon picks up the card's accent color.
// ──────────────────────────────────────────────────────────────────────

function QuickIconBoard() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="3" y1="9" x2="21" y2="9" />
      <line x1="3" y1="14" x2="21" y2="14" />
    </svg>
  );
}

function QuickIconSearch() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="11" cy="11" r="6.5" />
      <line x1="20" y1="20" x2="16.2" y2="16.2" />
    </svg>
  );
}

function QuickIconMatchup() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="6.5" cy="12" r="3.5" />
      <circle cx="17.5" cy="12" r="3.5" />
      <line x1="10" y1="12" x2="14" y2="12" />
    </svg>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Sub-components
// ──────────────────────────────────────────────────────────────────────

function PickCard({ pick, theme }: { pick: BestBet; theme: "light" | "dark" }) {
  const tierLabel = pick.strengthTier.toUpperCase();
  const teamColor = readableTeamColor(pick.teamAbbr, theme);
  const sideUp = pick.side.toUpperCase();
  return (
    <Link
      to={`/games/${pick.gameId}`}
      className={`dash-pick dash-pick--${pick.strengthTier}`}
    >
      <div className="dash-pick-head">
        <span className={`dash-pick-tier dash-pick-tier--${pick.strengthTier}`}>
          {tierLabel}
          <span className="dash-pick-edge" title="Model advantage for the displayed side">
            +{Math.abs(pick.edge).toFixed(1)}
          </span>
        </span>
        <span className="dash-pick-game" style={{ color: teamColor }}>
          {pick.gameLabel}
        </span>
      </div>
      <div className="dash-pick-player">
        {pick.headshotUrl ? (
          <img
            src={pick.headshotUrl}
            alt={pick.playerName}
            className="dash-pick-img"
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(e) => {
              const t = e.currentTarget;
              t.style.display = "none";
            }}
          />
        ) : null}
        <div>
          <div className="dash-pick-name">{pick.playerName}</div>
          <div className="dash-pick-team">
            {pick.teamAbbr} · {STAT_LABEL[pick.stat] ?? pick.stat.toUpperCase()}
          </div>
        </div>
      </div>
      <div className="dash-pick-bet">
        <span className={`dash-pick-side dash-pick-side--${pick.side}`}>{sideUp}</span>
        {/* Same defensive pattern — render an em-dash if either value is
            ever missing rather than crashing. */}
        <span className="dash-pick-line">
          {pick.bookLine != null ? pick.bookLine.toFixed(1) : "—"}
        </span>
        <span className="dash-pick-vs">vs model</span>
        <span className="dash-pick-mid">
          {pick.modelMid != null ? pick.modelMid.toFixed(1) : "—"}
        </span>
      </div>
      {!pick.sharpAgreement && !(pick.expertAgree > 0) && (
        <span className="dash-pick-team" title="No confirming line movement or expert pick">Model-only</span>
      )}
      {pick.expertAgree + pick.expertDisagree > 0 ? (
        <div className="dash-pick-experts">
          <span className="dash-pick-expert-pos">
            ✓ {pick.expertAgree}
          </span>
          <span className="dash-pick-expert-neg">
            ✗ {pick.expertDisagree}
          </span>
          <span className="dash-pick-expert-label">expert sources</span>
        </div>
      ) : null}
    </Link>
  );
}

function PickSkeleton() {
  return (
    <div className="dash-pick is-skel">
      <div className="dash-pick-head">
        <span className="skel skel-tier" />
        <span className="skel skel-game" />
      </div>
      <div className="dash-pick-player">
        <span className="skel skel-circle" />
        <div style={{ flex: 1 }}>
          <span className="skel skel-name" />
          <span className="skel skel-team" />
        </div>
      </div>
      <div className="skel skel-bet" />
    </div>
  );
}

function GameRow({ g, theme }: { g: UpcomingGame; theme: "light" | "dark" }) {
  const tip = new Date(g.date);
  const time = tip.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  const homeColor = readableTeamColor(g.homeTeam.abbreviation, theme);
  const awayColor = readableTeamColor(g.awayTeam.abbreviation, theme);
  return (
    <Link to={`/games/${g.id}`} className="dash-game-row">
      <span className="dash-game-time">
        <time dateTime={g.date}>
          {tip.toLocaleDateString("en-US", { month: "short", day: "numeric" })}
        </time>
        {g.isFinal ? <span className="dash-game-final">FINAL</span> : time}
      </span>
      <span className="dash-game-team">
        <TeamLogo abbr={g.awayTeam.abbreviation} size={22} />
        <span style={{ color: awayColor, fontWeight: 700 }}>
          {g.awayTeam.abbreviation}
        </span>
        <span className="dash-game-score">
          {g.awayScore != null ? g.awayScore : ""}
        </span>
      </span>
      <span className="dash-game-at">@</span>
      <span className="dash-game-team">
        <TeamLogo abbr={g.homeTeam.abbreviation} size={22} />
        <span style={{ color: homeColor, fontWeight: 700 }}>
          {g.homeTeam.abbreviation}
        </span>
        <span className="dash-game-score">
          {g.homeScore != null ? g.homeScore : ""}
        </span>
      </span>
      <span className="dash-game-arrow">→</span>
    </Link>
  );
}

function GameRowSkeleton() {
  return (
    <div className="dash-game-row is-skel">
      <span className="skel skel-time" />
      <span className="skel skel-team-row" />
      <span className="skel skel-team-row" />
    </div>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="dash-empty">
      <h3>{title}</h3>
      <p>{body}</p>
    </div>
  );
}
