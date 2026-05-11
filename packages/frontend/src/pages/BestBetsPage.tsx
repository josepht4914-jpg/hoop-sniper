// Best Bets — curated list of tonight's strongest picks. Quality-over-
// quantity: server-side filters to picks where the model edge clears
// the strong-strength threshold AND at least one independent
// confirmation (sharp line movement OR ≥2 expert sources) supports
// the model's read. Picks where the market or experts fade the model
// are excluded entirely.
//
// If the slate is thin — every pick is a coin-flip, or experts haven't
// been refreshed yet — the page intentionally shows fewer cards. Empty
// is a feature: it means tonight isn't a night to be reaching for
// volume.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  BestBet,
  BestGameBet,
  fetchBestBets,
  fetchPickAnalysis,
  PickExpertEntry,
  PickRelatedExpertEntry,
} from "../api";
import { TEAM_COLOR } from "./UpcomingGamesPage";
import { DocumentHead } from "../components/DocumentHead";
import { PlayerStatChartModal } from "../components/PlayerStatChartModal";
import { ShareButton } from "../components/ShareButton";

const STAT_UNIT: Record<BestBet["stat"], string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3PM",
  pra: "PRA",
};

export function BestBetsPage(): JSX.Element {
  const [bets, setBets] = useState<BestBet[] | null>(null);
  const [gameBets, setGameBets] = useState<BestGameBet[] | null>(null);
  const [totalQualifying, setTotalQualifying] = useState<number | null>(null);
  const [totalQualifyingGames, setTotalQualifyingGames] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setErr(null);
    fetchBestBets()
      .then((r) => {
        if (cancelled) return;
        setBets(r.data);
        setGameBets(r.gameBets);
        setTotalQualifying(r.totalQualifying);
        setTotalQualifyingGames(r.totalQualifyingGames);
      })
      .catch((e) => {
        if (cancelled) return;
        setErr((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
      <DocumentHead
        title="Today's Best NBA Bets"
        description="Curated NBA player props, totals, and spreads where the PropEdge model has a clear edge and sharp money or expert consensus agrees."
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
            Curated to picks where the model has a strong edge AND at least one
            independent source — sharp line movement or expert articles — agrees.
            Books at +EV alone don&apos;t make the list. Quality over quantity.
          </p>
        </div>
        {bets && bets.length > 0 && (
          <ShareButton
            text={(() => {
              const top = bets[0];
              const unit = STAT_UNIT[top.stat] ?? top.stat;
              return `Tonight's top PropEdge pick: ${top.playerName} ${top.side.toUpperCase()} ${top.bookLine.toFixed(1)} ${unit} (model ${top.modelMid.toFixed(1)}, ${top.strengthTier} edge).`;
            })()}
            url="https://propedge.app/best-bets"
            title="PropEdge — Today's Best Bets"
          />
        )}
      </header>

      {err && (
        <div className="lfg-error-banner" role="alert">
          Couldn&apos;t load best bets: {err}
        </div>
      )}

      {!bets && !err && <BetsLoadingSkeleton />}

      {bets && bets.length === 0 && (
        <div className="lfg-empty">
          <div className="lfg-empty-title">No qualifying bets tonight.</div>
          <div>
            The model has edges, but no independent sources are confirming
            them yet. Either the slate genuinely has nothing standout, or
            the expert-pick refresh hasn&apos;t run yet for tonight&apos;s games.
          </div>
        </div>
      )}

      {bets && bets.length > 0 && (
        <>
          <SectionHeader
            label="Player Props"
            count={bets.length}
            total={totalQualifying ?? bets.length}
          />
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {bets.map((b, i) => (
              <BestBetCard key={`${b.playerId}-${b.stat}`} bet={b} rank={i + 1} />
            ))}
          </div>
        </>
      )}

      {gameBets && gameBets.length > 0 && (
        <>
          <SectionHeader
            label="Game Lines"
            count={gameBets.length}
            total={totalQualifyingGames ?? gameBets.length}
            sub="totals · spreads · moneyline · model edge ≥ 3 pts / 2.5 pts / 6%"
          />
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {gameBets.map((g, i) => (
              <GameBetCard key={`${g.gameId}-${g.market}`} bet={g} rank={i + 1} />
            ))}
          </div>
        </>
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
// Background is a tinted version of the accent for subtle pop without
// overwhelming the rest of the card; border uses a slightly stronger
// alpha so the chip pops against `surface-alt` and `surface-1`.
function tierStyles(tier: BestBet["strengthTier"]): {
  bg: string;
  border: string;
  color: string;
} {
  switch (tier) {
    case "strong":
      return {
        bg: "color-mix(in srgb, #16a34a 22%, transparent)",
        border: "color-mix(in srgb, #16a34a 55%, transparent)",
        color: "#16a34a",
      };
    case "moderate":
      return {
        bg: "color-mix(in srgb, #d97706 22%, transparent)",
        border: "color-mix(in srgb, #d97706 55%, transparent)",
        color: "#d97706",
      };
    case "lean":
    default:
      return {
        bg: "color-mix(in srgb, #94a3b8 18%, transparent)",
        border: "color-mix(in srgb, #94a3b8 45%, transparent)",
        color: "#64748b",
      };
  }
}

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
              {bet.teamAbbr} · {bet.gameLabel}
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
                {bet.edge >= 0 ? "+" : ""}
                {bet.edge.toFixed(1)}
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
                label="📈 sharp"
                tone="success"
                title="Sportsbook line moved toward our pick since first capture — sharp money is on the same side."
              />
            )}
            {bet.expertAgree >= 2 && (
              <SignalChip
                label={`✓ ${bet.expertAgree} expert${bet.expertAgree > 1 ? "s" : ""}`}
                tone="success"
                title={
                  bet.expertTopRationale
                    ? `${bet.expertAgree} independent expert sources agree. Top take: "${bet.expertTopRationale}"`
                    : `${bet.expertAgree} independent expert sources picked the same side as the model.`
                }
              />
            )}
            {bet.expertDisagree > 0 && (
              <SignalChip
                label={`· ${bet.expertDisagree} fade`}
                tone="warn"
                title={`${bet.expertDisagree} expert sources took the opposite side — minority view but worth noting.`}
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
            title={`Composite edge score — combines edge magnitude (${edgeAbs.toFixed(1)} ${STAT_UNIT[bet.stat]}), sharp money agreement, and expert source agreement. Higher is stronger BUT picks are ranked by tier first (STRONG > MODERATE > LEAN), THEN by this score within the tier — so a STRONG with score 1.5 ranks above a MODERATE with score 1.8.`}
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

      <style>{`
        @media (max-width: 720px) {
          .lfg-bet-row {
            grid-template-columns: auto 1fr auto !important;
            gap: 12px !important;
          }
          .lfg-bet-row > img,
          .lfg-bet-row > div[aria-label$="placeholder"] {
            display: none;
          }
        }
      `}</style>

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

  const sideLabel = (() => {
    if (bet.market === "total") {
      return `${bet.side === "over" ? "OVER" : "UNDER"} ${bet.bookLine.toFixed(1)} TOTAL`;
    }
    if (bet.market === "spread") {
      // Bug fix (May 2026 audit): the prior code computed `sign` from
      // the original bet.bookLine, but `displayLine` flips for the
      // away side. Result for bookLine=5.5, side="away":
      //   sign="+" (positive bookLine), displayLine=-5.5 → "AWAY +-5.5"
      // For bookLine=-5.5, side="away": sign="" (negative bookLine
      // omits "+"), displayLine=+5.5 → "AWAY 5.5" (missing leading "+").
      // Compute sign from the value we actually display.
      const teamSide = bet.side === "home" ? homeAbbr : awayAbbr;
      const displayLine = bet.side === "home" ? bet.bookLine : -bet.bookLine;
      const sign = displayLine >= 0 ? "+" : "";
      return `${teamSide} ${sign}${displayLine.toFixed(1)} SPREAD`;
    }
    const teamSide = bet.side === "home" ? homeAbbr : awayAbbr;
    return `${teamSide} ML`;
  })();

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
              {bet.gameLabel}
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
              {bet.market === "moneyline"
                ? `model ${(bet.modelValue * 100).toFixed(0)}% vs implied ${(bet.bookLine * 100).toFixed(0)}%`
                : `model ${bet.modelValue.toFixed(1)} vs ${bet.bookLine.toFixed(1)}`}{" "}
              · edge{" "}
              <strong style={{ color: sideColor }}>
                {bet.edge >= 0 ? "+" : ""}
                {bet.market === "moneyline"
                  ? `${(bet.edge * 100).toFixed(1)}%`
                  : bet.edge.toFixed(1)}
              </strong>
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
            title={`Composite confidence: edge ${bet.edge.toFixed(2)} relative to threshold`}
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
