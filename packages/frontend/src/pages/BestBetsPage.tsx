import "../components/nba.css";
import { useState } from "react";
import { useBestBetsFeed } from "../hooks/useBoardFeed";
import { useMinuteClock } from "../hooks/useMinuteClock";
import { ProjectionPreview } from "../components/Projections";
import { FeedFailure } from "../components/FeedFailure";
import { Link } from "react-router-dom";
import {
  BestBet,
  BestGameBet,
  fetchPickAnalysis,
  PickExpertEntry,
  PickRelatedExpertEntry,
} from "../api";
import { TEAM_COLOR } from "../lib/teamColors";
import { DocumentHead } from "../components/DocumentHead";
import { PlayerStatChartModal } from "../components/PlayerStatChartModal";
import { ShareButton } from "../components/ShareButton";
// STAT_UNIT and tierStyles live in a shared module so BestBetsPage,
// DashboardPage, and UpcomingGamesPage stay in lockstep. See May 2026
// audit notes — color drift across pages was the trigger.
import { STAT_UNIT, tierStyles } from "../lib/betDisplay";

// Remount an expanded card when a refresh changes the inputs. A slow
// response for the previous price must never populate the new card.
function cardKey(b: BestBet) {
  return JSON.stringify([b.gameId, b.playerId, b.stat, b.side, b.gameDate, b.bookSource,
    b.bookLine, b.generatedAt, b.observedAt, b.projectionVersion, b.modelLow, b.modelMid, b.modelHigh]);
}

export function BestBetsPage(): JSX.Element {
  const now = useMinuteClock();
  const feed = useBestBetsFeed(now);
  const { data: bets, gameBets, totalQualifying, totalQualifyingGames,
    lockedProps = [], lockedGames = [] } = feed.value ?? {};
  const locked = lockedProps.length + lockedGames.length;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
      <DocumentHead
        title="Today's Best NBA Bets"
        description="Compare NBA player projections, totals and spreads with posted lines."
        canonical="/best-bets"
      />

      <header
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div style={{ flex: 1, minWidth: 280 }}>
          <div className="lfg-page-eyebrow">Curated picks</div>
          <h1 className="lfg-page-title">Today&apos;s Best Bets</h1>
          <p className="lfg-page-lead">
            Compare posted lines with the model’s estimates. View <Link to="/projections">player projections</Link> even before lines appear.
          </p>
        </div>
        {bets && bets.length > 0 && (
          <div style={{ marginLeft: "auto" }}>
          <ShareButton
            text={(() => {
              const top = bets[0];
              const unit = STAT_UNIT[top.stat] ?? top.stat;
              return `Tonight's top Hoop Sniper pick: ${top.playerName} ${top.side.toUpperCase()} ${top.bookLine.toFixed(1)} ${unit} (model ${top.modelMid.toFixed(1)}, ${top.strengthTier} edge).`;
            })()}
            url={`${window.location.origin}/best-bets`}
            title="Hoop Sniper — Today's Best Bets"
          />
          </div>
        )}
      </header>

      {feed.status === "unavailable" && <FeedFailure label="picks" retry={feed.retry} />}
      {feed.status === "loading" && feed.delayed && (
        <p role="status">Still comparing player projections with posted lines…</p>
      )}
      {feed.status === "loading" && !feed.delayed && <BetsLoadingSkeleton />}
      {(feed.status === "unavailable" || (feed.status === "loading" && feed.delayed)) && (
        <ProjectionPreview fallback={
          <div className="nba-note">
            <span>Explore NBA data while picks are unavailable.</span>
            <Link className="lfg-btn" to="/upcoming">Schedule</Link>
            <Link className="lfg-btn" to="/players">Player stats</Link>
          </div>
        } />
      )}

      {feed.value && ["scheduler", "admin-recompute"].includes(feed.value._source ?? "") && (
        <p className="lfg-page-lead">Saved daily picks. Prices may have changed since the times shown.</p>
      )}

      {bets?.length === 0 && gameBets?.length === 0 && !locked ? (
        <div className="lfg-empty" role="status">
          <div className="lfg-empty-title">No qualifying picks yet.</div>
          <p>Picks need a verified sportsbook line and a large enough difference from the model’s projection.</p>
        </div>
      ) : bets && bets.length === 0 && (
        <div className="lfg-empty">
          <div className="lfg-empty-title">{lockedProps.length ? "No upcoming player picks." : "No player props listed yet."}</div>
        </div>
      )}

      {bets && bets.length > 0 && (
        <>
          <SectionHeader
            label="Player Props"
            count={bets.length}
            total={lockedProps.length ? bets.length : totalQualifying ?? bets.length}
          />
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {bets.map((b, i) => (
              <BestBetCard key={cardKey(b)} bet={b} rank={i + 1} />
            ))}
          </div>
        </>
      )}

      {gameBets && gameBets.length > 0 && (
        <>
          <SectionHeader
            label="Game Lines"
            count={gameBets.length}
            total={lockedGames.length ? gameBets.length : totalQualifyingGames ?? gameBets.length}
            sub={gameBets.some(b => b.market === "moneyline") ? "Totals · spreads · moneyline" : "Totals · spreads"}
          />
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {gameBets.map((g, i) => (
              <GameBetCard key={`${g.gameId}-${g.market}`} bet={g} rank={i + 1} />
            ))}
          </div>
        </>
      )}
      {locked > 0 && (
        <section aria-label="Archived picks">
          <h2>Archived picks ({locked})</h2>
          <p className="lfg-page-lead">The original tip time has passed or we couldn’t verify the quote.</p>
          <div style={{ display: "grid", gap: 12 }}>
            {lockedProps.map((bet, i) =>
              <BestBetCard key={cardKey(bet)} bet={bet} rank={i + 1} />)}
            {lockedGames.map((bet, i) =>
              <GameBetCard key={JSON.stringify([bet.gameId, bet.gameDate, bet.market])} bet={bet} rank={i + 1} />)}
          </div>
        </section>
      )}
    </div>
  );
}

