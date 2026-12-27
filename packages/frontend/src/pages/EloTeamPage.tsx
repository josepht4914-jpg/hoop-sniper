import { BackLink, useViewState } from "../components/NavigationHistory";
import { seasonHistory } from "../components/SeasonRatings";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { FeedFailure } from "../components/FeedFailure";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { EloHistoryRow, fetchEloHistory } from "../api";
import { readableTeamColor } from "../lib/teamColors";
import { useTheme } from "../hooks/useTheme";
import { TeamLogo } from "../components/TeamLogo";
import { DocumentHead } from "../components/DocumentHead";
import { track } from "../lib/analytics";

export function EloTeamPage() {
  const { teamId } = useParams<{ teamId: string }>();
  const [seasonFilter, setSeasonFilter] = useViewState("season:" + teamId, "");
  const [highlightGameId, setHighlightGameId] = useState<string | null>(null);
  const rowRefs = useRef<Record<string, HTMLTableRowElement | null>>({});
  const { theme } = useTheme();

  // Track once per teamId mount.
  useEffect(() => {
    if (teamId) track("elo_team_viewed", { teamId });
  }, [teamId]);

  const feed = useBoardFeed(useCallback(
    () => teamId?.startsWith("season-") ? seasonHistory(teamId) : fetchEloHistory(teamId!, seasonFilter || undefined), [teamId, seasonFilter],
  ));
  const data = feed.value?.data;

  const seasons = useMemo(() => {
    if (!data) return [];
    const s = new Set<string>();
    for (const row of data.history) if (row.season) s.add(row.season);
    return Array.from(s).sort().reverse();
  }, [data]);

  function onDotClick(gameId: string) {
    setHighlightGameId(gameId);
    const el = rowRefs.current[gameId];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    window.setTimeout(
      () => setHighlightGameId((cur) => (cur === gameId ? null : cur)),
      2500,
    );
  }

  if (feed.status === "unavailable")
    return (
      <>
        <DocumentHead title="Team ELO" canonical={`/elo/${teamId ?? ""}`} />
        <FeedFailure label="the rating history" retry={feed.retry} />
        <Link to="/elo">Browse NBA teams</Link>
      </>
    );
  if (!data)
    return (
      <>
        <DocumentHead title="Team ELO" canonical={`/elo/${teamId ?? ""}`} />
        {feed.status === "loading" && feed.delayed ? (
          <p role="status">Team history is still loading. <Link to="/elo">Browse NBA teams</Link></p>
        ) : <EloTeamSkeleton />}
      </>
    );

  const { team, currentRating, gamesPlayed, history } = data;
  const recentFirst = [...history].reverse();
  const ownColor = readableTeamColor(team.abbreviation, theme);

  return (
    <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 20 }}>
      <DocumentHead
        title={`${team.name} ELO`}
        description={`Game-by-game ELO history for the ${team.name} — current rating, rating curve, and per-game deltas.`}
        canonical={`/elo/${team.id}`}
      />
      <div>
        <BackLink
          to="/elo"
          style={{
            fontSize: 13,
            color: "var(--text-muted)",
            textDecoration: "none",
          }}
        >
          ← All ELO ratings
        </BackLink>
      </div>
      <header style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
        <TeamLogo abbr={team.abbreviation} size={48} title={team.name} />
        <h1 style={{ margin: 0, color: ownColor, letterSpacing: "-0.01em" }}>{team.name}</h1>
        <div style={{ fontSize: 18, color: "var(--text-secondary)" }}>
          ELO{" "}
          <strong style={{ color: "var(--text-primary)" }}>
            {currentRating != null ? Math.round(currentRating) : "—"}
          </strong>
        </div>
        <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
          {gamesPlayed} games processed
        </div>
        {teamId?.startsWith("season-") ? <span className="nba-source">{seasons[0]} · Season Elo</span> : seasons.length > 0 && (
          <select
            value={seasonFilter}
            onChange={(e) => setSeasonFilter(e.target.value)}
            className="lfg-select"
            aria-label="Filter by season"
            style={{ marginLeft: "auto", maxWidth: 180 }}
          >
            <option value="">All seasons</option>
            {seasons.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        )}
      </header>

      <section className="lfg-card-flat">
        <div className="lfg-section-title">
          <h3>Rating over time</h3>
        </div>
        <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "0 0 8px" }}>
          Click any dot to jump to that game in the table below.
        </p>
        {history.length < 2 ? (
          <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
            Not enough games to plot.
          </p>
        ) : (
          <RatingChart history={history} onDotClick={onDotClick} />
        )}
      </section>

      <section className="lfg-card-flat">
        <div className="lfg-section-title">
          <h3>Game-by-game breakdown</h3>
        </div>
        <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "0 0 12px" }}>
          Click any row to open the ESPN game page in a new tab.
        </p>
        {history.length === 0 && (
          <p style={{ color: "var(--text-muted)", fontSize: 13 }}>No games processed yet.</p>
        )}
        <div className="lfg-table-scroll">
          <table className="lfg-table" style={{ fontSize: 13 }}>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Opp</th>
                <th scope="col">Result</th>
                <th scope="col" style={{ textAlign: "right" }}>Opp ELO</th>
                <th scope="col" style={{ textAlign: "right" }}>Expected</th>
                <th scope="col" style={{ textAlign: "right" }}>Δ ELO</th>
                <th scope="col" style={{ textAlign: "right" }}>Post</th>
                <th scope="col">Reasoning</th>
              </tr>
            </thead>
            <tbody>
              {recentFirst.map((r) => {
                const isHi = highlightGameId === r.gameId;
                const oppColor = readableTeamColor(r.opponent.abbreviation, theme);
                const openGame = () =>
                  window.open(r.espnUrl, "_blank", "noopener,noreferrer");
                return (
                  <tr
                    key={r.gameId}
                    ref={(el) => {
                      rowRefs.current[r.gameId] = el;
                    }}
                    className="is-hoverable"
                    onClick={openGame}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openGame();
                      }
                    }}
                    tabIndex={0}
                    role="link"
                    aria-label={`${r.isHome ? "vs" : "at"} ${r.opponent.name} ${r.gameDate} — opens ESPN`}
                    title="Open on ESPN"
                    style={{
                      background: isHi
                        ? "color-mix(in srgb, var(--warn) 18%, transparent)"
                        : undefined,
                      transition: "background 0.4s ease",
                    }}
                  >
                    <td>
                      {new Date(r.gameDate).toLocaleDateString("en-US", {
                        timeZone: "America/New_York",
                      })}
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <Link
                        to={`/elo/${r.opponent.id}`}
                        style={{
                          textDecoration: "none",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                          {r.isHome ? "vs" : "@"}
                        </span>
                        <TeamLogo
                          abbr={r.opponent.abbreviation}
                          size={22}
                          title={r.opponent.name}
                        />
                        <span style={{ color: oppColor, fontWeight: 700 }}>
                          {r.opponent.abbreviation}
                        </span>
                      </Link>
                    </td>
                    <td
                      style={{
                        color: r.won ? "var(--success)" : "var(--danger)",
                        fontWeight: 700,
                      }}
                    >
                      {r.won ? "W" : "L"} {r.selfScore ?? "?"}–{r.oppScore ?? "?"}
                    </td>
                    <td
                      style={{
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {Math.round(r.opponentRating)}
                    </td>
                    <td
                      style={{
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                        color: "var(--text-muted)",
                      }}
                    >
                      {Math.round(r.expectedWinProb * 100)}%
                    </td>
                    <td
                      style={{
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                        color:
                          r.delta > 0
                            ? "var(--success)"
                            : r.delta < 0
                              ? "var(--danger)"
                              : "var(--text-muted)",
                        fontWeight: 600,
                      }}
                    >
                      {r.delta > 0 ? "+" : ""}
                      {r.delta.toFixed(1)}
                    </td>
                    <td
                      style={{
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                        fontWeight: 700,
                      }}
                    >
                      {Math.round(r.postRating)}
                    </td>
                    <td style={{ color: "var(--text-muted)", fontSize: 12 }}>{r.reason}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function EloTeamSkeleton() {
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 20 }}
      aria-hidden
    >
      <div className="lfg-skeleton" style={{ height: 32, width: 160 }} />
      <div className="lfg-skeleton" style={{ height: 220, borderRadius: 14 }} />
      <div className="lfg-skeleton" style={{ height: 320, borderRadius: 14 }} />
    </div>
  );
}

function RatingChart({
  history,
  onDotClick,
}: {
  history: EloHistoryRow[];
  onDotClick: (gameId: string) => void;
}) {
  const W = 1000;
  const H = 280;
  const padL = 50;
  const padR = 20;
  const padT = 20;
  const padB = 30;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const points = history.map((h) => ({
    t: new Date(h.gameDate).getTime(),
    r: h.postRating,
    won: h.won,
    gameId: h.gameId,
  }));
  const tMin = points[0].t;
  const tMax = points[points.length - 1].t;
  const rMin = Math.min(...points.map((p) => p.r));
  const rMax = Math.max(...points.map((p) => p.r));
  const rPad = Math.max(10, (rMax - rMin) * 0.08);
  const yLo = rMin - rPad;
  const yHi = rMax + rPad;

  const x = (t: number) => padL + ((t - tMin) / Math.max(1, tMax - tMin)) * innerW;
  const y = (r: number) => padT + ((yHi - r) / (yHi - yLo)) * innerH;

  const pathD = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${x(p.t).toFixed(1)} ${y(p.r).toFixed(1)}`)
    .join(" ");

  const yTicks = niceTicks(yLo, yHi, 5);
  const xTicks = niceDateTicks(tMin, tMax, 6);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto" }}>
      {yTicks.map((tick) => (
        <g key={tick}>
          <line
            x1={padL}
            x2={W - padR}
            y1={y(tick)}
            y2={y(tick)}
            stroke="var(--surface-border)"
          />
          <text
            x={padL - 6}
            y={y(tick) + 4}
            fontSize="11"
            fill="var(--text-muted)"
            textAnchor="end"
          >
            {Math.round(tick)}
          </text>
        </g>
      ))}
      {xTicks.map((tick) => (
        <g key={tick}>
          <line
            x1={x(tick)}
            x2={x(tick)}
            y1={padT}
            y2={H - padB}
            stroke="var(--surface-border)"
            strokeOpacity={0.5}
          />
          <text
            x={x(tick)}
            y={H - padB + 14}
            fontSize="11"
            fill="var(--text-muted)"
            textAnchor="middle"
          >
            {new Date(tick).toLocaleDateString(undefined, { month: "short", year: "2-digit" })}
          </text>
        </g>
      ))}
      {1505 > yLo && 1505 < yHi && (
        <line
          x1={padL}
          x2={W - padR}
          y1={y(1505)}
          y2={y(1505)}
          stroke="var(--text-muted)"
          strokeDasharray="3 3"
          strokeOpacity={0.6}
        />
      )}
      {/* Line uses the primary text color so it reads as black on a
          light theme and white on a dark theme. */}
      <path d={pathD} fill="none" stroke="var(--text-primary)" strokeWidth={1.8} />
      {points.map((p) => (
        <circle
          key={p.gameId}
          cx={x(p.t)}
          cy={y(p.r)}
          r={3.5}
          fill={p.won ? "var(--success)" : "var(--danger)"}
          tabIndex={0}
          aria-label={`${new Date(p.t).toLocaleDateString("en-US", { timeZone: "America/New_York" })}, ${p.won ? "win" : "loss"}, post-game rating ${Math.round(p.r)}. Activate to jump to game.`}
          style={{ cursor: "pointer", outline: "none" }}
          onClick={() => onDotClick(p.gameId)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onDotClick(p.gameId);
            }
          }}
        >
          <title>
            {new Date(p.t).toLocaleDateString("en-US", { timeZone: "America/New_York" })} —{" "}
            {p.won ? "W" : "L"} · post {Math.round(p.r)} (click to jump)
          </title>
        </circle>
      ))}
    </svg>
  );
}

function niceTicks(lo: number, hi: number, n: number): number[] {
  const step = (hi - lo) / n;
  const mag = Math.pow(10, Math.floor(Math.log10(step)));
  const steps = [1, 2, 5, 10].map((s) => s * mag);
  const chosen = steps.find((s) => s >= step) ?? mag * 10;
  const start = Math.ceil(lo / chosen) * chosen;
  const out: number[] = [];
  for (let v = start; v <= hi; v += chosen) out.push(v);
  return out;
}

function niceDateTicks(tMin: number, tMax: number, n: number): number[] {
  const step = (tMax - tMin) / n;
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(tMin + step * i);
  return out;
}
