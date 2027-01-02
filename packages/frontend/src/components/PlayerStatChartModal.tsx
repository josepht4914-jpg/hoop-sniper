// Modal showing a player's recent-games bar chart with the prop line
// drawn across, hit/miss color-coding, and a 5/10/20 game window
// selector. Used by both UpcomingGamesPage and BestBetsPage so a
// click on any "Over/Under X.X PRA" pops up the same chart.
//
// The bars are colored: green when the game would have hit the
// model's recommended side, red for misses and amber for pushes. The
// dashed amber line marks the prop number. A summary line below
// reports hits out of decided games, listing pushes separately.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  fetchPlayerRecentGames,
  PlayerRecentGame,
  StatKind,
} from "../api";

const STAT_LABEL: Record<StatKind, string> = {
  points: "Points",
  rebounds: "Rebounds",
  assists: "Assists",
  threes: "Threes",
  pra: "PRA",
};

export function PlayerStatChartModal({
  target,
  before,
  onClose,
}: {
  target: {
    playerId: string;
    playerName: string;
    stat: StatKind;
    line: number;
    side: "over" | "under";
  };
  before?: string;
  onClose: () => void;
}) {
  const [games, setGames] = useState<PlayerRecentGame[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [windowSize, setWindowSize] = useState<5 | 10 | 20>(5);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setGames(null);
    setErr(null);
    fetchPlayerRecentGames(target.playerId, windowSize, 0, before)
      .then((r) => {
        const recent = r?.data?.games;
        if (!Array.isArray(recent) || recent.some(g => !g || typeof g !== "object")) {
          throw new Error("Recent game data is unavailable.");
        }
        // Also enforce the cutoff if an older API is still serving traffic.
        if (!cancelled) setGames(before ? recent.filter(g => Date.parse(g.date) < Date.parse(before)) : recent);
      })
      .catch((e) => {
        if (!cancelled) setErr((e as Error).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target.playerId, windowSize, before]);

  // Close on Escape key.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  const statValue = (g: PlayerRecentGame): number => {
    switch (target.stat) {
      case "points":
        return g.points;
      case "rebounds":
        return g.rebounds;
      case "assists":
        return g.assists;
      case "threes":
        return g.threes;
      case "pra":
        return g.pra;
    }
  };

  // Hit/miss summary: how many games would have covered the
  // model's recommended side at the displayed line.
  const eligible = (games ?? []).filter(g =>
    Number.isFinite(g.minutes) && g.minutes > 0 && Number.isFinite(statValue(g)),
  );
  const pushes = eligible.filter(g => statValue(g) === target.line).length;
  const decided = eligible.length - pushes;
  const hits = eligible.filter(g =>
    target.side === "over" ? statValue(g) > target.line : statValue(g) < target.line,
  ).length;

  // Render via portal so the modal escapes any ancestor that creates
  // a new containing block (e.g. an animated parent with `transform`).
  // Modal scaffolding uses the canonical .lfg-modal-scrim / .lfg-modal-panel
  // classes (styles.css:3025+). Previously this component inlined its own
  // scrim+panel with hardcoded rgba(2,6,23,0.72) and var(--bg-elevated) —
  // tokens that don't exist in the design system. The audit (May 2026)
  // flagged that this drifted from the rest of the modal usage on the site.
  // Z-index bumped to 1000 here because chart modals open on top of player
  // detail panels that themselves use the default scrim z-index of 50.
  return createPortal(
    <div
      className="lfg-modal-scrim"
      onClick={onClose}
      style={{ zIndex: 1000 }}
    >
      <div
        className="lfg-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={`${target.playerName} recent ${STAT_LABEL[target.stat].toLowerCase()}`}
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 540, padding: "22px 24px" }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            flexWrap: "wrap",
            overflowWrap: "anywhere",
            alignItems: "flex-start",
            marginBottom: 12,
            gap: 12,
          }}
        >
          <div>
            <div
              style={{
                fontSize: 18,
                fontWeight: 700,
                color: "var(--text-primary)",
                letterSpacing: "-0.01em",
              }}
            >
              {target.playerName}
            </div>
            <div
              style={{
                fontSize: 12,
                color: "var(--text-secondary)",
                marginTop: 4,
              }}
            >
              {before && "Before tip · "}{STAT_LABEL[target.stat]} · pick:{" "}
              <strong
                style={{
                  color: target.side === "over" ? "var(--success)" : "var(--danger)",
                }}
              >
                {target.side === "over" ? "Over" : "Under"} {target.line.toFixed(1)}
              </strong>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div
              role="tablist"
              aria-label="Game window"
              style={{
                display: "inline-flex",
                padding: 3,
                background:
                  "color-mix(in srgb, var(--text-primary) 8%, transparent)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 999,
              }}
            >
              {([5, 10, 20] as const).map((n) => {
                const active = windowSize === n;
                return (
                  <button
                    key={n}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setWindowSize(n)}
                    style={{
                      appearance: "none",
                      border: "none",
                      cursor: "pointer",
                      padding: "5px 12px",
                      borderRadius: 999,
                      fontSize: 11.5,
                      fontWeight: 700,
                      letterSpacing: 0.3,
                      color: active ? "var(--bg-base)" : "var(--text-secondary)",
                      background: active ? "var(--accent)" : "transparent",
                      boxShadow: active ? "0 0 12px var(--accent-glow)" : "none",
                      transition: "background 150ms ease, color 150ms ease",
                    }}
                  >
                    {n}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              style={{
                background: "transparent",
                border: "1px solid var(--border-strong)",
                borderRadius: 8,
                padding: "6px 10px",
                fontSize: 14,
                fontWeight: 600,
                color: "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              ✕
            </button>
          </div>
        </div>

        {loading && (
          <div
            style={{ color: "var(--text-secondary)", fontSize: 13, padding: "20px 0" }}
          >
            Loading recent games…
          </div>
        )}
        {err && (
          <div className="lfg-error-banner" role="alert" style={{ marginTop: 8 }}>
            Couldn&apos;t load recent games: {err}
          </div>
        )}
        {games && eligible.length === 0 && !loading && !err && (
          <div
            style={{ color: "var(--text-secondary)", fontSize: 13, padding: "20px 0" }}
          >
            No recent games on file for this player. The game log ingest may not
            have run yet for the current window.
          </div>
        )}
        {eligible.length > 0 && !loading && !err && (
          <>
            <RecentGamesChart
              games={eligible}
              line={target.line}
              side={target.side}
              statValue={statValue}
              statLabel={STAT_LABEL[target.stat]}
            />
            <div
              style={{ marginTop: 12, fontSize: 12, color: "var(--text-secondary)" }}
            >
              {decided > 0 ? (
                <>
                  <strong style={{ color: "var(--text-primary)" }}>{hits}</strong> of{" "}
                  {decided} decided games would have hit{" "}
                  <strong>
                    {target.side === "over" ? "Over" : "Under"} {target.line.toFixed(1)}
                  </strong>.
                </>
              ) : "No decided games."}
              {pushes > 0 && ` ${pushes} ${pushes === 1 ? "push" : "pushes"} at the line.`}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

function RecentGamesChart({
  games,
  line,
  side,
  statValue,
  statLabel,
}: {
  games: PlayerRecentGame[];
  line: number;
  side: "over" | "under";
  statValue: (g: PlayerRecentGame) => number;
  statLabel: string;
}) {
  const W = 460;
  // Per-density chart geometry (May 2026 fix). At 20 games the bar
  // slot is ~17px wide, which can't fit horizontal "vs LAL" / "@ DEN"
  // text — the previous version solved that by hiding every-other
  // label, leaving 10 of 20 games unlabeled. New approach: rotate
  // labels 45° at high density and reserve more bottom padding so
  // angled text fits. At 10-or-fewer games the bars are wide enough
  // for horizontal labels (the existing layout).
  const isDense = games.length > 10;
  const H = isDense ? 240 : 200;
  const PAD_L = 32;
  // Right padding leaves room for the prop-line label OUTSIDE the plot
  // area, so the label never sits over a bar.
  const PAD_R = 56;
  const PAD_T = 12;
  // Dense charts need more bottom room to fit the angled team-abbr +
  // date text. Two text rows angled 45° take ~60px of vertical space.
  const PAD_B = isDense ? 68 : 36;
  const innerW = W - PAD_L - PAD_R;
  const innerH = H - PAD_T - PAD_B;
  // The API returns games newest-first. Render oldest→newest left to
  // right so time reads naturally in the chart (most recent game on
  // the right edge, next to "the prop line for tonight"). Hit
  // counters above this chart use the original `games` array, so the
  // order flip is purely visual.
  const orderedGames = [...games].reverse();
  const values = orderedGames.map(statValue);
  const maxVal = Math.max(line, ...values, 1) * 1.1;
  const yFor = (v: number): number => PAD_T + innerH * (1 - v / maxVal);
  const barWidth = (innerW / orderedGames.length) * 0.7;
  const barGap = (innerW / orderedGames.length) * 0.3;
  const lineY = yFor(line);
  // Soft amber for the prop reference — readable against bars without
  // the neon-cyan accent dominating. Universally legible on both themes.
  const propLineColor = "var(--warn)";
  return (
    <svg width="100%" viewBox={`0 0 ${W} ${H}`} style={{ marginTop: 12 }}>
      {/* y-axis grid: 0, line, max. Theme via currentColor / opacity so
          the same SVG reads on light and dark shells. */}
      {[0, line / 2, line, (line + maxVal) / 2]
        .filter((v) => v > 0 && v < maxVal)
        .map((v, i) => (
          <line
            key={i}
            x1={PAD_L}
            x2={W - PAD_R}
            y1={yFor(v)}
            y2={yFor(v)}
            stroke="currentColor"
            strokeOpacity={0.08}
            strokeWidth={1}
          />
        ))}
      <text x={4} y={yFor(maxVal) + 4} fontSize={9} fill="currentColor" opacity={0.55}>
        {maxVal.toFixed(0)}
      </text>
      <text x={4} y={yFor(0) + 4} fontSize={9} fill="currentColor" opacity={0.55}>
        0
      </text>
      {/* Reference line (the prop) — drawn BEFORE bars so it sits behind
          them. Where a bar exceeds the line, the bar covers the line;
          where it falls short, the line stays visible above the bar top.
          The label is parked in the right margin so it never overlaps a bar. */}
      <line
        x1={PAD_L}
        x2={W - PAD_R}
        y1={lineY}
        y2={lineY}
        stroke={propLineColor}
        strokeOpacity={0.65}
        strokeWidth={1.5}
        strokeDasharray="5 4"
      />
      <text
        x={W - PAD_R + 4}
        y={lineY + 3}
        fontSize={10}
        fontWeight={700}
        fill={propLineColor}
        textAnchor="start"
      >
        {line.toFixed(1)}
      </text>
      <text
        x={W - PAD_R + 4}
        y={lineY + 14}
        fontSize={8}
        fill="currentColor"
        opacity={0.5}
        textAnchor="start"
      >
        line
      </text>
      {/* Bars. May 2026 fix: at high density (>10 games) labels are
          rotated 45° anchored at end (right-aligned at the rotation
          pivot) so all 20 game labels fit without overlap and without
          dropping every other one. At low density the bars are wide
          enough for horizontal labels stacked vertically. */}
      {orderedGames.map((g, i) => {
        const v = statValue(g);
        const x = PAD_L + i * (barWidth + barGap) + barGap / 2;
        const y = yFor(v);
        const h = innerH - (y - PAD_T);
        const covers = side === "over" ? v > line : v < line;
        const fill = v === line ? "var(--warn)" : covers ? "var(--success)" : "var(--danger)";
        const labelCenterX = x + barWidth / 2;
        const labelTopY = H - PAD_B + 6;
        const opponent = g.isHome == null ? "—" : `${g.isHome ? "vs" : "@"} ${g.opponent}`;
        const dateStr = new Date(g.date).toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
        });
        return (
          <g key={g.gameId}>
            <rect x={x} y={y} width={barWidth} height={h} fill={fill} rx={3} />
            <text
              x={labelCenterX}
              y={y - 4}
              fontSize={isDense ? 9 : 11}
              fontWeight={700}
              fill={fill}
              textAnchor="middle"
            >
              {v}
            </text>
            {isDense ? (
              // Rotated 45° — anchor at end (right side of the rotated
              // text) so the label visually trails to the LEFT-DOWN of
              // its bar, leaving the next bar's label space clear. The
              // pivot is below the bar at (labelCenterX, labelTopY).
              <g transform={`translate(${labelCenterX} ${labelTopY}) rotate(-45)`}>
                <text
                  x={0}
                  y={4}
                  fontSize={9}
                  fill="currentColor"
                  opacity={0.85}
                  textAnchor="end"
                >
                  {opponent}
                </text>
                <text
                  x={0}
                  y={14}
                  fontSize={8}
                  fill="currentColor"
                  opacity={0.55}
                  textAnchor="end"
                >
                  {dateStr}
                </text>
              </g>
            ) : (
              <>
                <text
                  x={labelCenterX}
                  y={H - PAD_B + 14}
                  fontSize={10}
                  fill="currentColor"
                  opacity={0.85}
                  textAnchor="middle"
                >
                  {opponent}
                </text>
                <text
                  x={labelCenterX}
                  y={H - PAD_B + 26}
                  fontSize={9}
                  fill="currentColor"
                  opacity={0.55}
                  textAnchor="middle"
                >
                  {dateStr}
                </text>
              </>
            )}
          </g>
        );
      })}
      {/* statLabel kept for accessibility / future hover tooltips, not
          rendered visibly to avoid clutter — the modal subtitle names
          the stat right above the chart. */}
      <title>
        {statLabel} prop line {line.toFixed(1)}
      </title>
    </svg>
  );
}