function BetsLoadingSkeleton(): JSX.Element {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-hidden>
      {Array.from({ length: 4 }).map((_, i) => (
        <div
          key={i}
          className="lfg-skeleton"
          style={{ height: 96, borderRadius: 12 }}
        />
      ))}
    </div>
  );
}

function SectionHeader({
  label,
  count,
  total,
  sub,
}: {
  label: string;
  count: number;
  total: number;
  sub?: string;
}): JSX.Element {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 12,
        flexWrap: "wrap",
        marginTop: 12,
      }}
    >
      <h2
        style={{
          margin: 0,
          fontSize: 18,
          fontWeight: 700,
          color: "var(--text-primary)",
        }}
      >
        {label}
      </h2>
      <span style={{ fontSize: 13, color: "var(--text-secondary)" }}>
        Showing <strong style={{ color: "var(--text-primary)" }}>{count}</strong>{" "}
        of {total}
      </span>
      {sub && (
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{sub}</span>
      )}
    </div>
  );
}

// Strength tier color coding. Each tier gets a distinct hue so they're
// visually unambiguous at a glance:
//   STRONG   → emerald (#16a34a)   — strongest model edge, highest confidence
//   MODERATE → amber  (#d97706)    — middling edge, proceed with caution
//   LEAN     → slate gray          — barely qualifying, lowest confidence
// tierStyles is imported from lib/betDisplay — it returns CSS-var-backed
// {bg, border, color} that share their values with Dashboard's PickCard
// CSS classes. Audit (May 2026) flagged that the previously-inline
// hardcoded hex values were drifting from the dash CSS class palette.

