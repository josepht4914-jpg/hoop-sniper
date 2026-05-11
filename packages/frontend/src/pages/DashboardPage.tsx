// Bettor-first dashboard. The old version led with ELO ratings and
// "hottest team" flair which is NBA-fan content, not bettor content.
// What a bettor lands here for is: "what should I bet tonight, and
// is this model worth my money." So:
//
//   1) Hero strip with model accuracy (proof) + tonight's slate count
//   2) Today's Best Bets (top 3-5 player props with edge)
//   3) Tonight's Slate (compact game list with click-thru to matchup)
//   4) Quick-jump rail (Players · Matchups · Best Bets full list)
//
// We do NOT show ELO rankings, hot/cold movers, or top-of-the-ladder
// trivia. Those live on the dedicated /elo page for users who want
// them. Dashboard is for the bet-making job, not the fan-engagement
// job.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  BestBet,
  CalibrationSummary,
  UpcomingGame,
  fetchBestBets,
  fetchCalibration,
  fetchUpcomingGames,
} from "../api";
import { readableTeamColor } from "./UpcomingGamesPage";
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
  const [picks, setPicks] = useState<BestBet[]>([]);
  const [upcoming, setUpcoming] = useState<UpcomingGame[]>([]);
  // setLoading still drives the silent auto-fetch effect; the `loading`
  // state value isn't read anywhere now that the Refresh button is gone.
  // Keep the setter wired so re-introducing a button later doesn't
  // require re-threading state.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [loading, setLoading] = useState(true);
  void loading;
  const [hasLoaded, setHasLoaded] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Calibration summary — drives the user-facing accuracy strip below
  // the hero. Best-effort; the dashboard renders fine without it.
  // Surfaces the receipts the landing page promises ("we publish
  // wins AND losses") inside the paid app, so paying users can see
  // the same proof a visitor saw.
  const [cal, setCal] = useState<CalibrationSummary | null>(null);
  const { theme } = useTheme();

  async function refresh() {
    setLoading(true);
    setMsg(null);
    try {
      // Each .catch falls back to an empty payload so a single
      // endpoint failure (cold backend, network hiccup, partial
      // outage) doesn't poison the whole dashboard with a red
      // banner. The user sees what worked + a quiet log message
      // about what didn't, instead of a "Failed to load" wall.
      const [b, u, c] = await Promise.all([
        fetchBestBets().catch((err) => {
          // eslint-disable-next-line no-console
          console.warn("[dashboard] best-bets failed:", err);
          return { data: [] as BestBet[] };
        }),
        fetchUpcomingGames(15).catch((err) => {
          // eslint-disable-next-line no-console
          console.warn("[dashboard] upcoming failed:", err);
          return { data: [] };
        }),
        fetchCalibration().catch(() => ({ data: null as CalibrationSummary | null })),
      ]);
      setPicks(b.data ?? []);
      setUpcoming(u.data ?? []);
      setCal(c.data ?? null);
    } catch (err) {
      setMsg(`Failed to load: ${(err as Error).message}`);
    } finally {
      setLoading(false);
      setHasLoaded(true);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  const tonightCount = upcoming.filter((g) => !g.isFinal).length;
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
        title="Tonight's Best Bets"
        description="Today's top NBA player prop edges from the PropEdge model."
        canonical="/dashboard"
      />

      {/* ─── Hero ─────────────────────────────────────────────── */}
      <header className="dash-hero">
        <div className="dash-hero-content">
          <span className="dash-hero-eyebrow">Tonight</span>
          <h1 className="dash-hero-title">
            {!hasLoaded
              ? "Loading tonight's edges…"
              : heroPicks.length > 0
                ? `${heroPicks.length} ${heroPicks.length === 1 ? "edge" : "edges"} worth betting`
                : tonightCount > 0
                  ? "No edges clear quality gates yet"
                  : "No games tonight"}
          </h1>
          <p className="dash-hero-sub">
            {tonightCount > 0
              ? `${tonightCount} ${tonightCount === 1 ? "game" : "games"} on tonight's slate · ${finalCount} already final`
              : "Off-night. New picks arrive ~2 hours before tomorrow's first tip."}
          </p>
        </div>
        {/* May 2026: removed Refresh button. Dashboard auto-revalidates
            via the client-side stale-while-revalidate cache (api.ts).
            Manual refresh added no value — the data the user sees is
            already at most ~60s stale, and a force-refresh post-tipoff
            risks blanking captured book lines on player props. */}
      </header>

      {/* User-facing accuracy proof. Delivers on the landing-page
          promise ("Every pick the model emits is graded against the
          actual stat. We publish that hit rate openly — wins AND
          losses both."). Operator-only diagnostic copy (context
          slopes, base correction) stays in /admin; this strip just
          surfaces the headline numbers a paying user wants to see
          to verify the model has receipts. Hidden until at least 10
          games have reconciled. */}
      {cal && cal.reconciledCount >= 10 && (
        <section className="dash-accuracy" aria-label="Model accuracy">
          <span className="dash-accuracy-eyebrow">Model accuracy · last {cal.reconciledCount} reconciled games</span>
          <div className="dash-accuracy-grid">
            <div className="dash-accuracy-cell">
              <span className="dash-accuracy-value">{Math.round(cal.rollingWinPct * 100)}%</span>
              <span className="dash-accuracy-label">Picks correct</span>
            </div>
            <div className="dash-accuracy-cell">
              <span className="dash-accuracy-value">{cal.rollingTotalMae.toFixed(1)}</span>
              <span className="dash-accuracy-label">Total MAE (pts)</span>
            </div>
            <div className="dash-accuracy-cell">
              <span className="dash-accuracy-value">{cal.rollingMarginMae.toFixed(1)}</span>
              <span className="dash-accuracy-label">Margin MAE (pts)</span>
            </div>
            <div
              className="dash-accuracy-cell"
              title="Brier score: lower is better. 0 is perfect, 0.25 is coin-flip."
            >
              <span className="dash-accuracy-value">{cal.rollingBrier.toFixed(3)}</span>
              <span className="dash-accuracy-label">Brier score</span>
            </div>
          </div>
        </section>
      )}

      {msg && (
        <div className="dash-error" role="alert">
          {msg}
        </div>
      )}

      {/* ─── Best Bets — the main event ───────────────────────── */}
      <section className="dash-section">
        <div className="dash-section-head">
          <h2>Tonight&apos;s Best Bets</h2>
          <Link to="/best-bets" className="dash-section-link">
            See all picks →
          </Link>
        </div>
        {!hasLoaded ? (
          <div className="dash-pick-grid">
            {[0, 1, 2, 3].map((i) => (
              <PickSkeleton key={i} />
            ))}
          </div>
        ) : heroPicks.length === 0 ? (
          <EmptyState
            title="No edges qualify tonight"
            body="The model hasn't found a pick that clears its quality gates. We'd rather show nothing than push a marginal call. Check back tomorrow."
          />
        ) : (
          <div className="dash-pick-grid">
            {heroPicks.map((pick) => (
              <PickCard key={`${pick.gameId}-${pick.playerId}-${pick.stat}-${pick.side}`} pick={pick} theme={theme} />
            ))}
          </div>
        )}
      </section>

      {/* ─── Tonight's Slate ──────────────────────────────────── */}
      <section className="dash-section">
        <div className="dash-section-head">
          <h2>Tonight&apos;s Slate</h2>
          <Link to="/upcoming" className="dash-section-link">
            View all games →
          </Link>
        </div>
        {!hasLoaded ? (
          <div className="dash-game-list">
            {[0, 1, 2].map((i) => (
              <GameRowSkeleton key={i} />
            ))}
          </div>
        ) : upcoming.length === 0 ? (
          <EmptyState
            title="No games scheduled"
            body="Off-day. The next game appears here as soon as it's posted."
          />
        ) : (
          <div className="dash-game-list">
            {upcoming.slice(0, 6).map((g) => (
              <GameRow key={g.id} g={g} theme={theme} />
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
            <span className="dash-quick-sub">All qualifying edges, ranked</span>
          </Link>
          <Link to="/players" className="dash-quick-card">
            <span className="dash-quick-icon" aria-hidden>
              <QuickIconSearch />
            </span>
            <span className="dash-quick-title">Player search</span>
            <span className="dash-quick-sub">Look up any player&apos;s projection</span>
          </Link>
          <Link to="/matchups" className="dash-quick-card">
            <span className="dash-quick-icon" aria-hidden>
              <QuickIconMatchup />
            </span>
            <span className="dash-quick-title">Matchup explorer</span>
            <span className="dash-quick-sub">Player vs defender deep-dive</span>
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
          <span className="dash-pick-edge">
            {/* Defensive: backend SHOULD always set edge, but a malformed
                row from a partial reconciliation has previously crashed
                this whole card with "Cannot read properties of undefined".
                Fallback to 0.0 keeps the card rendering. */}
            {(pick.edge ?? 0) > 0 ? "+" : ""}
            {(pick.edge ?? 0).toFixed(1)}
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
  const time = new Date(g.date).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  const homeColor = readableTeamColor(g.homeTeam.abbreviation, theme);
  const awayColor = readableTeamColor(g.awayTeam.abbreviation, theme);
  return (
    <Link to={`/games/${g.id}`} className="dash-game-row">
      <span className="dash-game-time">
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