function BestBetCard({ bet, rank }: { bet: BestBet; rank: number }): JSX.Element {
  const edgeAbs = Math.abs(bet.edge);
  const teamColor = TEAM_COLOR[bet.teamAbbr] ?? "var(--accent)";
  const sideColor = bet.side === "over" ? "var(--success)" : "var(--danger)";
  const sideLabel = bet.side === "over" ? "OVER" : "UNDER";

  const [expanded, setExpanded] = useState(false);
  const [analysis, setAnalysis] = useState<string | null>(null);
  const [experts, setExperts] = useState<PickExpertEntry[] | null>(null);
  const [relatedExperts, setRelatedExperts] = useState<
    PickRelatedExpertEntry[] | null
  >(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // Modal state for the recent-games chart popup. Independent from
  // the row's expand-on-click; clicking the OVER/UNDER badge opens
  // the chart without expanding the row, and vice versa.
  const [chartOpen, setChartOpen] = useState(false);

  const handleToggle = () => {
    const willExpand = !expanded;
    setExpanded(willExpand);
    if (willExpand && analysis === null && !loading) {
      setLoading(true);
      setLoadErr(null);
      fetchPickAnalysis({
        gameId: bet.gameId,
        playerId: bet.playerId,
        stat: bet.stat,
        side: bet.side,
      })
        .then((r) => {
          const source = r.source;
          if (!source || !bet.generatedAt || !bet.observedAt ||
              source.gameDate !== bet.gameDate || source.generatedAt !== bet.generatedAt ||
              source.observedAt !== bet.observedAt || source.projectionVersion !== bet.projectionVersion ||
              source.bookSource !== bet.bookSource || source.bookLine !== bet.bookLine ||
              source.modelLow !== bet.modelLow || source.modelMid !== bet.modelMid ||
              source.modelHigh !== bet.modelHigh) {
            throw new Error("The available analysis doesn’t match this saved pick. Its original projection is shown above.");
          }
          setAnalysis(r.analysis);
          setExperts(r.experts);
          setRelatedExperts(r.relatedExperts ?? []);
        })
        .catch((err) => {
          setLoadErr((err as Error).message || "Failed to load analysis");
        })
        .finally(() => setLoading(false));
    }
  };

  const tier = tierStyles(bet.strengthTier);

  return (
    <div
      style={{
        background: "var(--surface-1)",
        border: "1px solid var(--surface-border)",
        borderLeft: `4px solid ${teamColor}`,
        borderRadius: 12,
        overflow: "hidden",
        boxShadow: "var(--shadow-card)",
      }}
    >
      <div
        onClick={handleToggle}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleToggle();
          }
        }}
        className="lfg-bet-row"
        style={{
          display: "grid",
          gridTemplateColumns: "auto auto 1fr auto auto",
          alignItems: "center",
          gap: 16,
          padding: "14px 18px",
          cursor: "pointer",
          transition: "transform 120ms ease, background-color 120ms ease",
          userSelect: "none",
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--surface-alt)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = "transparent";
        }}
      >
        <div
          style={{
            fontSize: 14,
            fontWeight: 800,
            color: "var(--text-secondary)",
            width: 28,
            textAlign: "center",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          #{rank}
        </div>

        {bet.headshotUrl ? (
          <img
            src={bet.headshotUrl}
            alt={bet.playerName}
            loading="lazy"
            referrerPolicy="no-referrer"
            style={{
              width: 52,
              height: 52,
              borderRadius: "50%",
              objectFit: "cover",
              background: "var(--surface-2)",
              border: `2px solid ${teamColor}`,
            }}
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
            }}
          />
        ) : (
          <div
            style={{
              width: 52,
              height: 52,
              borderRadius: "50%",
              background: teamColor,
              color: "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
            }}
            aria-label={`${bet.teamAbbr} placeholder`}
          >
            {bet.teamAbbr}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontSize: 16,
                fontWeight: 700,
                color: "var(--text-primary)",
                // Long hyphenated names (Gilgeous-Alexander, Caruso-McConnell)
                // can otherwise force a horizontal scrollbar on 360px-wide
                // viewports. `anywhere` only kicks in at the cell's hard edge.
                overflowWrap: "anywhere",
                minWidth: 0,
              }}
            >
              {bet.playerName}
            </span>
            <span
              className="lfg-pill"
              style={{
                background: tier.bg,
                borderColor: tier.border,
                color: tier.color,
                fontSize: 10,
                fontWeight: 800,
              }}
              title="Edge tier — STRONG ranks above MODERATE which ranks above LEAN regardless of signal stack"
            >
              {bet.strengthTier}
            </span>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: "var(--text-secondary)",
                letterSpacing: 0.4,
              }}
            >
              {bet.teamAbbr} · {bet.gameLabel}{Number.isFinite(Date.parse(bet.gameDate)) &&
                <> · Tip {new Date(bet.gameDate).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</>}
              {bet.observedAt && Number.isFinite(Date.parse(bet.observedAt)) &&
                <> · Quote {new Date(bet.observedAt).toLocaleString([], {month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})}</>}
            </span>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            {/* OVER/UNDER badge — clickable to open the recent-games
                chart modal showing how often the player has hit this
                line in the last 5/10/20 games. stopPropagation so
                clicking the badge doesn't also toggle the row's
                expanded analysis section. */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setChartOpen(true);
              }}
              title="Click to see the last X games vs this line"
              style={{
                appearance: "none",
                /* Persistent dotted underline at rest so users discover
                   the badge is interactive without hover-discovery. The
                   prior 1px dashed transparent border was invisible
                   until hover and read as static text. */
                border: "1px solid transparent",
                background: "transparent",
                padding: "2px 6px",
                margin: "-2px -6px",
                borderRadius: 6,
                cursor: "pointer",
                color: sideColor,
                fontWeight: 800,
                fontSize: 14,
                letterSpacing: 0.5,
                font: "inherit",
                /* Dotted bottom-border signals "this is a clickable
                   chip" at rest. On hover the full surface-alt frame
                   appears for stronger affordance. */
                borderBottom: `1.5px dotted ${sideColor}`,
                transition: "background 120ms ease, border-color 120ms ease",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--surface-alt)";
                e.currentTarget.style.borderColor = "var(--surface-border)";
                e.currentTarget.style.borderBottomColor = sideColor;
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "transparent";
                e.currentTarget.style.borderColor = "transparent";
                e.currentTarget.style.borderBottomColor = sideColor;
              }}
            >
              {sideLabel} {bet.bookLine.toFixed(1)} {STAT_UNIT[bet.stat]}
              <span
                aria-hidden
                style={{
                  fontSize: 10,
                  marginLeft: 4,
                  opacity: 0.55,
                  letterSpacing: 0,
                }}
              >
                ↗
              </span>
            </button>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              · model{" "}
              {/* Single-number point estimate replaces the prior
                  modelLow–modelHigh range. The model still computes
                  range internally (used for lean detection / Monte
                  Carlo edge math), but surfacing one number reads
                  cleaner against the book line. The full range is
                  shown on hover via the title attr for users who
                  want it. */}
              <strong
                style={{ color: "var(--text-primary)" }}
                title={`Range: ${bet.modelLow.toFixed(1)}–${bet.modelHigh.toFixed(1)} ${STAT_UNIT[bet.stat]}`}
              >
                {bet.modelMid.toFixed(1)}
              </strong>{" "}
              {STAT_UNIT[bet.stat]} · edge{" "}
              <strong style={{ color: sideColor }}>
                +{edgeAbs.toFixed(1)}
              </strong>{" "}
              {STAT_UNIT[bet.stat]}
            </span>
            <span
              style={{
                fontSize: 11,
                color: "var(--text-muted)",
              }}
            >
              ({bet.bookSource})
            </span>
          </div>
          <div
            style={{
              display: "flex",
              gap: 6,
              flexWrap: "wrap",
              marginTop: 4,
            }}
          >
            {bet.sharpAgreement && (
              <SignalChip
                label="Line moved"
                tone="success"
                title="The line moved toward this pick since the first quote."
              />
            )}
            {bet.expertAgree >= 1 && (
              <SignalChip
                label={`✓ ${bet.expertAgree} expert${bet.expertAgree > 1 ? "s" : ""}`}
                tone={bet.expertAgree >= 2 ? "success" : "info"}
                title={
                  bet.expertTopRationale
                    ? `${bet.expertAgree} independent expert source${bet.expertAgree > 1 ? "s" : ""} agree. Top take: "${bet.expertTopRationale}"`
                    : `${bet.expertAgree} independent expert source${bet.expertAgree > 1 ? "s" : ""} picked the same side as the model.`
                }
              />
            )}
            {!bet.sharpAgreement && !(bet.expertAgree > 0) && (
              <SignalChip
                label="model-only"
                tone="info"
                title="No confirming line movement or expert pick."
              />
            )}
            {bet.expertDisagree > 0 && (
              <SignalChip
                label={`· ${bet.expertDisagree} fade`}
                tone="warn"
                title={`${bet.expertDisagree} expert sources took the opposite side. Minority view but worth noting.`}
              />
            )}
          </div>
          {bet.expertTopRationale && (
            <div
              style={{
                fontSize: 12,
                color: "var(--text-secondary)",
                fontStyle: "italic",
                marginTop: 2,
                lineHeight: 1.4,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={bet.expertTopRationale}
            >
              &ldquo;{bet.expertTopRationale}&rdquo;
            </div>
          )}
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 2,
            minWidth: 60,
          }}
        >
          {/* Edge score — composite signal-strength number. The
              previous label said "confidence / 10" which was misleading
              because the value isn't bounded to 10 (it's an unbounded
              composite of edge ratio + sharp + expert bonuses) AND
              the ranking is tier-first then score-within-tier, so a
              moderate-tier 1.8 can rank below a strong-tier 1.5. The
              tier badge above (line ~411) is the primary visual sort
              key; this number is the within-tier tiebreaker. */}
          <span
            style={{
              fontSize: 22,
              fontWeight: 800,
              color: sideColor,
              fontVariantNumeric: "tabular-nums",
              lineHeight: 1,
            }}
            title={`Composite edge score — combines edge magnitude (${edgeAbs.toFixed(1)} ${STAT_UNIT[bet.stat]}), observed line movement, and expert source agreement. Higher is stronger BUT picks are ranked by tier first (STRONG > MODERATE > LEAN), THEN by this score within the tier — so a STRONG with score 1.5 ranks above a MODERATE with score 1.8.`}
          >
            {bet.score.toFixed(1)}
          </span>
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: "var(--text-muted)",
              letterSpacing: 1.2,
              textTransform: "uppercase",
            }}
          >
            edge score
          </span>
        </div>

        <div
          aria-hidden
          style={{
            color: "var(--text-secondary)",
            fontSize: 14,
            transition: "transform 160ms ease",
            transform: expanded ? "rotate(180deg)" : "rotate(0deg)",
            width: 20,
            textAlign: "center",
          }}
        >
          ▼
        </div>
      </div>

      {/* Mobile collapse rules for .lfg-bet-row live in styles.css now —
          previously injected as a per-render <style> tag here. */}

      {expanded && (
        <PickAnalysisPanel
          bet={bet}
          analysis={analysis}
          experts={experts}
          relatedExperts={relatedExperts}
          loading={loading}
          err={loadErr}
        />
      )}
      {chartOpen && (
        <PlayerStatChartModal
          before={Number.isFinite(Date.parse(bet.gameDate)) ? new Date(bet.gameDate).toISOString() : undefined}
          target={{
            playerId: bet.playerId,
            playerName: bet.playerName,
            stat: bet.stat,
            line: bet.bookLine,
            side: bet.side,
          }}
          onClose={() => setChartOpen(false)}
        />
      )}
    </div>
  );
}

function PickAnalysisPanel({
  bet,
  analysis,
  experts,
  relatedExperts,
  loading,
  err,
}: {
  bet: BestBet;
  analysis: string | null;
  experts: PickExpertEntry[] | null;
  relatedExperts: PickRelatedExpertEntry[] | null;
  loading: boolean;
  err: string | null;
}): JSX.Element {
  return (
    <div
      style={{
        borderTop: "1px solid var(--surface-border)",
        background: "var(--surface-2)",
        padding: "16px 22px 20px",
      }}
    >
      {loading && (
        <div
          style={{
            color: "var(--text-secondary)",
            fontSize: 13,
            padding: "12px 0",
            display: "flex",
            alignItems: "center",
            gap: 10,
          }}
          aria-live="polite"
        >
          <span className="lfg-skeleton" style={{ height: 14, width: 180 }} />
          Generating analysis…
        </div>
      )}
      {err && !loading && (
        <div className="lfg-error-banner" role="alert">
          {err}
        </div>
      )}
      {analysis && !loading && (
        <>
          <div
            style={{
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: 1.5,
              color: "var(--text-muted)",
              marginBottom: 10,
            }}
          >
            FULL ANALYSIS
          </div>
          {analysis.split(/\n\n+/).map((p, i) => (
            <p
              key={i}
              style={{
                fontSize: 14,
                lineHeight: 1.6,
                color: "var(--text-primary)",
                margin: "0 0 12px 0",
              }}
            >
              {p.trim()}
            </p>
          ))}
        </>
      )}
      {experts !== null && !loading && <ExpertAgreementList experts={experts} />}
      {relatedExperts !== null && relatedExperts.length > 0 && !loading && (
        <RelatedExpertsList related={relatedExperts} />
      )}
      <div style={{ marginTop: 14 }}>
        <Link
          to={`/games/${bet.gameId}`}
          style={{
            fontSize: 12,
            color: "var(--text-secondary)",
            textDecoration: "none",
            borderBottom: "1px dashed var(--border-strong)",
          }}
        >
          → Open full game matchup →
        </Link>
      </div>
    </div>
  );
}

// Cross-stat experts list — picks the model's pick stat doesn't match
// but the same player was covered. Surfaces context so the user knows
// experts ARE writing about this player tonight even when the dropdown's
// agree/fade tally is empty (different bet entirely). NOT counted in
// agree/fade — these are different markets, just related coverage.
function RelatedExpertsList({
  related,
}: {
  related: PickRelatedExpertEntry[];
}): JSX.Element | null {
  if (related.length === 0) return null;
  return (
    <div style={{ marginTop: 18 }}>
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: 1.5,
          color: "var(--text-muted)",
          marginBottom: 10,
        }}
      >
        SAME PLAYER · OTHER STATS · {related.length} EXPERT{related.length === 1 ? "" : "S"}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {related.map((e, i) => (
          <RelatedExpertRow key={`${e.source}-${e.stat}-${i}`} expert={e} />
        ))}
      </div>
    </div>
  );
}

function RelatedExpertRow({
  expert,
}: {
  expert: PickRelatedExpertEntry;
}): JSX.Element {
  const sideText = expert.side === "unknown" ? "—" : expert.side.toUpperCase();
  const statLabel = expert.stat.toUpperCase();
  const inner = (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "auto auto 1fr",
        gap: 10,
        padding: "8px 10px",
        background: "var(--surface-1)",
        border: "1px solid var(--surface-border)",
        borderLeft: `3px solid var(--text-muted)`,
        borderRadius: 6,
        alignItems: "start",
      }}
    >
      <span
        style={{
          fontSize: 11,
          fontWeight: 700,
          color: "var(--text-primary)",
          textTransform: "uppercase",
          letterSpacing: 0.5,
        }}
      >
        {expert.source}
      </span>
      <span
        style={{
          fontSize: 11,
          fontWeight: 700,
          color: "var(--text-secondary)",
        }}
      >
        {statLabel} {sideText} {expert.line ?? ""}
      </span>
      <span
        style={{
          fontSize: 12,
          color: "var(--text-secondary)",
          lineHeight: 1.45,
        }}
      >
        {expert.rationale ?? <span style={{ fontStyle: "italic" }}>no rationale</span>}
      </span>
    </div>
  );
  if (expert.url) {
    return (
      <a
        href={expert.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        style={{ textDecoration: "none", color: "inherit" }}
      >
        {inner}
      </a>
    );
  }
  return inner;
}

function ExpertAgreementList({
  experts,
}: {
  experts: PickExpertEntry[];
}): JSX.Element | null {
  if (experts.length === 0) {
    return (
      <div
        style={{
          fontSize: 12,
          color: "var(--text-muted)",
          marginTop: 14,
          fontStyle: "italic",
        }}
      >
        No expert picks tracked for this prop yet.
      </div>
    );
  }
  const agreed = experts.filter((e) => e.agrees);
  const faded = experts.filter((e) => !e.agrees);
  return (
    <div style={{ marginTop: 18 }}>
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: 1.5,
          color: "var(--text-muted)",
          marginBottom: 10,
        }}
      >
        EXPERTS · {agreed.length} AGREE · {faded.length} FADE
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {experts.map((e, i) => (
          <ExpertRow key={`${e.source}-${i}`} expert={e} />
        ))}
      </div>
    </div>
  );
}

function ExpertRow({ expert }: { expert: PickExpertEntry }): JSX.Element {
  const accent = expert.agrees ? "var(--success)" : "var(--warn)";
  const sideText = expert.side === "unknown" ? "—" : expert.side.toUpperCase();
  const urlInfo = expert.url ? parseUrlInfo(expert.url) : null;
  const isListingOnly = urlInfo
    ? urlInfo.path === "" ||
      urlInfo.path === "/" ||
      (/^(\/picks?\/?[a-z]*\/?|\/[a-z]+\/picks\/?|\/[a-z]+\/[a-z-]+\/?)$/i.test(
        urlInfo.path,
      ) === true &&
        urlInfo.path.split("/").filter(Boolean).length <= 3)
    : false;
  const inner = (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "auto 80px 1fr auto",
        gap: 10,
        padding: "10px 12px",
        background: "var(--surface-1)",
        border: "1px solid var(--surface-border)",
        borderLeft: `3px solid ${accent}`,
        borderRadius: 8,
        alignItems: "start",
      }}
    >
      <span
        style={{
          fontSize: 12,
          fontWeight: 700,
          color: "var(--text-primary)",
          textTransform: "uppercase",
          letterSpacing: 0.5,
        }}
      >
        {expert.source}
      </span>
      <span
        style={{
          fontSize: 11,
          fontWeight: 800,
          color: accent,
          letterSpacing: 0.5,
        }}
      >
        {expert.agrees ? "AGREES" : "FADES"} · {sideText}
      </span>
      <span
        style={{
          fontSize: 12,
          color: "var(--text-secondary)",
          lineHeight: 1.45,
        }}
      >
        {expert.rationale ?? <span style={{ fontStyle: "italic" }}>no rationale</span>}
      </span>
      {expert.url ? (
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: isListingOnly ? "var(--text-muted)" : "var(--link)",
            whiteSpace: "nowrap",
            display: "flex",
            alignItems: "center",
            gap: 4,
          }}
          title={
            isListingOnly
              ? `Source listing page: ${expert.url} (exact article URL not yet crawled — refresh consensus to update)`
              : `Open article: ${expert.url}`
          }
        >
          {isListingOnly ? "site only" : "read article"}
          <span style={{ fontSize: 10 }}>↗</span>
        </span>
      ) : (
        <span
          style={{
            fontSize: 11,
            color: "var(--text-muted)",
            fontStyle: "italic",
            whiteSpace: "nowrap",
          }}
        >
          no link
        </span>
      )}
    </div>
  );
  if (expert.url) {
    return (
      <a
        href={expert.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        style={{ textDecoration: "none", color: "inherit" }}
      >
        {inner}
      </a>
    );
  }
  return inner;
}

function parseUrlInfo(url: string): { hostname: string; path: string } | null {
  try {
    const u = new URL(url);
    return { hostname: u.hostname, path: u.pathname };
  } catch {
    return null;
  }
}

function GameBetCard({ bet, rank }: { bet: BestGameBet; rank: number }): JSX.Element {
  const sideColor =
    bet.market === "total"
      ? bet.side === "over"
        ? "var(--success)"
        : "var(--danger)"
      : "var(--info)";
  const [awayAbbr, , homeAbbr] = bet.gameLabel.split(" ");
  const teamColor =
    bet.market === "spread" || bet.market === "moneyline"
      ? bet.side === "home"
        ? TEAM_COLOR[homeAbbr] ?? "var(--accent)"
        : TEAM_COLOR[awayAbbr] ?? "var(--accent)"
      : "var(--accent)";

  // Spreads are stored as the home team's handicap, projections as
  // home winning margins. Compare like units for the selected team.
  const sign = bet.side === "away" ? -1 : 1;
  const selectedTeam = bet.side === "home" ? homeAbbr : awayAbbr;
  const signed = (value: number) => (value > 0 ? "+" : "") + value.toFixed(1);
  const line = sign * bet.bookLine;
  const sideLabel = bet.market === "total"
    ? `${bet.side.toUpperCase()} ${bet.bookLine.toFixed(1)} TOTAL`
    : bet.market === "spread"
      ? `${selectedTeam} ${line === 0 ? "+" : ""}${signed(line)} SPREAD`
      : `${selectedTeam} ML`;
  const comparison = bet.market === "spread"
    ? `${selectedTeam} margin ${signed(sign * bet.modelValue)} vs implied ${signed(-line)}`
    : bet.market === "moneyline"
      ? `model ${(bet.modelValue * 100).toFixed(0)}% vs implied ${(bet.bookLine * 100).toFixed(0)}%`
      : `model ${bet.modelValue.toFixed(1)} vs ${bet.bookLine.toFixed(1)}`;
  // The API keeps home/over as positive. Show the advantage of the side on the card.
  const displayedEdge = bet.market === "moneyline"
    ? `${signed(100 * (bet.modelValue - bet.bookLine))} pp`
    : signed(bet.side === "under" ? -bet.edge : sign * bet.edge);

  return (
    <Link
      to={`/games/${bet.gameId}`}
      style={{ textDecoration: "none", color: "inherit", display: "block" }}
    >
      <div
        className="lfg-card-hoverable"
        style={{
          display: "grid",
          gridTemplateColumns: "auto 1fr auto",
          alignItems: "center",
          gap: 16,
          padding: "12px 18px",
          background: "var(--surface-1)",
          border: "1px solid var(--surface-border)",
          borderLeft: `4px solid ${teamColor}`,
          borderRadius: 12,
          boxShadow: "var(--shadow-card)",
        }}
      >
        <div
          style={{
            fontSize: 14,
            fontWeight: 800,
            color: "var(--text-secondary)",
            width: 28,
            textAlign: "center",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          #{rank}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: "var(--text-muted)",
                letterSpacing: 0.6,
                textTransform: "uppercase",
              }}
            >
              {bet.market}
            </span>
            <span style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>
              {bet.gameLabel}{Number.isFinite(Date.parse(bet.gameDate)) &&
                <> · Tip {new Date(bet.gameDate).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</>}
              {bet.observedAt && Number.isFinite(Date.parse(bet.observedAt)) &&
                <> · Quote {new Date(bet.observedAt).toLocaleString([], {month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})}</>}
            </span>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                color: sideColor,
                fontWeight: 800,
                fontSize: 14,
                letterSpacing: 0.5,
              }}
            >
              {sideLabel}
            </span>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              ·{" "}
              {comparison} · edge <strong style={{ color: sideColor }}>{displayedEdge}</strong>
            </span>
          </div>
          <div
            style={{
              fontSize: 12,
              color: "var(--text-secondary)",
              fontStyle: "italic",
              marginTop: 2,
              lineHeight: 1.4,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={bet.rationale}
          >
            {bet.rationale}
          </div>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 2,
            minWidth: 60,
          }}
        >
          <span
            style={{
              fontSize: 22,
              fontWeight: 800,
              color: sideColor,
              fontVariantNumeric: "tabular-nums",
              lineHeight: 1,
            }}
            title={`Composite confidence: edge ${displayedEdge} relative to threshold`}
          >
            {bet.score.toFixed(1)}
          </span>
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: "var(--text-muted)",
              letterSpacing: 1.2,
              textTransform: "uppercase",
            }}
          >
            score
          </span>
        </div>
      </div>
    </Link>
  );
}

function SignalChip({
  label,
  tone,
  title,
}: {
  label: string;
  tone: "success" | "warn" | "info";
  title: string;
}): JSX.Element {
  const cls =
    tone === "success"
      ? "lfg-pill lfg-pill--success"
      : tone === "warn"
        ? "lfg-pill lfg-pill--warn"
        : "lfg-pill lfg-pill--info";
  return (
    <span title={title} className={cls} style={{ cursor: "help" }}>
      {label}
    </span>
  );
}
