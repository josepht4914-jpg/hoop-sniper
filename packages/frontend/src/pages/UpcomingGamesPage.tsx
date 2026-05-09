import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useParams } from "react-router-dom";
import {
  BookLine,
  CalibrationSummary,
  GameLines,
  LineMarket,
  MatchupFullResponse,
  PlayerRecentGame,
  PlayerScoringProjection,
  StatKind,
  StatProjection,
  UpcomingGame,
  fetchCalibration,
  fetchGameLines,
  fetchGameMatchup,
  fetchPlayerRecentGames,
  fetchUpcomingGames,
} from "../api";
import { DocumentHead } from "../components/DocumentHead";
import { useTheme } from "../hooks/useTheme";
import { useIsAdmin } from "../hooks/useIsAdmin";
import { track } from "../lib/analytics";

// Primary team colors — official NBA brand colors, tuned slightly for
// readability on a white background (a few hex codes bumped a touch darker).
export const TEAM_COLOR: Record<string, string> = {
  ATL: "#E03A3E",
  BOS: "#007A33",
  BKN: "#000000",
  CHA: "#1D1160",
  CHI: "#CE1141",
  CLE: "#860038",
  DAL: "#00538C",
  DEN: "#0E2240",
  DET: "#C8102E",
  GSW: "#1D428A",
  HOU: "#CE1141",
  IND: "#002D62",
  LAC: "#C8102E",
  LAL: "#552583",
  MEM: "#5D76A9",
  MIA: "#98002E",
  MIL: "#00471B",
  MIN: "#0C2340",
  NOP: "#0C2340",
  NYK: "#F58426",
  OKC: "#007AC1",
  ORL: "#0077C0",
  PHI: "#006BB6",
  PHX: "#1D1160",
  POR: "#E03A3E",
  SAC: "#5A2D81",
  SAS: "#111111",
  TOR: "#CE1141",
  UTA: "#002B5C",
  WAS: "#002B5C",
};

// Short relative time string used by Regenerate / Refresh buttons so the
// user can tell at a glance whether the data they're looking at is fresh.
function timeAgoShort(epochMs: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

export function teamColor(abbrev: string): string {
  return TEAM_COLOR[abbrev.toUpperCase()] ?? "#0f172a";
}

// ---------------------------------------------------------------------------
// Readable team color — same brand color as `teamColor`, but pushed toward
// white or black if the raw hex would have insufficient contrast against
// the active theme background. Pure black (BKN, SAS) and very dark blues
// (DEN, MIN, NOP, IND, WAS) disappear in dark mode; very light hexes
// (NYK orange) wash out on a white canvas. Uses WCAG relative luminance
// + a contrast threshold of 4.0 (between AA-large 3.0 and AA-body 4.5)
// so brand identity stays recognizable when the raw hex is fine and we
// only nudge it when needed.
function srgbLuminance(hex: string): number {
  const c = hex.replace("#", "");
  if (c.length !== 6) return 0.5;
  const toLin = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = toLin(parseInt(c.slice(0, 2), 16));
  const g = toLin(parseInt(c.slice(2, 4), 16));
  const b = toLin(parseInt(c.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(lumA: number, lumB: number): number {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixHex(a: string, b: string, t: number): string {
  const ca = a.replace("#", "");
  const cb = b.replace("#", "");
  const mix = (i: number): string => {
    const x = parseInt(ca.slice(i, i + 2), 16);
    const y = parseInt(cb.slice(i, i + 2), 16);
    const v = Math.round(x * (1 - t) + y * t);
    return v.toString(16).padStart(2, "0");
  };
  return `#${mix(0)}${mix(2)}${mix(4)}`;
}

export function readableTeamColor(abbrev: string, theme: "light" | "dark"): string {
  const base = teamColor(abbrev);
  // Background luminance — close to actual --bg-base / surface in
  // each theme. Slight conservatism (a touch lighter than pure white,
  // a touch darker than pure black) since the text usually sits on a
  // surface card rather than the page background.
  const bgHex = theme === "light" ? "#ffffff" : "#0f172a";
  const bgLum = srgbLuminance(bgHex);
  const targetHex = theme === "light" ? "#000000" : "#ffffff";
  // Threshold of 4.0 — body text wants 4.5 by WCAG AA but team
  // names here render bold which qualifies as "large text" (3.0 is
  // the AA bar). 4.0 sits between, keeping the color recognizably
  // the team's brand while staying legible.
  const TARGET_CONTRAST = 4;
  let cr = contrastRatio(srgbLuminance(base), bgLum);
  if (cr >= TARGET_CONTRAST) return base;
  let t = 0;
  let adjusted = base;
  // Mix in 12% increments toward white/black until we clear the
  // contrast bar. Cap at 70% mix so the brand color is never fully
  // washed out (BKN black would otherwise become near-white,
  // unrecognizable).
  while (cr < TARGET_CONTRAST && t < 0.7) {
    t += 0.12;
    adjusted = mixHex(base, targetHex, t);
    cr = contrastRatio(srgbLuminance(adjusted), bgLum);
  }
  return adjusted;
}

export function UpcomingGamesPage() {
  const [rows, setRows] = useState<UpcomingGame[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    setLoading(true);
    fetchUpcomingGames(30)
      .then((r) => setRows(r.data))
      .catch((e) => setErr((e as Error).message))
      .finally(() => setLoading(false));
  }, []);
  const liveCount = rows.filter((g) => !g.isFinal).length;
  const finalCount = rows.filter((g) => g.isFinal).length;
  const today = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  return (
    <div style={{ maxWidth: 1100, margin: "0 auto" }}>
      <DocumentHead
        title="Tonight's NBA Games"
        description="Live and upcoming NBA games tonight, with PropEdge model analysis ready for click-through to a full matchup breakdown."
        canonical="/upcoming"
      />
      {/* Hero header — gradient title block + live/final counts */}
      <header style={{ marginBottom: 28 }}>
        <div
          style={{
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: 2,
            textTransform: "uppercase",
            color: "var(--accent)",
            opacity: 0.85,
            marginBottom: 8,
          }}
        >
          {today}
        </div>
        <h1
          style={{
            fontSize: "clamp(2rem, 5vw, 2.85rem)",
            fontWeight: 800,
            letterSpacing: "-0.025em",
            lineHeight: 1.05,
            margin: 0,
            background:
              "linear-gradient(135deg, var(--text-primary) 0%, var(--accent) 80%)",
            WebkitBackgroundClip: "text",
            WebkitTextFillColor: "transparent",
            backgroundClip: "text",
          }}
        >
          Today&rsquo;s Games
        </h1>
        {rows.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 14,
              marginTop: 10,
              fontSize: 13,
              color: "var(--text-secondary)",
            }}
          >
            <Pill
              dot="var(--success)"
              label={`${liveCount} upcoming`}
              show={liveCount > 0}
            />
            <Pill
              dot="var(--text-muted)"
              label={`${finalCount} final`}
              show={finalCount > 0}
            />
            <span style={{ color: "var(--text-muted)" }}>
              · {rows.length} on the slate
            </span>
          </div>
        )}
      </header>

      {err && (
        <div className="lfg-error-banner" role="alert" style={{ marginBottom: 16 }}>
          {err}
        </div>
      )}
      {loading && rows.length === 0 && !err && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
            gap: 14,
          }}
          aria-hidden
        >
          {Array.from({ length: 6 }).map((_, i) => (
            <div
              key={i}
              className="lfg-skeleton"
              style={{ height: 180, borderRadius: 16 }}
            />
          ))}
        </div>
      )}
      {!loading && rows.length === 0 && !err && (
        <div className="lfg-empty">
          <div className="lfg-empty-title">No games scheduled today.</div>
          <div>Check back closer to tip-off — the schedule refreshes throughout the day.</div>
        </div>
      )}

      {rows.length > 0 && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
            gap: 14,
          }}
        >
          {rows.map((g) => (
            <GameCardTile key={g.id} game={g} />
          ))}
        </div>
      )}
    </div>
  );
}

function Pill({
  label,
  dot,
  show = true,
}: {
  label: string;
  dot: string;
  show?: boolean;
}) {
  if (!show) return null;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "4px 10px",
        background: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 600,
        color: "var(--text-primary)",
      }}
    >
      <span
        style={{
          width: 6,
          height: 6,
          background: dot,
          borderRadius: 999,
          boxShadow: `0 0 8px ${dot}`,
        }}
      />
      {label}
    </span>
  );
}

function GameCardTile({ game: g }: { game: UpcomingGame }) {
  const awayWon = g.isFinal && (g.awayScore ?? 0) > (g.homeScore ?? 0);
  const homeWon = g.isFinal && (g.homeScore ?? 0) > (g.awayScore ?? 0);
  const awayColor = teamColor(g.awayTeam.abbreviation);
  const homeColor = teamColor(g.homeTeam.abbreviation);
  const finalLabel = g.isFinal
    ? "FINAL"
    : new Date(g.date).toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/Chicago",
        timeZoneName: "short",
      });
  const margin = g.isFinal ? Math.abs((g.homeScore ?? 0) - (g.awayScore ?? 0)) : 0;

  return (
    <Link
      to={`/games/${g.id}`}
      className="lfg-game-card"
      style={
        {
          // Custom CSS vars consumed by lfg-game-card hover styles in
          // index.html — lets each card glow with its winning team's color.
          ["--away-color"]: awayColor,
          ["--home-color"]: homeColor,
          ["--accent-edge"]: g.isFinal ? (homeWon ? homeColor : awayColor) : "var(--accent)",
        } as React.CSSProperties
      }
    >
      {/* Top-edge gradient */}
      <span className="lfg-game-card-edge" aria-hidden />

      {/* Status badge */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 14,
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "3px 9px",
            borderRadius: 999,
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: 1,
            textTransform: "uppercase",
            color: g.isFinal ? "var(--text-secondary)" : "var(--accent)",
            background: g.isFinal
              ? "var(--bg-elevated)"
              : "color-mix(in srgb, var(--accent) 14%, transparent)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          {!g.isFinal && (
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                background: "var(--accent)",
                boxShadow: "0 0 8px var(--accent-glow)",
              }}
            />
          )}
          {finalLabel}
        </span>
        {g.hasAnalysis && (
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: 0.8,
              textTransform: "uppercase",
              color: "var(--text-muted)",
            }}
            title="Model analysis available"
          >
            ⟡ analysis ready
          </span>
        )}
      </div>

      {/* Teams */}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <TeamRow
          abbreviation={g.awayTeam.abbreviation}
          name={g.awayTeam.name}
          score={g.awayScore}
          color={awayColor}
          isFinal={g.isFinal}
          isWinner={awayWon}
          isLoser={g.isFinal && !awayWon}
          marker="@"
        />
        <TeamRow
          abbreviation={g.homeTeam.abbreviation}
          name={g.homeTeam.name}
          score={g.homeScore}
          color={homeColor}
          isFinal={g.isFinal}
          isWinner={homeWon}
          isLoser={g.isFinal && !homeWon}
          marker="vs"
        />
      </div>

      {/* Final-margin chip (only for finished games) */}
      {g.isFinal && (
        <div
          style={{
            marginTop: 12,
            paddingTop: 10,
            borderTop: "1px dashed var(--border-subtle)",
            fontSize: 12,
            color: "var(--text-secondary)",
          }}
        >
          {homeWon ? g.homeTeam.abbreviation : g.awayTeam.abbreviation}{" "}
          <strong style={{ color: "var(--text-primary)" }}>
            won by {margin}
          </strong>
        </div>
      )}

      {/* Analysis preview */}
      {g.hasAnalysis && g.summaryPreview && !g.isFinal && (
        <div
          style={{
            marginTop: 12,
            paddingTop: 10,
            borderTop: "1px dashed var(--border-subtle)",
            fontSize: 12.5,
            color: "var(--text-secondary)",
            lineHeight: 1.5,
            display: "-webkit-box",
            WebkitLineClamp: 3,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {g.summaryPreview}…
        </div>
      )}
    </Link>
  );
}

function TeamRow({
  abbreviation,
  name,
  score,
  color,
  isFinal,
  isWinner,
  isLoser,
  marker,
}: {
  abbreviation: string;
  name: string;
  score: number | null;
  color: string;
  isFinal: boolean;
  isWinner: boolean;
  isLoser: boolean;
  marker: string;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "20px auto 1fr auto",
        alignItems: "center",
        gap: 10,
        opacity: isLoser ? 0.55 : 1,
      }}
    >
      <span
        style={{
          fontSize: 10,
          color: "var(--text-muted)",
          textTransform: "uppercase",
          letterSpacing: 0.8,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          width: 4,
          height: 28,
          background: color,
          borderRadius: 4,
          boxShadow: `0 0 12px color-mix(in srgb, ${color} 60%, transparent)`,
        }}
        aria-hidden
      />
      <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
        <span
          style={{
            fontWeight: 800,
            fontSize: 18,
            letterSpacing: "-0.01em",
            color: "var(--text-primary)",
          }}
        >
          {abbreviation}
        </span>
        <span
          style={{
            fontSize: 11,
            color: "var(--text-muted)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {name}
        </span>
      </span>
      <span
        style={{
          fontVariantNumeric: "tabular-nums",
          fontWeight: 700,
          fontSize: 22,
          color: isWinner
            ? color
            : isFinal
              ? "var(--text-secondary)"
              : "var(--text-muted)",
          textShadow: isWinner ? `0 0 18px color-mix(in srgb, ${color} 45%, transparent)` : undefined,
        }}
      >
        {isFinal ? score : "—"}
      </span>
    </div>
  );
}

export function GameMatchupPage() {
  const { id } = useParams<{ id: string }>();
  // Track once per game-id mount. id-keyed so navigating between
  // games re-fires the event but a re-render with the same id doesn't.
  useEffect(() => {
    if (id) track("pick_viewed", { gameId: id });
  }, [id]);
  const [data, setData] = useState<MatchupFullResponse["data"] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [tendencyView, setTendencyView] = useState<"offense" | "defense">("offense");
  // Pre-fetched data for the two child components below — kicked off in
  // parallel with the matchup payload so the user doesn't wait for three
  // sequential round trips on this page (matchup → lines → calibration).
  const [linesData, setLinesData] = useState<GameLines | null>(null);
  const [linesLoading, setLinesLoading] = useState(true);
  const [linesErr, setLinesErr] = useState<string | null>(null);
  const [calData, setCalData] = useState<CalibrationSummary | null>(null);
  // Pull active theme so we can pass it to deriveHeaderStats — it
  // uses readableTeamColor() to ensure team-brand text (BKN, SAS,
  // MIN navy) stays legible against dark surfaces. Without theme
  // routed through, dark-team colors render as raw hex against a
  // dark background and become invisible.
  const { theme } = useTheme();
  // Admin-only gate for the Self-calibration panel below. End users
  // shouldn't see the operator-facing model accuracy / drift panel —
  // it's diagnostic info that lives in the Admin tab. May 2026
  // request: hide the "Self-calibration active" indicator from
  // regular users so the matchup page stays clean.
  const isAdmin = useIsAdmin();

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    setLinesLoading(true);
    // Fire all three fetches in parallel rather than waterfalling
    // (matchup → child mounts → lines, calibration). Each result is
    // routed into independent state so a slow /lines doesn't gate
    // the headline matchup paint, and a calibration failure is
    // silently dropped (it was already best-effort before).
    void Promise.all([
      fetchGameMatchup(id)
        .then((r) => setData(r.data))
        .catch((e) => setErr((e as Error).message))
        .finally(() => setLoading(false)),
      fetchGameLines(id)
        .then((r) => setLinesData(r.data))
        .catch((e) => setLinesErr((e as Error).message))
        .finally(() => setLinesLoading(false)),
      fetchCalibration()
        .then((r) => setCalData(r.data))
        .catch(() => undefined),
    ]);
  }, [id]);

  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const [refreshFlash, setRefreshFlash] = useState<string | null>(null);

  // onRefresh() previously powered the GameMatchupPage Regenerate
  // button. Removed in May 2026 — auto-revalidation via the client-
  // side cache + scheduler-driven server-side refreshes covers every
  // legitimate "should auto-update" case. Kept setters in scope for
  // future re-introduction without re-threading state.
  void setLastRefreshedAt;
  void setRefreshFlash;

  const headerStats = data ? deriveHeaderStats(data, theme) : null;

  const matchupTitle = data?.game
    ? `${data.game.awayTeam.abbreviation} @ ${data.game.homeTeam.abbreviation} matchup`
    : "Matchup";

  return (
    <div
      style={{
        maxWidth: 1040,
        margin: "0 auto",
        padding: "8px 0 80px",
      }}
      aria-busy={loading}
    >
      <DocumentHead
        title={matchupTitle}
        description={
          data?.game
            ? `Model analysis for ${data.game.awayTeam.name} at ${data.game.homeTeam.name} — projected score, key matchups, and prop tendencies.`
            : undefined
        }
        canonical={id ? `/games/${id}` : undefined}
      />
      {/* Back to /upcoming, NOT to / (landing page).
          Audit (May 2026) found this used to=`/` which dumped
          authed users on the marketing landing whenever they
          backed out of a matchup. The landing page is intended
          for signed-out visitors only — once a user is inside
          the app shell, all in-app navigation should stay there.
          /upcoming is the canonical "games list" route. */}
      <Link
        to="/upcoming"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          color: "var(--text-muted)",
          textDecoration: "none",
          fontSize: 13,
          marginBottom: 16,
        }}
      >
        ← All games
      </Link>

      {loading && !data && (
        <>
          <LoadingHero />
          <MatchupDetailSkeleton />
        </>
      )}
      {err && (
        <div className="lfg-error-banner" role="alert">
          {err}
        </div>
      )}

      {data && (
        <>
          <MatchupHero
            data={data}
            lastRefreshedAt={lastRefreshedAt}
            refreshFlash={refreshFlash}
          />
          {headerStats && <StatsRow stats={headerStats} data={data} />}

          {/* Self-calibration / model-accuracy panel. Admin-only —
              regular users don't need to see the operator's diagnostic
              copy ("Self-calibration active", base correction, context
              slopes). The same data is surfaced in the Admin tab's
              Line Source Health + prop-accuracy panels. */}
          {isAdmin && <ModelAccuracyPanel injectedCal={calData} />}

          <SectionTitle label="Compare to Sportsbook Lines" />
          <SportsbookCompare
            data={data}
            headerStats={headerStats}
            injectedLines={linesData}
            injectedLinesLoading={linesLoading}
            injectedLinesErr={linesErr}
          />

          <SectionTitle label="Analysis" />
          <section style={panelStyle()}>
            <SummarySections markdown={data.summary} />
          </section>

          <SectionTitle label="Shot Tendencies">
            <Segmented
              value={tendencyView}
              onChange={(v) => setTendencyView(v)}
              options={[
                { value: "offense", label: "Offense" },
                { value: "defense", label: "Defense" },
              ]}
            />
          </SectionTitle>
          <section
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
              gap: 14,
            }}
          >
            <TendencyCard
              teamLabel={data.game?.homeTeam.name ?? "Home"}
              teamAbbrev={data.game?.homeTeam.abbreviation}
              kind={tendencyView}
              rows={
                tendencyView === "offense"
                  ? data.homeOffenseTendencies
                  : data.homeDefenseTendencies
              }
            />
            <TendencyCard
              teamLabel={data.game?.awayTeam.name ?? "Away"}
              teamAbbrev={data.game?.awayTeam.abbreviation}
              kind={tendencyView}
              rows={
                tendencyView === "offense"
                  ? data.awayOffenseTendencies
                  : data.awayDefenseTendencies
              }
            />
          </section>

          {data.injuryAdjustedNotes && (
            <>
              <SectionTitle label="Injury Report" />
              <InjuryPanel text={data.injuryAdjustedNotes} />
            </>
          )}

          <div
            style={{
              display: "flex",
              gap: 12,
              justifyContent: "flex-end",
              color: "var(--text-muted)",
              fontSize: 12,
              marginTop: 24,
              paddingTop: 14,
              borderTop: "1px solid var(--border-subtle)",
              flexWrap: "wrap",
            }}
          >
            <span>
              Mismatch score · home{" "}
              <strong style={{ color: "var(--text-primary)" }}>
                {data.homeMismatchScore.toFixed(2)}
              </strong>
            </span>
            <span aria-hidden style={{ opacity: 0.4 }}>·</span>
            <span>
              away{" "}
              <strong style={{ color: "var(--text-primary)" }}>
                {data.awayMismatchScore.toFixed(2)}
              </strong>
            </span>
          </div>
        </>
      )}
    </div>
  );
}

const panelStyle = (): React.CSSProperties => ({
  background: "var(--bg-elevated)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 14,
  padding: "22px 26px",
  color: "var(--text-primary)",
  backdropFilter: "blur(14px)",
  WebkitBackdropFilter: "blur(14px)",
});

function SectionTitle({ label, children }: { label: string; children?: React.ReactNode }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        margin: "28px 4px 12px",
      }}
    >
      <h2
        style={{
          margin: 0,
          color: "var(--text-primary)",
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: 1.8,
          textTransform: "uppercase",
        }}
      >
        {label}
      </h2>
      {children}
    </div>
  );
}

function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  label?: string;
}) {
  return (
    <div
      role="group"
      aria-label={label ?? "Toggle"}
      style={{
        display: "inline-flex",
        background: "var(--surface-2)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 8,
        padding: 3,
      }}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            type="button"
            key={o.value}
            onClick={() => onChange(o.value)}
            aria-pressed={active}
            style={{
              background: active ? "var(--accent)" : "transparent",
              color: active ? "var(--bg-base)" : "var(--text-secondary)",
              border: 0,
              padding: "5px 12px",
              borderRadius: 6,
              cursor: "pointer",
              fontSize: 12,
              fontWeight: 600,
              letterSpacing: 0.2,
              transition: "all 120ms ease",
              fontFamily: "inherit",
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ---- Hero (teams + date + score or tip + favored) -----------------------
// May 2026: `loading` and `onRefresh` props removed alongside the
// Regenerate button. Auto-refresh handled by client-side cache.
function MatchupHero({
  data,
  lastRefreshedAt,
  refreshFlash,
}: {
  data: MatchupFullResponse["data"];
  lastRefreshedAt: number | null;
  refreshFlash: string | null;
}) {
  const g = data.game;
  const dateLabel = g
    ? new Date(g.date).toLocaleString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
        timeZoneName: "short",
      })
    : "";
  const homeAbbr = g?.homeTeam.abbreviation ?? "HOME";
  const awayAbbr = g?.awayTeam.abbreviation ?? "AWAY";
  const homeColor = teamColor(homeAbbr);
  const awayColor = teamColor(awayAbbr);
  const awayWon = g?.isFinal && (g.awayScore ?? 0) > (g.homeScore ?? 0);
  const homeWon = g?.isFinal && (g.homeScore ?? 0) > (g.awayScore ?? 0);

  return (
    <div
      style={{
        background: "var(--bg-elevated)",
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
        borderRadius: 16,
        padding: "24px 28px",
        boxShadow: "var(--shadow-card)",
        color: "var(--text-primary)",
        marginBottom: 18,
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 16,
          fontSize: 12,
          color: "var(--text-muted)",
          letterSpacing: 0.3,
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <span>{dateLabel}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {/* May 2026: removed user-facing Regenerate button. Reasoning:
              post-tipoff a manual regenerate could blank captured book
              lines on player props (live Underdog fetch is intentionally
              skipped after tip — see sportsbookLines.ts:1303). The
              client-side cache (api.ts) already does stale-while-
              revalidate at 5-min TTL for /matchup endpoints, and the
              server-side scheduler refreshes pre-tip games on a
              periodic tick + on injury-report changes (games.ts:324).
              That covers every legitimate "should auto-update" case.
              The "Updated X ago" indicator stays so users know freshness. */}
          {refreshFlash && (
            <span
              className="lfg-pill lfg-pill--success"
              role="status"
              aria-live="polite"
            >
              ✓ {refreshFlash}
            </span>
          )}
          {lastRefreshedAt && !refreshFlash && (
            <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
              Updated {timeAgoShort(lastRefreshedAt)}
            </span>
          )}
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr auto 1fr",
          alignItems: "center",
          gap: 16,
        }}
      >
        <TeamBlock
          abbr={awayAbbr}
          name={g?.awayTeam.name ?? "Away"}
          color={awayColor}
          align="right"
          dim={!!g?.isFinal && !awayWon}
          score={g?.isFinal ? g.awayScore : null}
        />
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 4,
          }}
        >
          {g?.isFinal ? (
            <div
              style={{
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: 2,
                color: "var(--text-muted)",
                textTransform: "uppercase",
              }}
            >
              Final
            </div>
          ) : (
            <div
              style={{
                fontSize: 22,
                fontWeight: 300,
                color: "var(--text-muted)",
              }}
            >
              @
            </div>
          )}
        </div>
        <TeamBlock
          abbr={homeAbbr}
          name={g?.homeTeam.name ?? "Home"}
          color={homeColor}
          align="left"
          dim={!!g?.isFinal && !homeWon}
          score={g?.isFinal ? g.homeScore : null}
        />
      </div>
    </div>
  );
}

function TeamBlock({
  abbr,
  name,
  color,
  align,
  dim,
  score,
}: {
  abbr: string;
  name: string;
  color: string;
  align: "left" | "right";
  dim: boolean;
  score: number | null | undefined;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "flex-start",
        opacity: dim ? 0.5 : 1,
      }}
    >
      <div
        style={{
          fontSize: 36,
          fontWeight: 800,
          letterSpacing: -1,
          color,
          textShadow: `0 2px 18px color-mix(in srgb, ${color} 35%, transparent)`,
          lineHeight: 1,
        }}
      >
        {abbr}
      </div>
      <div
        style={{
          color: "var(--text-secondary)",
          fontSize: 13,
          marginTop: 4,
          fontWeight: 500,
        }}
      >
        {name}
      </div>
      {score != null && (
        <div
          style={{
            color: "var(--text-primary)",
            fontSize: 28,
            fontWeight: 700,
            marginTop: 4,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {score}
        </div>
      )}
    </div>
  );
}

// ---- Quick-stats row ------------------------------------------------------
interface HeaderStats {
  favored: { name: string; abbr: string; winProbPct: number | null; color: string } | null;
  marginRange: { low: number; high: number } | null;
  totalRange: { low: number; high: number } | null;
  totalVsAvg: number | null; // pos → higher than NBA avg (226)
}

function deriveHeaderStats(
  data: MatchupFullResponse["data"],
  theme: "light" | "dark",
): HeaderStats {
  if (data.modelProjection && data.game) {
    const favTeam =
      data.modelProjection.favoredTeam === "home" ? data.game.homeTeam : data.game.awayTeam;
    const totalMid =
      (data.modelProjection.totalRange.low + data.modelProjection.totalRange.high) / 2;
    return {
      favored: {
        name: favTeam.name,
        abbr: favTeam.abbreviation,
        winProbPct: Math.round(data.modelProjection.favoriteWinProb * 100),
        // Use readableTeamColor so dark-mode text on dark team
        // brands (BKN black, SAS silver/black, MIN navy) stays
        // legible. The function falls back to the raw brand color
        // when contrast is already sufficient.
        color: readableTeamColor(favTeam.abbreviation, theme),
      },
      marginRange: data.modelProjection.marginRange,
      totalRange: data.modelProjection.totalRange,
      totalVsAvg: totalMid - 226,
    };
  }
  // Pull projection numbers out of the generated summary's "Bottom Line"
  // section. The template emits predictable phrasing ("model favors X by A-B
  // points (N% win probability ...) with a projected total in the C-D range").
  const summary = data.summary;
  const g = data.game;
  const bottomMatch = summary.match(/##\s+Bottom Line\s*\n([\s\S]*?)(?=\n##|$)/i);
  const bottom = bottomMatch?.[1] ?? "";
  const favMatch = bottom.match(/favors\s+\*?\*?([^*\n]+?)\*?\*?\s+by\s+(\d+)-(\d+)\s+points/i);
  const winProbMatch = bottom.match(/(\d+)%\s+win probability/i);
  const totalMatch = bottom.match(/total\s+in\s+the\s+(\d+)-(\d+)\s+range/i);
  // The OLD template phrased win probability "for HomeName" (so the % was
  // always the home-team probability, which is wrong when the favorite is
  // the away side). The NEW template just says "X% win probability" with no
  // team — that means it's already the favorite's probability. Detect which
  // format we're parsing so we can invert correctly only when needed.
  const isOldFormat = /win probability\s+for\s/i.test(bottom);

  let favored: HeaderStats["favored"] = null;
  if (favMatch && g) {
    const favName = favMatch[1].trim();
    const favTeam =
      favName === g.homeTeam.name
        ? g.homeTeam
        : favName === g.awayTeam.name
        ? g.awayTeam
        : null;
    // Old-format summaries quote win probability *for the home team*; new
    // format gives it for the favorite directly. Either way, end at a
    // favorite-team probability that's always > 50% (since "favored" implies
    // > 50% to win).
    const parsedPct = winProbMatch ? parseInt(winProbMatch[1], 10) : null;
    const isHomeFavored = favTeam ? favTeam.abbreviation === g.homeTeam.abbreviation : null;
    let favWinProb: number | null = null;
    if (parsedPct != null) {
      if (isOldFormat && isHomeFavored === false) {
        favWinProb = 100 - parsedPct; // old format home-prob → invert to fav-prob
      } else if (isOldFormat) {
        favWinProb = parsedPct;
      } else {
        favWinProb = parsedPct; // new format: already favorite's prob
      }
      // Final safety net: a "favored" team always has >50% to win.
      if (favWinProb < 50) favWinProb = 100 - favWinProb;
    }
    if (favTeam) {
      favored = {
        name: favTeam.name,
        abbr: favTeam.abbreviation,
        winProbPct: favWinProb,
        // Use readableTeamColor so dark-mode text on dark team
        // brands (BKN black, SAS silver/black, MIN navy) stays
        // legible. The function falls back to the raw brand color
        // when contrast is already sufficient.
        color: readableTeamColor(favTeam.abbreviation, theme),
      };
    } else {
      favored = {
        name: favName,
        abbr: favName.slice(0, 3).toUpperCase(),
        winProbPct: favWinProb,
        color: "var(--text-muted)",
      };
    }
  }

  const marginRange = favMatch
    ? { low: parseInt(favMatch[2], 10), high: parseInt(favMatch[3], 10) }
    : null;
  const totalRange = totalMatch
    ? { low: parseInt(totalMatch[1], 10), high: parseInt(totalMatch[2], 10) }
    : null;
  const totalMid = totalRange ? (totalRange.low + totalRange.high) / 2 : null;
  const totalVsAvg = totalMid != null ? totalMid - 226 : null;

  return { favored, marginRange, totalRange, totalVsAvg };
}

function StatsRow({ stats, data }: { stats: HeaderStats; data: MatchupFullResponse["data"] }) {
  const cards: {
    label: string;
    info?: string; // tooltip on hover
    value: React.ReactNode;
    sub?: React.ReactNode;
    accent?: string;
  }[] = [];

  if (stats.favored) {
    cards.push({
      label: "Favored",
      info: "Team the model gives >50% probability to win this game.",
      value: (
        <span style={{ color: stats.favored.color, fontWeight: 800 }}>
          {stats.favored.abbr}
        </span>
      ),
      sub:
        stats.favored.winProbPct != null
          ? `${stats.favored.winProbPct}% win prob`
          : stats.favored.name,
      accent: stats.favored.color,
    });
  }

  // Replace the "Projected margin X–Y" tile with an actual predicted final
  // score for both teams. Reading "ATL 117, NYK 113" is much more direct
  // than "ATL by 4-6, total 226-234" — readers don't have to do math.
  if (stats.totalRange && stats.marginRange && stats.favored && data.game) {
    const totalMid = (stats.totalRange.low + stats.totalRange.high) / 2;
    const marginMid = (stats.marginRange.low + stats.marginRange.high) / 2;
    const favScore = Math.round((totalMid + marginMid) / 2);
    const dogScore = Math.round((totalMid - marginMid) / 2);
    // Derive the sub-line from the actual displayed scores so the two
    // numbers always agree. Rounding favScore and dogScore independently
    // can shift the visible delta by 1 vs. round(marginMid) — e.g. a
    // model margin of ~1.5 over an odd total would render as 112-111
    // (1 point apart) while round(1.5) gives "by ~2", confusing the
    // reader. We trust the on-card numbers and report the gap they show.
    const favAbbr = stats.favored.abbr;
    const dogAbbr =
      data.game.homeTeam.abbreviation === favAbbr
        ? data.game.awayTeam.abbreviation
        : data.game.homeTeam.abbreviation;
    const dogColor = teamColor(dogAbbr);
    const displayedMargin = favScore - dogScore;
    const subLine =
      displayedMargin <= 0
        ? "Toss-up"
        : `${favAbbr} by ${displayedMargin}`;
    cards.push({
      label: "Predicted score",
      info: `Model's expected final score, derived from the projected total (${stats.totalRange.low}-${stats.totalRange.high}) and margin (${stats.marginRange.low}-${stats.marginRange.high}).`,
      value: (
        <span style={{ display: "inline-flex", alignItems: "baseline", gap: 8 }}>
          <span style={{ color: stats.favored.color, fontWeight: 800 }}>
            {favAbbr} {favScore}
          </span>
          <span style={{ color: "var(--text-muted)", fontWeight: 500, fontSize: 18 }}>·</span>
          <span style={{ color: dogColor, fontWeight: 800 }}>
            {dogAbbr} {dogScore}
          </span>
        </span>
      ),
      sub: subLine,
      accent: "var(--accent-soft)",
    });
  } else if (stats.marginRange) {
    // Specific point estimate (midpoint of the model's Monte Carlo
    // band) rather than a range. The full low–high band is still
    // available on the hover tooltip for users who want to see the
    // model's uncertainty. Cleaner read against book lines.
    const marginMid = (stats.marginRange.low + stats.marginRange.high) / 2;
    cards.push({
      label: "Projected margin",
      info: `How many points the favorite is expected to win by. Model band: ${stats.marginRange.low}–${stats.marginRange.high} points.`,
      value: `${marginMid.toFixed(1)}`,
      sub: "points",
      accent: "var(--accent-soft)",
    });
  }

  if (stats.totalRange) {
    const vsAvg = stats.totalVsAvg;
    const sub =
      vsAvg == null
        ? "points"
        : vsAvg > 2
        ? `+${vsAvg.toFixed(0)} vs NBA avg`
        : vsAvg < -2
        ? `${vsAvg.toFixed(0)} vs NBA avg`
        : "near NBA avg";
    const totalMid = (stats.totalRange.low + stats.totalRange.high) / 2;
    cards.push({
      label: "Projected total",
      info: `Combined points scored by both teams the model expects. Model band: ${stats.totalRange.low}–${stats.totalRange.high}. NBA league average is ~226.`,
      value: `${totalMid.toFixed(1)}`,
      sub,
      accent: "var(--info)",
    });
  }

  if (cards.length === 0) return null;

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(auto-fit, minmax(200px, 1fr))`,
        gap: 12,
        marginBottom: 10,
      }}
    >
      {cards.map((c) => (
        <div
          key={c.label}
          style={{
            position: "relative",
            background: "var(--bg-elevated)",
            borderRadius: 14,
            padding: "14px 16px",
            border: "1px solid var(--border-subtle)",
            backdropFilter: "blur(14px)",
            WebkitBackdropFilter: "blur(14px)",
            overflow: "hidden",
          }}
        >
          <span
            aria-hidden
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: 3,
              background: c.accent ?? "var(--text-muted)",
              opacity: 0.85,
            }}
          />
          <span
            aria-hidden
            style={{
              position: "absolute",
              top: -50,
              right: -50,
              width: 160,
              height: 160,
              background: `radial-gradient(circle, color-mix(in srgb, ${c.accent ?? "#64748b"} 18%, transparent) 0%, transparent 65%)`,
              pointerEvents: "none",
            }}
          />
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: 1.3,
              textTransform: "uppercase",
              color: "var(--text-secondary)",
              marginBottom: 6,
            }}
          >
            {c.label}
            {c.info && <InfoDot text={c.info} />}
          </div>
          <div
            style={{
              fontSize: 22,
              fontWeight: 700,
              color: "var(--text-primary)",
              letterSpacing: -0.4,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {c.value}
          </div>
          {c.sub && (
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{c.sub}</div>
          )}
        </div>
      ))}
    </div>
  );
}

// Small ⓘ glyph that shows a helpful description on hover. Uses native
// title attribute so it works without any popover library; the styling
// matches the dim pill aesthetic of the surrounding cards.
function InfoDot({ text }: { text: string }) {
  return (
    <span
      title={text}
      tabIndex={0}
      aria-label={text}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 14,
        height: 14,
        borderRadius: "50%",
        border: "1px solid var(--border-strong)",
        color: "var(--text-muted)",
        fontSize: 9,
        fontWeight: 700,
        cursor: "help",
        textTransform: "none",
        letterSpacing: 0,
      }}
    >
      i
    </span>
  );
}

function LoadingHero() {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
      aria-hidden
    >
      <div className="lfg-skeleton" style={{ height: 160, borderRadius: 16 }} />
      <div className="lfg-skeleton" style={{ height: 76, borderRadius: 14 }} />
      <div className="lfg-skeleton" style={{ height: 220, borderRadius: 14 }} />
    </div>
  );
}

// Fuller skeleton for the matchup page — mirrors the structure of the
// loaded view (hero + stats row + accuracy card + sportsbook compare +
// analysis + tendencies) so users see the page shape immediately while
// the parallel /matchup, /lines and /calibration fetches resolve.
// Renders alongside <LoadingHero/> on the matchup detail page; not used
// for the upcoming-games list (those rows have their own slim skeleton).
function MatchupDetailSkeleton() {
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 18, marginTop: 18 }}
      aria-hidden
    >
      <div
        className="lfg-skeleton"
        style={{ height: 64, borderRadius: 12 }}
        title="model accuracy"
      />
      <div
        className="lfg-skeleton"
        style={{ height: 18, width: 220, borderRadius: 6 }}
      />
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          gap: 12,
        }}
      >
        <div className="lfg-skeleton" style={{ height: 120, borderRadius: 12 }} />
        <div className="lfg-skeleton" style={{ height: 120, borderRadius: 12 }} />
        <div className="lfg-skeleton" style={{ height: 120, borderRadius: 12 }} />
      </div>
      <div
        className="lfg-skeleton"
        style={{ height: 18, width: 160, borderRadius: 6 }}
      />
      <div className="lfg-skeleton" style={{ height: 200, borderRadius: 14 }} />
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
          gap: 14,
        }}
      >
        <div className="lfg-skeleton" style={{ height: 180, borderRadius: 14 }} />
        <div className="lfg-skeleton" style={{ height: 180, borderRadius: 14 }} />
      </div>
    </div>
  );
}

// Self-calibration accuracy panel. Shows how the model has been performing
// on past predictions and what bias correction is currently active. Hidden
// until we have enough reconciled games to be meaningful.
//
// `injectedCal` lets a parent that already fetched /games/calibration in
// parallel with the matchup hand the data down, so this panel doesn't
// trigger a sequential round-trip. When omitted, the panel falls back to
// fetching itself on mount (preserves usage from contexts that don't
// have a pre-fetched value handy).
function ModelAccuracyPanel({ injectedCal }: { injectedCal?: CalibrationSummary | null } = {}) {
  const [cal, setCal] = useState<CalibrationSummary | null>(injectedCal ?? null);
  useEffect(() => {
    if (injectedCal !== undefined) {
      setCal(injectedCal);
      return;
    }
    fetchCalibration()
      .then((r) => setCal(r.data))
      .catch(() => undefined);
  }, [injectedCal]);

  if (!cal) return null;
  if (cal.reconciledCount === 0) {
    // Cold start — no reconciled games yet. Show a soft hint so the user
    // knows the system is "learning" but can't show stats yet.
    return (
      <div
        style={{
          background: "var(--surface-alt)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 12,
          padding: "10px 14px",
          marginTop: 14,
          color: "var(--text-secondary)",
          fontSize: 12,
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <span style={{ fontWeight: 700, color: "var(--text-primary)" }}>Self-calibration:</span>
        <span>
          No reconciled games yet — the model will start adjusting after the
          first ~10 games complete.
        </span>
      </div>
    );
  }

  const winPct = (cal.rollingWinPct * 100).toFixed(0);
  const isCalibrationActive =
    Math.abs(cal.totalOffsetActive) > 0.1 ||
    Math.abs(cal.marginScaleActive - 1) > 0.05 ||
    cal.winProbBlendActive > 0.01;

  return (
    <div
      style={{
        background: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 12,
        padding: "12px 16px",
        marginTop: 14,
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8, flexWrap: "wrap" }}>
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: 1.5,
            textTransform: "uppercase",
            color: "var(--success)",
          }}
        >
          ● Self-calibration active
        </span>
        <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
          based on last {cal.reconciledCount} reconciled games
        </span>
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
          gap: 12,
          color: "var(--text-primary)",
        }}
      >
        <AccuracyCell
          label="Picks correct"
          info="Percentage of moneyline picks the model got right over recent reconciled games. Coin flip baseline is 50% — anything meaningfully above that is genuine signal."
          value={`${winPct}%`}
          sub={cal.rollingWinPct >= 0.55 ? "above coin flip" : "near coin flip"}
        />
        <AccuracyCell
          label="Total MAE"
          info="Mean Absolute Error on the projected total (combined points scored). On average the model's predicted total is this many points off from actual. Lower is better — under 8 is sharp, over 12 is loose."
          value={`${cal.rollingTotalMae.toFixed(1)} pts`}
          sub={cal.rollingTotalMae < 8 ? "tight" : cal.rollingTotalMae < 12 ? "ok" : "loose"}
        />
        <AccuracyCell
          label="Margin MAE"
          info="Mean Absolute Error on the projected home margin. On average the predicted winning margin is this far off from the actual final margin. Lower is better — under 7 is sharp, over 10 is loose."
          value={`${cal.rollingMarginMae.toFixed(1)} pts`}
          sub={cal.rollingMarginMae < 7 ? "tight" : cal.rollingMarginMae < 10 ? "ok" : "loose"}
        />
        <AccuracyCell
          label="Brier"
          info="Brier score on the moneyline win probability. Measures how well-calibrated the probabilities are — 0 is perfect, 0.25 is a coin-flip baseline. Lower is better."
          value={cal.rollingBrier.toFixed(3)}
          sub={
            cal.rollingBrier < 0.2
              ? "well-calibrated"
              : cal.rollingBrier < 0.25
              ? "ok"
              : "miscalibrated"
          }
        />
      </div>
      {isCalibrationActive && (
        <div
          style={{
            marginTop: 10,
            paddingTop: 10,
            borderTop: "1px solid var(--border-subtle)",
            fontSize: 11.5,
            color: "var(--text-secondary)",
            lineHeight: 1.5,
          }}
        >
          <div style={{ marginBottom: 6 }}>
            <span style={{ fontWeight: 700, color: "var(--text-primary)" }}>Base correction:</span>{" "}
            {Math.abs(cal.totalOffsetActive) > 0.1 && (
              <>
                total {cal.totalOffsetActive >= 0 ? "−" : "+"}
                {Math.abs(cal.totalOffsetActive).toFixed(1)} pts
                {" · "}
              </>
            )}
            {Math.abs(cal.marginScaleActive - 1) > 0.05 && (
              <>
                margin ×{cal.marginScaleActive.toFixed(2)}
                {" · "}
              </>
            )}
            {cal.winProbBlendActive > 0.01 && (
              <>
                win-prob blended {Math.round(cal.winProbBlendActive * 100)}% toward 50/50
              </>
            )}
          </div>
          {cal.contextSlopes &&
            (() => {
              // Build a list of "active" context coefficients — show only
              // the ones that have actually fit a non-zero slope. This is
              // what makes per-game corrections vary instead of being a
              // single scalar. Each line reads "X feature: Y pts/unit".
              const slopes = cal.contextSlopes;
              const samples = cal.contextSamples;
              const activeRows: Array<{
                label: string;
                tot: number;
                marg: number;
                n: number;
                unit: string;
              }> = [];
              const push = (
                label: string,
                tot: number,
                marg: number,
                n: number,
                unit: string,
              ) => {
                if (Math.abs(tot) > 0.01 || Math.abs(marg) > 0.01) {
                  activeRows.push({ label, tot, marg, n, unit });
                }
              };
              push("Pace", slopes.paceTotal, slopes.paceMargin, samples?.pace ?? 0, "pace pt");
              push("B2B", slopes.b2bTotal, slopes.b2bMargin, samples?.b2b ?? 0, "if B2B");
              push(
                "Off rating",
                slopes.offRatingTotal,
                slopes.offRatingMargin,
                samples?.offRating ?? 0,
                "rating pt",
              );
              push(
                "Def rating",
                slopes.defRatingTotal,
                slopes.defRatingMargin,
                samples?.defRating ?? 0,
                "rating pt",
              );
              push(
                "Star out",
                slopes.starOutTotal,
                slopes.starOutMargin,
                samples?.starOut ?? 0,
                "ELO drained",
              );
              push(
                "Rest diff",
                slopes.restDiffTotal,
                slopes.restDiffMargin,
                samples?.restDiff ?? 0,
                "day",
              );
              push("H2H total", slopes.h2hTotal, slopes.h2hMargin, samples?.h2h ?? 0, "H2H pt");
              push(
                "Recent form",
                slopes.formDiffTotal,
                slopes.formDiffMargin,
                samples?.formDiff ?? 0,
                "W% diff",
              );
              if (activeRows.length === 0) return null;
              return (
                <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                  <span style={{ color: "var(--text-secondary)" }}>Per-game context (active):</span>{" "}
                  {activeRows.map((r, i) => (
                    <span key={r.label}>
                      <strong style={{ color: "var(--text-primary)" }}>{r.label}</strong>{" "}
                      {r.tot !== 0 && (
                        <>
                          T {r.tot >= 0 ? "+" : ""}
                          {r.tot.toFixed(2)}/{r.unit}
                        </>
                      )}
                      {r.tot !== 0 && r.marg !== 0 && " "}
                      {r.marg !== 0 && (
                        <>
                          M {r.marg >= 0 ? "+" : ""}
                          {r.marg.toFixed(2)}
                        </>
                      )}{" "}
                      <span style={{ opacity: 0.6 }}>(n={r.n})</span>
                      {i < activeRows.length - 1 ? " · " : ""}
                    </span>
                  ))}
                </div>
              );
            })()}
        </div>
      )}
    </div>
  );
}

function AccuracyCell({
  label,
  info,
  value,
  sub,
}: {
  label: string;
  info?: string;
  value: string;
  sub?: string;
}) {
  return (
    <div>
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: 1.2,
          textTransform: "uppercase",
          color: "var(--text-secondary)",
          marginBottom: 4,
        }}
      >
        {label}
        {info && <InfoDot text={info} />}
      </div>
      <div
        style={{
          fontSize: 18,
          fontWeight: 700,
          fontVariantNumeric: "tabular-nums",
          color: "var(--text-primary)",
        }}
      >
        {value}
      </div>
      {sub && (
        <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginTop: 2 }}>{sub}</div>
      )}
    </div>
  );
}

// Parses a single line of inline markdown (bold: **text**, italic: *text*) and
// returns an array of React nodes. Kept intentionally small — our server-side
// template only emits these two markers. No deps, no HTML sanitizer needed
// since we never inject raw HTML, only string literals inside JSX.
function renderInline(text: string, keyPrefix = "i"): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  // Match **bold** first (greedy, non-overlapping), then *italic* in a second pass.
  // We tokenize in one scan using an alternating regex to keep ordering right.
  const token = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = token.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const raw = m[0];
    if (raw.startsWith("**")) {
      out.push(<strong key={`${keyPrefix}-${k++}`} style={{ fontWeight: 700, color: "var(--text-primary)" }}>{raw.slice(2, -2)}</strong>);
    } else {
      out.push(<em key={`${keyPrefix}-${k++}`}>{raw.slice(1, -1)}</em>);
    }
    last = m.index + raw.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// Splits the generated markdown into paragraphs (blank-line separated) and
// renders each one with inline markdown. Preserves meaningful line breaks
// inside a paragraph with <br />.
function renderProse(body: string): React.ReactNode {
  const paragraphs = body
    // Strip stray heading markers so escaped/lowercase "##bottom line"
    // never renders as literal text. Also drop bare "###" subsections.
    .replace(/^#{2,4}\s*[^\n]*$/gm, "")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return (
    <>
      {paragraphs.map((p, pi) => {
        const lines = p.split("\n");
        return (
          <p key={pi} style={{ margin: pi === 0 ? 0 : "10px 0 0 0", lineHeight: 1.7, color: "var(--text-primary)", opacity: 0.92, fontSize: 14.5 }}>
            {lines.map((ln, li) => (
              <span key={li}>
                {renderInline(ln, `p${pi}-l${li}`)}
                {li < lines.length - 1 ? <br /> : null}
              </span>
            ))}
          </p>
        );
      })}
    </>
  );
}

// Renders the generated markdown output as a series of styled sections, each
// with a colored badge header and inline-bold/italic support. The prompt and
// template both emit `## Heading` lines, so we split on those.
function SummarySections({ markdown }: { markdown: string }) {
  const sections: { title: string; body: string }[] = [];
  let intro = "";
  const lines = markdown.split("\n");
  let current: { title: string; body: string } | null = null;
  for (const line of lines) {
    // Match `## Heading` and also `##Heading` (no space) — Claude
    // sometimes drops the space and we don't want the literal `##` to
    // leak into the rendered prose.
    const m = line.match(/^##\s*(.+?)\s*$/);
    if (m) {
      if (current) sections.push(current);
      current = { title: m[1], body: "" };
    } else if (current) {
      current.body += line + "\n";
    } else {
      intro += line + "\n";
    }
  }
  if (current) sections.push(current);

  // The "Bottom Line" section is suppressed in the UI because the model's
  // implied margin / total / win-prob already lives in the structured
  // ModelProjectionSummary header above this prose, and rendering both
  // produced duplicate copy on every game card. Filter at render time so
  // cached analyses (which still contain the section) hide it without
  // requiring a regenerate.
  const HIDDEN_SECTIONS = new Set(["bottom line"]);
  const visibleSections = sections.filter(
    (s) => !HIDDEN_SECTIONS.has(s.title.trim().toLowerCase()),
  );

  // Per-section accent + icon. Icon is a small unicode glyph so we don't
  // pull in an icon font for one component — works on any OS, themes
  // automatically via currentColor.
  const meta: Record<string, { color: string; icon: string }> = {
    "Bottom Line": { color: "var(--text-muted)", icon: "◆" },
    "Game Script": { color: "var(--info)", icon: "◐" },
    "Key Matchup": { color: "var(--accent-soft)", icon: "⚔" },
    "Player Matchups": { color: "var(--accent-soft)", icon: "⚔" },
    "Defensive Profile": { color: "var(--warn)", icon: "🛡" },
    "Injury Impact": { color: "var(--danger)", icon: "✚" },
    "Players to Watch": { color: "var(--success)", icon: "★" },
    "Prop Context": { color: "var(--warn)", icon: "◇" },
    "Head-to-Head": { color: "var(--accent)", icon: "⇄" },
    "What The Numbers Mean": { color: "var(--text-muted)", icon: "i" },
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {intro.trim() && (
        <div style={{ color: "var(--text-primary)", opacity: 0.92 }}>{renderProse(intro)}</div>
      )}
      {visibleSections.map((s) => {
        const m = meta[s.title] ?? { color: "var(--text-secondary)", icon: "•" };
        return (
          <div
            key={s.title}
            style={{
              position: "relative",
              background: "color-mix(in srgb, var(--text-primary) 4%, transparent)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 12,
              padding: "14px 16px 14px 50px",
              overflow: "hidden",
            }}
          >
            <span
              aria-hidden
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                width: 4,
                background: `linear-gradient(180deg, ${m.color}, color-mix(in srgb, ${m.color} 35%, transparent))`,
              }}
            />
            <span
              aria-hidden
              style={{
                position: "absolute",
                top: 14,
                left: 14,
                width: 24,
                height: 24,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: "50%",
                background: `color-mix(in srgb, ${m.color} 16%, transparent)`,
                color: m.color,
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              {m.icon}
            </span>
            <h3
              style={{
                margin: "0 0 8px 0",
                color: m.color,
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: 1.3,
                textTransform: "uppercase",
              }}
            >
              {s.title}
            </h3>
            <div>{renderProse(s.body)}</div>
          </div>
        );
      })}
    </div>
  );
}

function TendencyCard({
  teamLabel,
  teamAbbrev,
  kind,
  rows,
}: {
  teamLabel: string;
  teamAbbrev?: string;
  kind: "offense" | "defense";
  rows: { zone: string; share: number; ePts: number; attempts: number }[];
}) {
  const top = rows.slice(0, 5);
  const maxShare = top.reduce((m, r) => Math.max(m, r.share), 0) || 1;
  const accent = teamAbbrev ? teamColor(teamAbbrev) : kind === "offense" ? "var(--info)" : "var(--danger)";
  const subtitle = kind === "offense" ? "Where they attack" : "Where opponents attack";
  return (
    <div
      style={{
        position: "relative",
        background: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 14,
        padding: "18px 20px",
        color: "var(--text-primary)",
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
        overflow: "hidden",
      }}
    >
      <span
        aria-hidden
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 3,
          background: accent,
          opacity: 0.85,
        }}
      />
      <span
        aria-hidden
        style={{
          position: "absolute",
          top: -50,
          right: -50,
          width: 160,
          height: 160,
          background: `radial-gradient(circle, color-mix(in srgb, ${accent} 14%, transparent) 0%, transparent 65%)`,
          pointerEvents: "none",
        }}
      />
      <div style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
          {teamAbbrev && (
            <span style={{ color: accent, fontWeight: 800, fontSize: 15, letterSpacing: -0.3 }}>
              {teamAbbrev}
            </span>
          )}
          <h4 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: "var(--text-primary)" }}>{teamLabel}</h4>
        </div>
        <div
          style={{
            color: "var(--text-muted)",
            fontSize: 11,
            textTransform: "uppercase",
            letterSpacing: 1,
            marginTop: 4,
          }}
        >
          {subtitle}
        </div>
      </div>
      {/* Header row with metric labels + tooltips, so the columns
          underneath are self-explanatory on hover. */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr auto auto auto",
          gap: 10,
          fontSize: 9.5,
          fontWeight: 700,
          letterSpacing: 1,
          textTransform: "uppercase",
          color: "var(--text-muted)",
          marginBottom: 10,
          paddingBottom: 6,
          borderBottom: "1px dashed var(--border-subtle)",
        }}
      >
        <span>Zone</span>
        <MetricHeader
          label="Share"
          info="Share of this team's total shot attempts that come from this zone. Higher means they live there. League average is roughly 18% per primary zone."
        />
        <MetricHeader
          label="ePts"
          info="Expected points per shot. Accounts for 3PT zones being worth more on a make. League average is ~1.05. Above 1.15 is elite efficiency, below 0.95 is below-average. Color reflects this scale."
        />
        <MetricHeader
          label="Att"
          info="Total shot attempts from this zone over the recent window the analysis pulled (typically the last ~30-60 days). Bigger sample = more reliable rate."
        />
      </div>
      {top.length === 0 && (
        <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No shot data.</div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {top.map((r) => {
          const pct = r.share * 100;
          const barWidth = Math.max(4, (r.share / maxShare) * 100);
          const heat =
            r.ePts > 1.2 ? "var(--success)" : r.ePts > 1.05 ? "var(--info)" : r.ePts > 0.9 ? "var(--text-muted)" : "var(--danger)";
          return (
            <div key={r.zone}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr auto auto auto",
                  gap: 10,
                  alignItems: "baseline",
                  fontSize: 13,
                  marginBottom: 5,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <span style={{ color: "var(--text-primary)", fontWeight: 500 }}>{r.zone}</span>
                <span style={{ color: "var(--text-primary)", fontWeight: 700, fontSize: 12.5 }}>
                  {pct.toFixed(0)}%
                </span>
                <span style={{ color: heat, fontWeight: 700, fontSize: 12.5 }}>
                  {r.ePts.toFixed(2)}
                </span>
                <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{r.attempts}</span>
              </div>
              <div
                style={{
                  height: 6,
                  background: "color-mix(in srgb, var(--text-primary) 6%, transparent)",
                  borderRadius: 3,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    width: `${barWidth}%`,
                    height: "100%",
                    background: accent,
                    opacity: 0.85,
                    borderRadius: 3,
                    transition: "width 240ms ease",
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Header cell for the Share / ePts / Att columns in TendencyCard. The
// info dot sits inline so the metric and its definition stay together
// on hover.
function MetricHeader({ label, info }: { label: string; info: string }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      {label}
      <InfoDot text={info} />
    </span>
  );
}

const MONTH_ABBREV_TO_INDEX: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function utcYmd(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Parses `expected back MMM D (...)` using UTC calendar (matches matchupAnalyzer datePart). */
function isoFromExpectedBackPrefix(ret: string): string | null {
  const m = ret.match(/^expected back\s+(\w+)\s+(\d{1,2})\s*\(/i);
  if (!m) return null;
  const monIx = MONTH_ABBREV_TO_INDEX[m[1].slice(0, 3).toLowerCase()];
  const dom = parseInt(m[2], 10);
  if (monIx === undefined || !Number.isFinite(dom)) return null;
  const ref = new Date();
  const y = ref.getUTCFullYear();
  const candidates = [y - 1, y, y + 1];
  let best: string | null = null;
  let bestDist = Infinity;
  for (const yr of candidates) {
    const dt = new Date(Date.UTC(yr, monIx, dom));
    if (dt.getUTCMonth() !== monIx) continue;
    const iso = utcYmd(dt);
    const dist = Math.abs(dt.getTime() - ref.getTime());
    if (dist < bestDist) {
      bestDist = dist;
      best = iso;
    }
  }
  return best;
}

function injuryReturnIsTodayUtc(ret: string): boolean {
  const iso = isoFromExpectedBackPrefix(ret);
  return iso !== null && iso === utcYmd(new Date());
}

// Extract a sortable "days until return" number from the analyzer's
// expected-back strings. Returns `Infinity` for null/unrecognized values
// so they sink to the bottom of the list. Order of checks matters —
// "today"/"tomorrow" are explicit literals from the backend, then
// "(N days)" and "(N weeks)" forms come from the same formatter.
function daysUntilReturn(ret: string | null): number {
  if (!ret) return Infinity;
  const lower = ret.toLowerCase();
  if (/\btoday\b/.test(lower)) return 0;
  if (/\btomorrow\b/.test(lower)) return 1;
  const days = lower.match(/\((\d+)\s+days?\)/);
  if (days) return parseInt(days[1], 10);
  const weeks = lower.match(/\((\d+)\s+weeks?\)/);
  if (weeks) return parseInt(weeks[1], 10) * 7;
  if (/any day now/i.test(ret) && injuryReturnIsTodayUtc(ret)) return 0;
  return Infinity;
}

/** Align stale `(any day now)` copy with backend when the return date is today (UTC). */
function normalizeInjuryReturnDisplay(ret: string): string {
  if (!/any day now/i.test(ret) || !injuryReturnIsTodayUtc(ret)) return ret;
  const inner = ret.match(/^expected back\s+(.+?)\s*\(/i)?.[1]?.trim();
  if (!inner) return ret;
  return `expected back today (${inner})`;
}

/** Lower `daysUntilReturn` sorts first; ties favor day-to-day status. */
function compareInjuryPlayers(
  a: { ret: string | null; status: string },
  b: { ret: string | null; status: string },
): number {
  const da = daysUntilReturn(a.ret);
  const db = daysUntilReturn(b.ret);
  if (da !== db) return da - db;
  const pa = /day-to-day/i.test(a.status) ? 0 : 1;
  const pb = /day-to-day/i.test(b.status) ? 0 : 1;
  return pa - pb;
}

// Structured injury panel. Parses the plain-text output from the analyzer
// ("Team Name:\n  • Player — status · expected back X · note") into per-team
// blocks with individual player rows.
function InjuryPanel({ text }: { text: string }) {
  const blocks: { team: string; players: { name: string; status: string; ret: string | null; note: string | null }[] }[] = [];
  const chunks = text.split(/\n\s*\n/);
  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    const header = lines[0]?.trim().replace(/:$/, "") ?? "";
    if (!header) continue;
    const players: { name: string; status: string; ret: string | null; note: string | null }[] = [];
    for (let i = 1; i < lines.length; i++) {
      const raw = lines[i].replace(/^\s*[•\-\*]\s*/, "").trim();
      if (!raw) continue;
      if (/no reported injuries/i.test(raw)) continue;
      // Format: "Name — status · expected back X · note"
      const dashSplit = raw.split(/\s+—\s+|\s+-\s+/);
      const name = dashSplit[0] ?? raw;
      const rest = dashSplit.slice(1).join(" — ");
      const parts = rest.split(/\s*·\s*/).filter(Boolean);
      const status = parts[0] ?? "";
      let ret: string | null = null;
      const noteParts: string[] = [];
      for (const p of parts.slice(1)) {
        if (/^expected back/i.test(p)) ret = p;
        else noteParts.push(p);
      }
      players.push({ name, status, ret, note: noteParts.join(" · ") || null });
    }
    // Sort each team's list so the players returning soonest sit on top.
    // The analyzer's `ret` strings come in a few shapes — "expected back
    // today (...)", "...tomorrow (...)", "...May 5 (9 days)", "...Jun 10
    // (6 weeks)" — and we just need a comparable "days until return".
    // Players with no firm return date drop to the bottom since we can't
    // claim they're earliest. Original order breaks ties (stable sort).
    players.sort((a, b) => compareInjuryPlayers(a, b));
    blocks.push({ team: header, players });
  }
  const anyInjuries = blocks.some((b) => b.players.length > 0);
  return (
    <section
      style={{
        background: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 14,
        padding: "20px 24px",
        color: "var(--text-primary)",
        boxShadow: "var(--shadow-card)",
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
      }}
    >
      {!anyInjuries && (
        <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
          No injuries reported on either side.
        </div>
      )}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: blocks.length > 1 ? "repeat(auto-fit, minmax(260px, 1fr))" : "1fr",
          gap: 24,
        }}
      >
        {blocks.map((b, bi) => (
          <div
            key={b.team}
            style={{
              borderLeft: bi > 0 ? "1px solid var(--border-subtle)" : undefined,
              paddingLeft: bi > 0 ? 20 : 0,
            }}
          >
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: "var(--text-secondary)",
                textTransform: "uppercase",
                letterSpacing: 1.3,
                marginBottom: 10,
              }}
            >
              {b.team}
            </div>
            {b.players.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No reported injuries</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {b.players.map((p, i) => {
                  const statusTone: "danger" | "warn" | "info" | "muted" = /^out/i.test(p.status)
                    ? "danger"
                    : /doubtful/i.test(p.status)
                    ? "danger"
                    : /questionable/i.test(p.status)
                    ? "warn"
                    : "muted";
                  const pillClass =
                    statusTone === "danger"
                      ? "lfg-pill lfg-pill--danger"
                      : statusTone === "warn"
                      ? "lfg-pill lfg-pill--warn"
                      : "lfg-pill";
                  return (
                    <div key={i} style={{ fontSize: 13, lineHeight: 1.5 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                          {p.name}
                        </span>
                        <span className={pillClass} style={{ fontSize: 10.5 }}>
                          {p.status}
                        </span>
                        {p.ret && (
                          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                            · {normalizeInjuryReturnDisplay(p.ret)}
                          </span>
                        )}
                      </div>
                      {p.note && (
                        <div
                          style={{
                            color: "var(--text-muted)",
                            fontSize: 12,
                            marginTop: 2,
                            paddingLeft: 2,
                          }}
                        >
                          {p.note}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

// ----------------------------------------------------------------------------
// Sportsbook line comparison
//
// Lets the user paste in spread / total / player-prop lines they're seeing on
// PrizePicks, Underdog, DraftKings, etc. and shows where the model lands
// relative to each. Color-coded leans:
//   - green = model strongly disagrees in the over/favored direction
//   - red   = model strongly disagrees in the under/dog direction
//   - gray  = within ~1 unit, no edge
// We do NOT scrape books (their public APIs are restricted / ToS-protected),
// so the user enters the line manually. Player names are pre-filled from the
// "Players to Watch" section of the generated summary.
// ----------------------------------------------------------------------------

interface PlayerProjection {
  name: string;
  team: string;
  recentPpg: number | null;
  low: number;
  mid: number;
  high: number;
}

// Parse "Players to Watch" prose lines like:
//   **Tyrese Maxey** (Philadelphia 76ers) — recent 26.4 PPG ... projects 20.0-29.9 points this game, leaning low.
function parsePlayerProjections(summary: string): PlayerProjection[] {
  const m = summary.match(/##\s+Players to Watch\s*\n([\s\S]*?)(?=\n##|$)/i);
  if (!m) return [];
  const body = m[1];
  const out: PlayerProjection[] = [];
  // Match each player block (delimited by **Name** or by start-of-string)
  const re = /\*\*([^*\n]+)\*\*\s*\(([^)]+)\)\s*—\s*recent\s+([\d.]+)\s+PPG[^.]*?projects\s+([\d.]+)-([\d.]+)\s+points/gi;
  let r: RegExpExecArray | null;
  while ((r = re.exec(body)) !== null) {
    const low = parseFloat(r[4]);
    const high = parseFloat(r[5]);
    out.push({
      name: r[1].trim(),
      team: r[2].trim(),
      recentPpg: parseFloat(r[3]),
      low,
      mid: round1((low + high) / 2),
      high,
    });
  }
  return out;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// Lean interpretation. `delta` is (model_mid - book_line). For SPREAD inputs,
// pass delta in points-favored-by-model space; for TOTALS and PROPS, pass
// raw point delta.
function leanFor(delta: number, weakBand: number, strongBand: number): {
  label: "OVER" | "UNDER" | "PASS";
  strength: "weak" | "medium" | "strong";
  color: string;
  bg: string;
} {
  const abs = Math.abs(delta);
  if (abs < weakBand) {
    return {
      label: "PASS",
      strength: "weak",
      color: "var(--text-muted)",
      bg: "var(--surface-2)",
    };
  }
  const isOver = delta > 0;
  const strength = abs >= strongBand ? "strong" : abs >= weakBand * 1.6 ? "medium" : "weak";
  const color = isOver ? "var(--success)" : "var(--danger)";
  const bg = isOver
    ? strength === "strong"
      ? "var(--success-soft)"
      : "color-mix(in srgb, var(--success-soft) 60%, transparent)"
    : strength === "strong"
      ? "var(--danger-soft)"
      : "color-mix(in srgb, var(--danger-soft) 60%, transparent)";
  return { label: isOver ? "OVER" : "UNDER", strength, color, bg };
}

// Find the book line that gives the largest edge for a given model midpoint.
// For OVER lean (model > book avg) the lowest line wins; for UNDER, the
// highest line wins. Returns the best line and the edge in points.
function pickBestValueClient(
  modelValue: number,
  lines: BookLine[],
): { best: BookLine; side: "over" | "under"; edge: number; sorted: BookLine[] } | null {
  if (lines.length === 0) return null;
  const validLines = lines.filter((l) => typeof l.line === "number");
  if (validLines.length === 0) return null;
  const avg =
    validLines.reduce((s, l) => s + (l.line ?? 0), 0) / validLines.length;
  const side: "over" | "under" = modelValue >= avg ? "over" : "under";
  const sorted = [...validLines].sort((a, b) => {
    const la = a.line ?? 0;
    const lb = b.line ?? 0;
    return side === "over" ? la - lb : lb - la;
  });
  const best = sorted[0];
  const edge =
    side === "over" ? modelValue - (best.line ?? 0) : (best.line ?? 0) - modelValue;
  return { best, side, edge, sorted };
}

function SportsbookCompare({
  data,
  headerStats,
  injectedLines,
  injectedLinesLoading,
  injectedLinesErr,
}: {
  data: MatchupFullResponse["data"];
  headerStats: HeaderStats | null;
  // Pre-fetched lines from the parent (parallelized with /matchup so we
  // don't waterfall). When undefined, the component fetches its own
  // lines on mount as before.
  injectedLines?: GameLines | null;
  injectedLinesLoading?: boolean;
  injectedLinesErr?: string | null;
}) {
  // May 2026: technical line-source error sentinels (Underdog blocked,
  // OddsAPI quota exhausted, SportsGameOdds key missing, etc.) USED
  // to render here gated on isAdmin. May 2026: removed entirely from
  // this view — operators inspect line-source health intentionally
  // via /admin's "Line Source Health" panel instead. Keeping the
  // technical chatter off the matchup page even for admins; the prop
  // research view should be calm even when a provider is degraded.
  // Prefer the structured player projections from the API; fall back to
  // text-parsing the summary only if the field is missing (cached pre-
  // schema-update analyses). The structured form carries the rationale
  // factors used in the per-player "why over/under" panel.
  const structuredProjections = data.playerProjections ?? null;
  const players: PlayerProjection[] = structuredProjections
    ? structuredProjections.map((p) => ({
        name: p.name,
        team: p.teamAbbr ?? (p.team === "home" ? data.game?.homeTeam.name ?? "" : data.game?.awayTeam.name ?? ""),
        recentPpg: p.recentPpg,
        low: p.low,
        mid: p.mid,
        high: p.high,
      }))
    : parsePlayerProjections(data.summary);
  // Build a lookup so we can show the rationale for each rendered player.
  const projectionByName = new Map<string, PlayerScoringProjection>();
  if (structuredProjections) {
    for (const p of structuredProjections) {
      projectionByName.set(canonClient(p.name), p);
    }
  }
  const homeAbbr = data.game?.homeTeam.abbreviation ?? "HOME";
  const awayAbbr = data.game?.awayTeam.abbreviation ?? "AWAY";
  const gameId = data.game?.id;

  // Live sportsbook lines. When the parent supplies them (the matchup
  // page kicks off /matchup, /lines and /calibration in parallel via
  // Promise.all), we skip the self-fetch — otherwise we fall back to
  // fetching on mount so this component still works when rendered in
  // contexts that don't pre-fetch.
  const linesInjected = injectedLines !== undefined;
  const [lines, setLines] = useState<GameLines | null>(injectedLines ?? null);
  const [linesLoading, setLinesLoading] = useState(
    linesInjected ? injectedLinesLoading ?? false : true,
  );
  // linesErr was previously rendered as an admin-only error banner
  // here. May 2026: error banners moved to AdminPage's Line Source
  // Health panel. We still track the state so the catch handlers
  // below can write to it without TS errors, but nothing renders it
  // from this component anymore.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [_linesErr, setLinesErr] = useState<string | null>(
    injectedLinesErr ?? null,
  );

  // Track whether the local `lines` state has been "owned" by the
  // child (e.g. via the in-component refresh button). Once the user
  // has refreshed locally we stop letting the parent's still-stale
  // `injectedLines` clobber the fresh value. Cold mount: parent
  // injection wins until the child takes over.
  const localOwnedRef = useRef(false);

  useEffect(() => {
    if (linesInjected) {
      // Hydrate from the parent until the child takes ownership of
      // the lines state via its own refresh button.
      if (!localOwnedRef.current) {
        setLines(injectedLines ?? null);
        setLinesLoading(injectedLinesLoading ?? false);
        setLinesErr(injectedLinesErr ?? null);
      }
      return;
    }
    if (!gameId) return;
    setLinesLoading(true);
    fetchGameLines(gameId)
      .then((r) => setLines(r.data))
      .catch((e) => setLinesErr((e as Error).message))
      .finally(() => setLinesLoading(false));
  }, [gameId, linesInjected, injectedLines, injectedLinesLoading, injectedLinesErr]);

  const [linesRefreshedAt, setLinesRefreshedAt] = useState<number | null>(null);
  const [linesFlash, setLinesFlash] = useState<string | null>(null);

  // refreshLines() previously powered the SportsbookCompare manual
  // refresh button. Removed in May 2026 — the client-side stale-while-
  // revalidate cache (api.ts) auto-revalidates this endpoint on a 60s
  // TTL, and post-tipoff the backend serves the locked pregame snapshot
  // so a manual refresh wouldn't change anything anyway. Kept the
  // setters in scope so the future re-introduction (if needed) doesn't
  // require re-threading state.
  void setLinesRefreshedAt;
  void setLinesFlash;

  // Manual fallback inputs (only used for spread/total when the live source
  // didn't return a line). Player props no longer support manual entry —
  // we only show players where a live book line exists with significant lean.
  const [spreadInput, setSpreadInput] = useState<string>("");
  const [spreadFavorite, setSpreadFavorite] = useState<"home" | "away">("home");
  const [totalInput, setTotalInput] = useState<string>("");

  // Chart modal state — when set, opens a popover showing the player's last
  // 5 games for the relevant stat next to the prop line, so the user can
  // visually verify the model's lean.
  const [chartTarget, setChartTarget] = useState<{
    playerId: string;
    playerName: string;
    stat: StatKind;
    line: number;
    side: "over" | "under";
  } | null>(null);

  // Derive model midpoints from headerStats (margin / total) and from the
  // parsed player projections. headerStats.marginRange is the *model's
  // implied home margin*, i.e. positive = home favored.
  const modelMargin =
    headerStats?.marginRange != null
      ? (headerStats.marginRange.low + headerStats.marginRange.high) / 2
      : null;
  const modelTotal =
    headerStats?.totalRange != null
      ? (headerStats.totalRange.low + headerStats.totalRange.high) / 2
      : null;
  // Build per-market live data with best-value picks. Filter out any
  // "alternate" lines (skewed odds points) — best-value math only makes
  // sense across standard −115/−115-style lines.
  const liveTotalLines = (lines?.total ?? []).filter((l) => !l.isAlternate);
  const totalBestValue =
    modelTotal != null && liveTotalLines.length > 0
      ? pickBestValueClient(modelTotal, liveTotalLines)
      : null;

  // For spread, the backend already returns one favorite-side line per book.
  // Filter out alternates and normalize into a typed array.
  const liveSpreadFavLines: Array<BookLine & { favTeam: string }> = (lines?.spread ?? [])
    .filter((l) => l.line != null && !l.isAlternate)
    .map((l) => ({ ...l, favTeam: l.team ?? "" }));
  const homeFavLines = liveSpreadFavLines.filter((l) => l.favTeam === homeAbbr);
  const awayFavLines = liveSpreadFavLines.filter((l) => l.favTeam === awayAbbr);
  const modelFavTeam =
    modelMargin == null ? null : modelMargin > 0 ? homeAbbr : awayAbbr;
  const sameSideSpreadLines =
    modelFavTeam === homeAbbr ? homeFavLines : modelFavTeam === awayAbbr ? awayFavLines : [];
  const modelMarginAbs = modelMargin != null ? Math.abs(modelMargin) : null;
  // For spreads expressed as negative numbers (e.g. BOS -5.5), a model that
  // says BOS by 8 leans toward "favorite covers" — that's effectively an
  // over-the-spread bet. We use abs values: treat each book's "favorite line
  // size" as the line, and the model's "favorite margin" as the value.
  const spreadBestValue =
    modelMarginAbs != null && sameSideSpreadLines.length > 0
      ? pickBestValueClient(
          modelMarginAbs,
          sameSideSpreadLines.map((l) => ({ ...l, line: Math.abs(l.line ?? 0) })),
        )
      : null;

  return (
    <section
      style={{
        background: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 14,
        padding: "20px 24px",
        boxShadow: "var(--shadow-card)",
        color: "var(--text-primary)",
        backdropFilter: "blur(14px)",
        WebkitBackdropFilter: "blur(14px)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 14,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5, flex: 1, minWidth: 220 }}>
          Player props auto-fetched from Underdog Fantasy (primary) with
          PrizePicks as fallback. Spread / total / h2h via The Odds API
          (DraftKings, FanDuel, BetMGM). The book with the best edge vs the
          model is highlighted.
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {/* May 2026: removed Refresh button. Lines auto-revalidate via
              the client-side stale-while-revalidate cache (api.ts) — 60s
              TTL on /games endpoints, 300s on /lines. Post-tipoff the
              backend serves the locked pregame snapshot so refreshing
              live wouldn't change the displayed lines anyway. */}
          {linesFlash && (
            <span className="lfg-pill lfg-pill--success" role="status" aria-live="polite">
              ✓ {linesFlash}
            </span>
          )}
          {linesRefreshedAt && !linesFlash && (
            <span style={{ color: "var(--text-muted)", fontSize: 11, whiteSpace: "nowrap" }}>
              Updated {timeAgoShort(linesRefreshedAt)}
            </span>
          )}
        </div>
      </div>

      {/* Line-source error banners (Underdog blocked, SGO no key,
          OddsAPI quota, etc.) used to render here gated on isAdmin.
          May 2026: moved entirely to AdminPage's "Line Source Health"
          panel. Even as an admin, technical infrastructure chatter
          shouldn't clutter prop research. The matchup view now shows
          the props that DID load (or empty state) without surfacing
          which upstream provider tripped a circuit breaker. Operators
          inspect line-source health intentionally via /admin. */}

      {/* Spread + Total side-by-side */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
          gap: 16,
          marginBottom: 16,
        }}
      >
        {/* Spread card */}
        <div style={{ background: "var(--surface-2)", border: "1px solid var(--border-subtle)", borderRadius: 10, padding: "14px 16px" }}>
          <div style={labelStyle}>Spread</div>

          {spreadBestValue ? (
            (() => {
              // Build an explicit pick label.
              //
              // When edge is POSITIVE: model's predicted favorite-margin
              // exceeds the book's spread → favorite covers → "Take {fav} −line".
              // When edge is NEGATIVE: predicted margin is smaller → take
              // the underdog with the points → "Take {dog} +line".
              const dogTeam = modelFavTeam === homeAbbr ? awayAbbr : homeAbbr;
              const bestLine = Math.abs(spreadBestValue.best.line ?? 0);
              const absEdge = Math.abs(spreadBestValue.edge);
              const strength: "lean" | "moderate" | "strong" =
                absEdge >= 4 ? "strong" : absEdge >= 2 ? "moderate" : "lean";
              const pickText =
                spreadBestValue.side === "over"
                  ? `Take ${modelFavTeam} −${bestLine.toFixed(1)}`
                  : `Take ${dogTeam} +${bestLine.toFixed(1)}`;
              return (
                <BookLineList
                  lines={spreadBestValue.sorted}
                  bestBook={spreadBestValue.best.book}
                  modelDisplay={
                    modelFavTeam && modelMarginAbs != null
                      ? `${modelFavTeam} −${modelMarginAbs.toFixed(1)}`
                      : "—"
                  }
                  edgeUnit="pts"
                  edge={spreadBestValue.edge}
                  side={spreadBestValue.side}
                  renderLine={(l) =>
                    `${modelFavTeam ?? "?"} −${(l.line ?? 0).toFixed(1)}`
                  }
                  pickLabel={{ text: pickText, strength }}
                />
              );
            })()
          ) : sameSideSpreadLines.length === 0 && modelFavTeam ? (
            <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 10 }}>
              No live spread for {modelFavTeam} (favorite). Enter a line manually:
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <select
                  value={spreadFavorite}
                  onChange={(e) => setSpreadFavorite(e.target.value as "home" | "away")}
                  style={selectStyle}
                  aria-label="Spread favorite team"
                >
                  <option value="home">{homeAbbr}</option>
                  <option value="away">{awayAbbr}</option>
                </select>
                <span style={{ color: "var(--text-muted)", fontSize: 13 }}>−</span>
                <input
                  type="number"
                  step="0.5"
                  value={spreadInput}
                  onChange={(e) => setSpreadInput(e.target.value)}
                  placeholder="5.5"
                  aria-label="Spread points"
                  style={{ ...inputStyle, width: 80 }}
                />
              </div>
              {parseFloat(spreadInput) > 0 && modelMarginAbs != null && (
                <ManualSpreadCompare
                  modelFavTeam={modelFavTeam}
                  modelMarginAbs={modelMarginAbs}
                  manualFavTeam={
                    spreadFavorite === "home" ? homeAbbr : awayAbbr
                  }
                  manualPoints={parseFloat(spreadInput)}
                />
              )}
            </div>
          ) : (
            <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 10 }}>
              Loading spread…
            </div>
          )}
        </div>

        {/* Total card */}
        <div style={{ background: "var(--surface-2)", border: "1px solid var(--border-subtle)", borderRadius: 10, padding: "14px 16px" }}>
          <div style={labelStyle}>Total (Over/Under)</div>
          {totalBestValue ? (
            (() => {
              const bestLine = (totalBestValue.best.line ?? 0).toFixed(1);
              const absEdge = Math.abs(totalBestValue.edge);
              const strength: "lean" | "moderate" | "strong" =
                absEdge >= 6 ? "strong" : absEdge >= 3 ? "moderate" : "lean";
              const pickText =
                totalBestValue.side === "over"
                  ? `Take Over ${bestLine}`
                  : `Take Under ${bestLine}`;
              return (
                <BookLineList
                  lines={totalBestValue.sorted}
                  bestBook={totalBestValue.best.book}
                  modelDisplay={modelTotal != null ? modelTotal.toFixed(1) : "—"}
                  edgeUnit="pts"
                  edge={totalBestValue.edge}
                  side={totalBestValue.side}
                  renderLine={(l) => (l.line ?? 0).toFixed(1)}
                  pickLabel={{ text: pickText, strength }}
                />
              );
            })()
          ) : liveTotalLines.length === 0 ? (
            <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 10 }}>
              No live total available. Enter manually:
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <span style={{ color: "var(--text-muted)", fontSize: 13 }}>O/U</span>
                <input
                  type="number"
                  step="0.5"
                  value={totalInput}
                  onChange={(e) => setTotalInput(e.target.value)}
                  placeholder="222.5"
                  aria-label="Total points line"
                  style={{ ...inputStyle, width: 100 }}
                />
              </div>
              {Number.isFinite(parseFloat(totalInput)) && modelTotal != null && (
                <ManualTotalCompare
                  modelTotal={modelTotal}
                  manualTotal={parseFloat(totalInput)}
                />
              )}
            </div>
          ) : (
            <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 10 }}>
              Loading total…
            </div>
          )}
        </div>
      </div>

      {/* Player props — for each player, evaluate ALL stats (points,
          rebounds, assists, threes, PRA) and pick the one with the biggest
          relative edge as the headline. A player with a 1.0-rebound edge
          (1.25× the rebound threshold) ranks above the same player's
          1.5-point edge (1.0× the points threshold), so we don't always
          surface points when something else has more value. Players with
          no qualifying edge in any stat are filtered out entirely. */}
      {(() => {
        type StatCandidate = {
          stat: StatKind;
          proj: {
            mid: number;
            low: number;
            high: number;
            baseline: number;
            factors: Array<{ label: string; delta: number; detail: string }>;
            last10?: number;
            last5?: number;
            last3?: number;
            marketSignal?: StatProjection["marketSignal"];
            // Single best-priority bookLine + isPregame lock flag, used
            // by the prose to display the locked pregame value when the
            // game has tipped (instead of the live drifting line).
            bookLine?: StatProjection["bookLine"];
          };
          best: NonNullable<ReturnType<typeof pickBestValueClient>>;
          edgeAbs: number;
          edgeRatio: number; // edgeAbs / threshold — for cross-stat ranking
        };
        const evaluated = players
          .map((p) => {
            const liveLines: BookLine[] = [];
            if (lines?.playerProps) {
              for (const arr of Object.values(lines.playerProps)) {
                for (const l of arr) {
                  if (l.playerName && canonClient(l.playerName) === canonClient(p.name)) {
                    liveLines.push(l);
                  }
                }
              }
            }
            // STANDARD lines only — drop alternates (PrizePicks demons/goblins,
            // DK alt markets). They have skewed odds so comparing them on the
            // same axis as standard lines would mis-rank "best value".
            const standardLines = liveLines.filter((l) => !l.isAlternate);
            const proj = projectionByName.get(canonClient(p.name));
            const projsByStat = new Map<StatKind, StatCandidate["proj"]>();
            // Always seed points from the top-level projection (works even
            // for legacy/cached analyses without `projections` array).
            // Pull points marketSignal from the dedicated points entry in
            // projections[] when present, since the top-level fields don't
            // carry it.
            const pointsSp = (proj?.projections ?? []).find((sp) => sp.stat === "points");
            projsByStat.set("points", {
              mid: p.mid,
              low: p.low,
              high: p.high,
              baseline: proj?.baselinePpg ?? p.mid,
              factors: proj?.factors ?? [],
              last10: proj?.ppgLast10,
              last5: proj?.ppgLast5,
              last3: proj?.ppgLast3,
              marketSignal: pointsSp?.marketSignal ?? null,
            });
            for (const sp of proj?.projections ?? []) {
              projsByStat.set(sp.stat, {
                mid: sp.mid,
                low: sp.low,
                high: sp.high,
                baseline: sp.baseline,
                factors: sp.factors,
                last10: sp.last10,
                last5: sp.last5,
                last3: sp.last3,
                marketSignal: sp.marketSignal ?? null,
                // Pass through the structured bookLine (with isPregame
                // flag) so the prose can render the locked pregame
                // value vs the live in-game value distinctly.
                bookLine: sp.bookLine ?? null,
              });
            }
            const candidates: StatCandidate[] = [];
            for (const stat of ["points", "rebounds", "assists", "threes", "pra"] as StatKind[]) {
              const sProj = projsByStat.get(stat);
              if (!sProj) continue;
              const market = STAT_TO_MARKET[stat];
              let sLines = standardLines.filter((l) => l.market === market);
              // Underdog/PrizePicks resilience: when no live line is
              // available for this stat (upstream blocked, rate-limited,
              // or all sources timed out), fall back to the LOCKED
              // pregame bookLine that was captured on the projection
              // at first-analysis time. Without this, every player on
              // every stat was filtered out the moment Underdog went
              // down — leaving the matchup tab visibly empty. Shows
              // the user the model's edge against the most recent
              // line we ever captured rather than nothing.
              if (sLines.length === 0 && sProj.bookLine?.value != null) {
                sLines = [
                  {
                    book: sProj.bookLine.book,
                    market,
                    line: sProj.bookLine.value,
                    playerName: p.name,
                    fetchedAt: sProj.bookLine.capturedAt,
                  } as BookLine,
                ];
              }
              if (sLines.length === 0) continue;
              const best = pickBestValueClient(sProj.mid, sLines);
              if (!best) continue;
              const edgeAbs = Math.abs(best.edge);
              const threshold = STAT_EDGE_THRESHOLD[stat];
              if (edgeAbs < threshold) continue;
              candidates.push({
                stat,
                proj: sProj,
                best,
                edgeAbs,
                edgeRatio: edgeAbs / threshold,
              });
            }
            if (candidates.length === 0) return null;
            // Best stat by edge-relative-to-threshold becomes the headline.
            candidates.sort((a, b) => b.edgeRatio - a.edgeRatio);
            return {
              p,
              playerId: proj?.playerId ?? null,
              primary: candidates[0],
              others: candidates.slice(1),
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          // Sort the player list strictly by confidence tier first, then
          // by edge magnitude within tier — so STRONG picks always sit
          // above any MODERATE or LEAN, and the most confident pick is
          // at the very top of the list.
          //
          // The tier MUST come from `strengthFromEdge` — the same helper
          // that drives the displayed badge color — otherwise a pick the
          // UI shows as green "strong" can sort below a gray "lean"
          // because the raw edge band disagrees with the market-signal-
          // adjusted tier shown to the user. Using the same function for
          // both guarantees the visible ordering matches the visible
          // strength chips on every card.
          .sort((a, b) => {
            const tierRank = (cand: typeof a.primary): number => {
              const tier = strengthFromEdge(
                cand.edgeAbs,
                cand.stat,
                cand.proj.marketSignal,
              );
              if (tier === "strong") return 3;
              if (tier === "moderate") return 2;
              return 1; // "lean"
            };
            const ra = tierRank(a.primary);
            const rb = tierRank(b.primary);
            if (ra !== rb) return rb - ra;
            // Within the same tier, the most signal floats up. Use raw
            // absolute edge magnitude (not edgeRatio) so cross-stat
            // comparisons reflect "how far past the threshold" in
            // absolute terms — matches the chip's emphasis on edge size.
            return b.primary.edgeAbs - a.primary.edgeAbs;
          });

        if (evaluated.length === 0 && players.length > 0 && !linesLoading) {
          return (
            <div>
              <div style={{ ...labelStyle, marginBottom: 8 }}>Player Props</div>
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                No player props with a significant edge right now. The model
                is within threshold of every available line across points,
                rebounds, assists, threes, and PRA — no value opportunities.
                (Players: {players.map((p) => p.name).join(", ")})
              </div>
            </div>
          );
        }

        if (players.length === 0) {
          return (
            <div>
              <div style={{ ...labelStyle, marginBottom: 8 }}>Player Props</div>
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                No player projections found. Click <strong>Regenerate summary</strong> to
                generate one.
              </div>
            </div>
          );
        }

        return (
          <>
            <div
              style={{
                ...labelStyle,
                marginBottom: 8,
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <span>Player Props · Significant Leans</span>
              <span
                style={{
                  background: "var(--surface-2)",
                  color: "var(--text-secondary)",
                  padding: "2px 8px",
                  borderRadius: 10,
                  fontSize: 10.5,
                  fontWeight: 600,
                  letterSpacing: 0.5,
                }}
              >
                {evaluated.length} {evaluated.length === 1 ? "pick" : "picks"}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
              {evaluated.map(({ p, playerId, primary, others }, rank) => {
                const proj = projectionByName.get(canonClient(p.name));
                // Prefer the structured teamAbbr (real 3-letter code, drives
                // teamColor lookup) — fall back to whatever was on the
                // PlayerProjection's `team` field, which may be the full name.
                const teamAbbr = proj?.teamAbbr ?? p.team;
                const tColor = teamColor(teamAbbr);
                // Confidence tier of the headline pick. Mirrors the strength
                // chip + admin-row coloring so the same pick looks the same
                // across both views. Stronger color = higher conviction.
                // Market-signal aware: heavy multi-book consensus or sharp
                // money moving in our direction can lift the tier; sharp
                // movement against us can drop it.
                const tier = strengthFromEdge(
                  primary.edgeAbs,
                  primary.stat,
                  primary.proj.marketSignal,
                );
                // Tier-coded color: green for STRONG, amber for MODERATE,
                // slate gray for LEAN. Matches the Best Bets page so the
                // same pick has the same visual weight everywhere.
                const tierColor =
                  tier === "strong"
                    ? "#16a34a"
                    : tier === "moderate"
                      ? "#d97706"
                      : "#64748b";
                return (
                  <div
                    key={p.name}
                    style={{
                      position: "relative",
                      background: `color-mix(in srgb, ${tierColor} 8%, var(--bg-elevated))`,
                      border: `1px solid color-mix(in srgb, ${tierColor} 30%, var(--border-subtle))`,
                      borderRadius: 14,
                      padding: "16px 18px 14px",
                      backdropFilter: "blur(14px)",
                      WebkitBackdropFilter: "blur(14px)",
                      overflow: "hidden",
                    }}
                  >
                    {/* Confidence-tier edge strip — gray for lean, blue for
                        moderate, purple for strong. Stronger pick = stronger
                        visual weight on the row. */}
                    <span
                      aria-hidden
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        bottom: 0,
                        width: 4,
                        background: `linear-gradient(180deg, ${tierColor}, color-mix(in srgb, ${tierColor} 35%, transparent))`,
                      }}
                    />
                    {/* Soft glow blob in the corner — same tier color so
                        the whole tile reads as one confidence signal. */}
                    <span
                      aria-hidden
                      style={{
                        position: "absolute",
                        top: -50,
                        right: -50,
                        width: 180,
                        height: 180,
                        background: `radial-gradient(circle, color-mix(in srgb, ${tierColor} 22%, transparent) 0%, transparent 65%)`,
                        pointerEvents: "none",
                      }}
                    />

                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "auto minmax(0, 1fr) auto",
                        alignItems: "center",
                        gap: 14,
                        position: "relative",
                      }}
                    >
                      {/* Avatar — NBA headshot when available, falls back to
                          a colored circle with the player's initials. */}
                      <div
                        style={{
                          position: "relative",
                          width: 52,
                          height: 52,
                          borderRadius: "50%",
                          padding: 2,
                          background: `linear-gradient(135deg, ${tColor}, color-mix(in srgb, ${tColor} 45%, transparent))`,
                          flexShrink: 0,
                        }}
                      >
                        <PlayerAvatar
                          name={p.name}
                          headshotUrl={proj?.headshotUrl ?? null}
                          tintColor={tColor}
                        />
                        {/* Tiny rank chip in the corner so users can scan
                            "this is pick #N" at a glance. */}
                        <span
                          style={{
                            position: "absolute",
                            right: -4,
                            bottom: -4,
                            background: tColor,
                            color: "white",
                            borderRadius: "50%",
                            width: 20,
                            height: 20,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            fontSize: 11,
                            fontWeight: 800,
                            border: "2px solid var(--bg-elevated)",
                          }}
                        >
                          {rank + 1}
                        </span>
                      </div>

                      {/* Name + team */}
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontWeight: 700,
                            fontSize: 16,
                            letterSpacing: "-0.01em",
                            color: "var(--text-primary)",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {p.name}
                          {proj?.usageBoost && (
                            <span
                              title={proj.usageBoost.reason}
                              style={{
                                background: "var(--warn-soft)",
                                color: "var(--warn)",
                                fontSize: 9,
                                fontWeight: 700,
                                letterSpacing: 0.6,
                                padding: "2px 6px",
                                borderRadius: 8,
                                textTransform: "uppercase",
                                flexShrink: 0,
                              }}
                            >
                              Usage Up
                            </span>
                          )}
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            color: "var(--text-muted)",
                            marginTop: 2,
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          <span
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: "50%",
                              background: tColor,
                              boxShadow: `0 0 6px ${tColor}`,
                            }}
                          />
                          {teamAbbr}
                        </div>
                      </div>

                      {/* Model point estimate. Single number replaces
                          the prior low–high range; the full Monte Carlo
                          band is preserved as a hover tooltip for
                          users who want the uncertainty signal. */}
                      <div style={{ textAlign: "right", flexShrink: 0 }}>
                        <div
                          style={{
                            fontSize: 9.5,
                            color: "var(--text-muted)",
                            textTransform: "uppercase",
                            letterSpacing: 0.8,
                            fontWeight: 700,
                          }}
                        >
                          Model {STAT_LABEL[primary.stat].toLowerCase()}
                        </div>
                        <div
                          title={`Model band: ${primary.proj.low.toFixed(1)}–${primary.proj.high.toFixed(1)}`}
                          style={{
                            fontWeight: 800,
                            fontSize: 16,
                            color: "var(--text-primary)",
                            fontVariantNumeric: "tabular-nums",
                            letterSpacing: "-0.01em",
                          }}
                        >
                          {primary.proj.mid.toFixed(1)}
                        </div>
                      </div>
                    </div>

                    <div style={{ marginTop: 10 }}>
                      {(() => {
                        const bestLine = (primary.best.best.line ?? 0).toFixed(1);
                        const absEdge = primary.edgeAbs;
                        const strength = strengthFromEdge(
                          absEdge,
                          primary.stat,
                          primary.proj.marketSignal,
                        );
                        const pickText =
                          primary.best.side === "over"
                            ? `Take Over ${bestLine} ${STAT_UNIT[primary.stat]}`
                            : `Take Under ${bestLine} ${STAT_UNIT[primary.stat]}`;
                        return (
                          <BookLineList
                            lines={primary.best.sorted}
                            bestBook={primary.best.best.book}
                            modelDisplay={`${primary.proj.mid.toFixed(1)}`}
                            edgeUnit={STAT_UNIT[primary.stat]}
                            edge={primary.best.edge}
                            side={primary.best.side}
                            renderLine={(l) => (l.line ?? 0).toFixed(1)}
                            marketSignal={primary.proj.marketSignal}
                            pickLabel={{
                              text: pickText,
                              strength,
                              onClick: playerId
                                ? () =>
                                    setChartTarget({
                                      playerId,
                                      playerName: p.name,
                                      stat: primary.stat,
                                      line: primary.best.best.line ?? 0,
                                      side: primary.best.side,
                                    })
                                : undefined,
                            }}
                          />
                        );
                      })()}
                    </div>

                    {/* Rationale — explains why the model leans high/low.
                        Pulls from the structured `factors` on the player's
                        projection. Hidden when there are no signals (rare,
                        means baseline drives the projection). */}
                    {(() => {
                      const proj = projectionByName.get(canonClient(p.name));
                      if (!proj) return null;
                      return (
                        <div
                          style={{
                            marginTop: 12,
                            paddingTop: 12,
                            borderTop: "1px solid var(--border-subtle)",
                          }}
                        >
                          <div
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              letterSpacing: 1.2,
                              textTransform: "uppercase",
                              color: "var(--text-secondary)",
                              marginBottom: 8,
                            }}
                          >
                            Why this projection
                          </div>
                          <div
                            style={{
                              fontSize: 12,
                              color: "var(--text-primary)",
                              opacity: 0.9,
                              lineHeight: 1.55,
                              marginBottom: 10,
                            }}
                          >
                            {/* The rationale summary is built from THIS
                                stat's factors — not the player-level
                                points-only summary. Previously a rebounds
                                tile would show the points-rationale ("Heating
                                up +0.2; Tough matchup −0.9; …") above its
                                rebounds factor breakdown, which read as
                                obvious nonsense. Same factor list as the
                                detailed rows below, just summarized inline. */}
                            {(primary.proj.factors ?? [])
                              .map(
                                (f) =>
                                  `${f.label} ${f.delta >= 0 ? "+" : ""}${f.delta.toFixed(1)}`,
                              )
                              .join("; ") ||
                              `baseline ${primary.proj.baseline.toFixed(1)}`}
                            {(() => {
                              // We only display lines that are LOCKED PREGAME
                              // values. Backend strips bookLine + bookLines
                              // entirely once the game tips off if no pregame
                              // snapshot was captured for that (player, stat).
                              // So if `bookLine` is present here, it's the
                              // pregame value the user could have actually
                              // bet against. If absent, show "no pregame
                              // line captured" instead of falling through
                              // to a misleading live in-game line.
                              const lockedPregame =
                                primary.proj.bookLine?.isPregame === true
                                  ? primary.proj.bookLine.value
                                  : null;
                              if (lockedPregame == null) {
                                return (
                                  <>
                                    . No pregame line was captured for this
                                    prop, so we don't show a wagering line —
                                    the model projection above is informational
                                    only.
                                  </>
                                );
                              }
                              return (
                                <>
                                  . Pregame{" "}
                                  {STAT_LABEL[primary.stat].toLowerCase()} line is{" "}
                                  <strong style={{ color: "var(--text-primary)" }}>
                                    {lockedPregame.toFixed(1)}
                                  </strong>
                                  <span
                                    style={{
                                      marginLeft: 6,
                                      fontSize: 9.5,
                                      fontWeight: 800,
                                      letterSpacing: 0.6,
                                      background: "var(--success-soft)",
                                      color: "var(--success)",
                                      padding: "2px 5px",
                                      borderRadius: 6,
                                      textTransform: "uppercase",
                                      verticalAlign: "middle",
                                    }}
                                    title="Pregame line — locked at first capture before tipoff."
                                  >
                                    Pregame
                                  </span>
                                  , so the model sits{" "}
                                  <strong style={{ color: "var(--text-primary)" }}>
                                    {Math.abs(primary.proj.mid - lockedPregame).toFixed(1)}
                                  </strong>{" "}
                                  {STAT_UNIT[primary.stat]}{" "}
                                  {primary.proj.mid >= lockedPregame
                                    ? "above"
                                    : "below"}{" "}
                                  it.
                                </>
                              );
                            })()}
                          </div>
                          <div
                            style={{
                              display: "flex",
                              gap: 14,
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                              flexWrap: "wrap",
                              marginBottom: 10,
                            }}
                          >
                            <span>
                              <span style={{ color: "var(--text-muted)" }}>Season</span>{" "}
                              <strong style={{ color: "var(--text-primary)" }}>
                                {primary.proj.baseline.toFixed(1)}
                              </strong>{" "}
                              {STAT_UNIT[primary.stat]}
                            </span>
                            {primary.proj.last10 != null && primary.proj.last10 > 0 && (
                              <span>
                                <span style={{ color: "var(--text-muted)" }}>Last 10</span>{" "}
                                <strong style={{ color: "var(--text-primary)" }}>
                                  {primary.proj.last10.toFixed(1)}
                                </strong>{" "}
                                {STAT_UNIT[primary.stat]}
                              </span>
                            )}
                            {primary.proj.last5 != null && primary.proj.last5 > 0 && (
                              <span>
                                <span style={{ color: "var(--text-muted)" }}>Last 5</span>{" "}
                                <strong style={{ color: "var(--text-primary)" }}>
                                  {primary.proj.last5.toFixed(1)}
                                </strong>{" "}
                                {STAT_UNIT[primary.stat]}
                              </span>
                            )}
                            {primary.proj.last3 != null && primary.proj.last3 > 0 && (
                              <span>
                                <span style={{ color: "var(--text-muted)" }}>Last 3</span>{" "}
                                <strong style={{ color: "var(--text-primary)" }}>
                                  {primary.proj.last3.toFixed(1)}
                                </strong>{" "}
                                {STAT_UNIT[primary.stat]}
                              </span>
                            )}
                            {primary.stat === "points" && proj.primaryZone && (
                              <span>
                                <span style={{ color: "var(--text-muted)" }}>Primary zone</span>{" "}
                                <strong style={{ color: "var(--text-primary)" }}>
                                  {proj.primaryZone}
                                </strong>{" "}
                                ({Math.round(proj.primaryZoneShare * 100)}%)
                              </span>
                            )}
                          </div>
                          {primary.proj.factors.length === 0 ? (
                            <div style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                              Projection sits near {STAT_LABEL[primary.stat].toLowerCase()} baseline — no significant matchup adjustments for this prop.
                            </div>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                              {primary.proj.factors
                                // Hide near-zero factors. Calibration shrinks
                                // inverted/non-correlating factors to ~0 — but
                                // they still show up at literal 0.0 PPG which is
                                // visual noise. Threshold matches the analyzer's
                                // own minMag of 0.2 PPG for similar reasons.
                                .filter((f) => Math.abs(f.delta) >= 0.2)
                                .map((f, fi) => {
                                const positive = f.delta >= 0;
                                return (
                                  <div
                                    key={fi}
                                    style={{
                                      display: "flex",
                                      alignItems: "flex-start",
                                      gap: 8,
                                      fontSize: 12,
                                      lineHeight: 1.5,
                                    }}
                                  >
                                    <span
                                      style={{
                                        background: positive ? "var(--success-soft)" : "var(--danger-soft)",
                                        color: positive ? "var(--success)" : "var(--danger)",
                                        fontWeight: 700,
                                        fontSize: 10.5,
                                        padding: "2px 8px",
                                        borderRadius: 8,
                                        flexShrink: 0,
                                        fontVariantNumeric: "tabular-nums",
                                        border: `1px solid ${positive ? "var(--success-border)" : "var(--danger-border)"}`,
                                      }}
                                    >
                                      {positive ? "+" : ""}
                                      {f.delta.toFixed(1)}
                                    </span>
                                    <span style={{ color: "var(--text-primary)", opacity: 0.92 }}>
                                      <strong>{f.label}.</strong>{" "}
                                      <span style={{ color: "var(--text-secondary)" }}>{f.detail}</span>
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* Other Stat Leans — every qualifying stat for this
                        player except the primary headline pick. Each tile
                        is also clickable to open the last-5-games chart for
                        that stat. */}
                    {others.length > 0 && (
                      <div
                        style={{
                          marginTop: 14,
                          paddingTop: 12,
                          borderTop: "1px solid var(--border-subtle)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 10,
                        }}
                      >
                        <div
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            letterSpacing: 1.2,
                            textTransform: "uppercase",
                            color: "var(--text-secondary)",
                          }}
                        >
                          Other Stat Leans
                        </div>
                        {others.map((cand) => {
                          const bestLine = (cand.best.best.line ?? 0).toFixed(1);
                          const strength = strengthFromEdge(
                            cand.edgeAbs,
                            cand.stat,
                            cand.proj.marketSignal,
                          );
                          const pickText =
                            cand.best.side === "over"
                              ? `Take Over ${bestLine} ${STAT_UNIT[cand.stat]}`
                              : `Take Under ${bestLine} ${STAT_UNIT[cand.stat]}`;
                          return (
                            <div
                              key={cand.stat}
                              style={{
                                background: "color-mix(in srgb, var(--text-primary) 4%, transparent)",
                                borderRadius: 10,
                                padding: "10px 12px",
                                border: "1px solid var(--border-subtle)",
                              }}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "baseline",
                                  marginBottom: 6,
                                  flexWrap: "wrap",
                                  gap: 6,
                                }}
                              >
                                <span
                                  style={{
                                    fontSize: 11,
                                    fontWeight: 700,
                                    letterSpacing: 1,
                                    textTransform: "uppercase",
                                    color: "var(--accent)",
                                  }}
                                >
                                  {prettyMarket(STAT_TO_MARKET[cand.stat])}
                                </span>
                                <span
                                  style={{
                                    fontSize: 11,
                                    color: "var(--text-muted)",
                                  }}
                                >
                                  <span title={`Model band: ${cand.proj.low.toFixed(1)}–${cand.proj.high.toFixed(1)}`}>Model {cand.proj.mid.toFixed(1)}</span> · baseline {cand.proj.baseline.toFixed(1)}
                                </span>
                              </div>
                              <BookLineList
                                lines={cand.best.sorted}
                                bestBook={cand.best.best.book}
                                modelDisplay={cand.proj.mid.toFixed(1)}
                                edgeUnit={STAT_UNIT[cand.stat]}
                                edge={cand.best.edge}
                                side={cand.best.side}
                                renderLine={(l) => (l.line ?? 0).toFixed(1)}
                                marketSignal={cand.proj.marketSignal}
                                pickLabel={{
                                  text: pickText,
                                  strength,
                                  onClick: playerId
                                    ? () =>
                                        setChartTarget({
                                          playerId,
                                          playerName: p.name,
                                          stat: cand.stat,
                                          line: cand.best.best.line ?? 0,
                                          side: cand.best.side,
                                        })
                                    : undefined,
                                }}
                              />
                              {cand.proj.factors.length > 0 && (
                                <div
                                  style={{
                                    marginTop: 8,
                                    paddingTop: 8,
                                    borderTop: "1px dashed var(--border-subtle)",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: 5,
                                  }}
                                >
                                  {cand.proj.factors
                                    .filter((f) => Math.abs(f.delta) >= 0.2)
                                    .map((f, fi) => {
                                    const positive = f.delta >= 0;
                                    return (
                                      <div
                                        key={fi}
                                        style={{
                                          display: "flex",
                                          alignItems: "flex-start",
                                          gap: 8,
                                          fontSize: 11.5,
                                          lineHeight: 1.5,
                                        }}
                                      >
                                        <span
                                          style={{
                                            background: positive ? "var(--success-soft)" : "var(--danger-soft)",
                                            color: positive ? "var(--success)" : "var(--danger)",
                                            fontWeight: 700,
                                            fontSize: 10,
                                            padding: "2px 7px",
                                            borderRadius: 6,
                                            flexShrink: 0,
                                            fontVariantNumeric: "tabular-nums",
                                            border: `1px solid ${positive ? "var(--success-border)" : "var(--danger-border)"}`,
                                          }}
                                        >
                                          {positive ? "+" : ""}
                                          {f.delta.toFixed(2)}
                                        </span>
                                        <span style={{ color: "var(--text-secondary)" }}>
                                          <strong style={{ color: "var(--text-primary)" }}>{f.label}.</strong>{" "}
                                          {f.detail}
                                        </span>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        );
      })()}

      <div style={{ marginTop: 14, fontSize: 11, color: "var(--text-muted)", lineHeight: 1.5 }}>
        Best-value picks the book whose line gives you the most cushion in
        the model's preferred direction. <strong style={{ color: "var(--text-secondary)" }}>Edge</strong> is the gap
        between model projection and book line. This is informational, not
        betting advice.
      </div>

      {chartTarget && (
        <PlayerStatChartModal
          target={chartTarget}
          onClose={() => setChartTarget(null)}
        />
      )}
    </section>
  );
}

// Modal: shows the player's last 5 games for the requested stat as a
// vertical bar chart, with a horizontal reference line at the prop value.
// Bars above the line are green (would have hit OVER); below are red.
// Clicking the backdrop or the close button dismisses.
function PlayerStatChartModal({
  target,
  onClose,
}: {
  target: {
    playerId: string;
    playerName: string;
    stat: StatKind;
    line: number;
    side: "over" | "under";
  };
  onClose: () => void;
}) {
  const [games, setGames] = useState<PlayerRecentGame[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [windowSize, setWindowSize] = useState<5 | 10 | 20>(5);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErr(null);
    fetchPlayerRecentGames(target.playerId, windowSize)
      .then((r) => {
        if (!cancelled) setGames(r.data.games);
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
  }, [target.playerId, windowSize]);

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
      case "points": return g.points;
      case "rebounds": return g.rebounds;
      case "assists": return g.assists;
      case "threes": return g.threes;
      case "pra": return g.pra;
    }
  };

  // Hit/miss summary: how many of the last 5 games would have covered the
  // model's recommended side at the displayed line. Useful gut-check that
  // the lean isn't being driven by a single outlier.
  let hits = 0;
  if (games) {
    for (const g of games) {
      const v = statValue(g);
      if (target.side === "over" && v > target.line) hits++;
      if (target.side === "under" && v < target.line) hits++;
    }
  }

  // Render via portal so the modal escapes any ancestor that creates a
  // new containing block (e.g. an animated parent with `transform`, which
  // would otherwise position:fixed inside that ancestor's box instead of
  // the viewport — and look like "the page dims but the dialog is missing").
  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(2, 6, 23, 0.72)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "var(--bg-elevated)",
          color: "var(--text-primary)",
          border: "1px solid var(--border-strong)",
          borderRadius: 16,
          padding: "22px 24px",
          maxWidth: 540,
          width: "100%",
          boxShadow:
            "0 1px 2px rgba(0,0,0,0.25), 0 24px 60px -12px rgba(0,0,0,0.55), 0 0 0 1px var(--border-subtle)",
          backdropFilter: "blur(20px)",
          WebkitBackdropFilter: "blur(20px)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12, gap: 12 }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text-primary)", letterSpacing: "-0.01em" }}>
              {target.playerName}
            </div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 4 }}>
              {STAT_LABEL[target.stat]} · pick:{" "}
              <strong style={{ color: target.side === "over" ? "var(--success)" : "var(--danger)" }}>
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
                background: "color-mix(in srgb, var(--text-primary) 8%, transparent)",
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
          <div style={{ color: "var(--text-secondary)", fontSize: 13, padding: "20px 0" }}>
            Loading recent games…
          </div>
        )}
        {err && (
          <div className="lfg-error-banner" role="alert" style={{ marginTop: 8 }}>
            Couldn't load recent games: {err}
          </div>
        )}
        {games && games.length === 0 && !loading && (
          <div style={{ color: "var(--text-secondary)", fontSize: 13, padding: "20px 0" }}>
            No recent games on file for this player. The game log ingest may
            not have run yet for the current playoff window.
          </div>
        )}
        {games && games.length > 0 && (
          <>
            <RecentGamesChart
              games={games}
              line={target.line}
              side={target.side}
              statValue={statValue}
              statLabel={STAT_LABEL[target.stat]}
            />
            <div style={{ marginTop: 12, fontSize: 12, color: "var(--text-secondary)" }}>
              <strong style={{ color: "var(--text-primary)" }}>{hits}</strong> of {games.length}{" "}
              recent games would have hit{" "}
              <strong>{target.side === "over" ? "Over" : "Under"} {target.line.toFixed(1)}</strong>.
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
  const H = 200;
  const PAD_L = 32;
  // Right padding leaves room for the prop-line label OUTSIDE the plot
  // area, so the label never sits over a bar.
  const PAD_R = 56;
  const PAD_T = 12;
  const PAD_B = 36;
  const innerW = W - PAD_L - PAD_R;
  const innerH = H - PAD_T - PAD_B;
  // The API returns games newest-first. Render oldest→newest left to
  // right so time reads naturally in the chart (most recent game sits
  // on the right edge, next to "the prop line for tonight"). Hit
  // counters above this chart still use the original `games` array,
  // so the order flip is purely visual.
  const orderedGames = [...games].reverse();
  const values = orderedGames.map(statValue);
  const maxVal = Math.max(line, ...values, 1) * 1.1;
  const yFor = (v: number): number => PAD_T + innerH * (1 - v / maxVal);
  const barWidth = (innerW / orderedGames.length) * 0.7;
  const barGap = (innerW / orderedGames.length) * 0.3;
  const lineY = yFor(line);
  // Soft amber for the prop reference — readable against bars without the
  // neon-cyan accent dominating. Universally legible on both themes.
  const propLineColor = "var(--warn)";
  return (
    <svg width="100%" viewBox={`0 0 ${W} ${H}`} style={{ marginTop: 12 }}>
      {/* y-axis grid: 0, line, max. Theme via currentColor / opacity so the
          same SVG reads on light and dark shells. */}
      {[0, line / 2, line, (line + maxVal) / 2].filter((v) => v > 0 && v < maxVal).map((v, i) => (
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
      {/* y-axis label (max) */}
      <text x={4} y={yFor(maxVal) + 4} fontSize={9} fill="currentColor" opacity={0.55}>
        {maxVal.toFixed(0)}
      </text>
      <text x={4} y={yFor(0) + 4} fontSize={9} fill="currentColor" opacity={0.55}>
        0
      </text>
      {/* Reference line (the prop) — drawn BEFORE bars so it sits behind
          them. Where a bar exceeds the line, the bar covers the line; where
          a bar falls short, the line stays visible above the bar top. The
          label is parked in the right margin so it never overlaps a bar. */}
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
      {/* Bars. When the window is wide (10/20 games) the per-bar slot
          shrinks, so we thin out x-axis labels to avoid overlap — show
          every other label on 20 games, every label otherwise. The bar
          value (above the bar) is always shown. */}
      {orderedGames.map((g, i) => {
        const v = statValue(g);
        const x = PAD_L + i * (barWidth + barGap) + barGap / 2;
        const y = yFor(v);
        const h = innerH - (y - PAD_T);
        const covers = side === "over" ? v > line : v < line;
        const fill = covers ? "var(--success)" : "var(--danger)";
        const showXLabel = orderedGames.length <= 10 || i % 2 === 0;
        return (
          <g key={g.gameId}>
            <rect x={x} y={y} width={barWidth} height={h} fill={fill} rx={3} />
            <text
              x={x + barWidth / 2}
              y={y - 4}
              fontSize={games.length > 10 ? 9 : 11}
              fontWeight={700}
              fill={covers ? "var(--success)" : "var(--danger)"}
              textAnchor="middle"
            >
              {v}
            </text>
            {showXLabel && (
              <>
                <text
                  x={x + barWidth / 2}
                  y={H - PAD_B + 14}
                  fontSize={10}
                  fill="currentColor"
                  opacity={0.85}
                  textAnchor="middle"
                >
                  {g.isHome ? "vs" : "@"} {g.opponent}
                </text>
                <text
                  x={x + barWidth / 2}
                  y={H - PAD_B + 26}
                  fontSize={9}
                  fill="currentColor"
                  opacity={0.55}
                  textAnchor="middle"
                >
                  {new Date(g.date).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                </text>
              </>
            )}
          </g>
        );
      })}
      {/* statLabel kept for accessibility / future hover tooltips, not
          rendered to avoid clutter — the modal subtitle already names the
          stat right above the chart. */}
      <title>{statLabel} prop line {line.toFixed(1)}</title>
    </svg>
  );
}

// Compact chips that render to the right of "Model X · best edge Y" to
// summarize the consensus signals — multi-book agreement, sharp line
// movement, and expert-pick consensus from scraped articles. Each chip
// is one independent confirmation; when stacked they tell the user
// "model says this AND market AND experts agree (or disagree)."
//
// Visual hierarchy:
//   - green = supporting our pick (bullish for the lean)
//   - amber = mixed / conflicting signals
//   - red   = actively fading our pick
function ConsensusChips({
  signal,
}: {
  signal?: StatProjection["marketSignal"];
}): JSX.Element | null {
  if (!signal) return null;
  const chips: Array<{
    label: string;
    color: string;
    bg: string;
    title: string;
  }> = [];

  // (Multi-book agreement chip intentionally removed — Underdog and
  // PrizePicks are both DFS-style books that clone each other's lines,
  // so "2/2 books agree" was misleading low-signal noise. When real
  // sportsbook divergence data is available via OddsAPI we can revisit
  // and only render the chip when bookCount ≥ 3 with meaningful
  // spread between the books.)

  // 2. Sharp money chip. Line moved meaningfully (≥0.4) and the model
  //    is on the same side as the move = sharp money agrees. Or moved
  //    against us = sharp fade.
  if (signal.sharpAgreement === true) {
    chips.push({
      label: `📈 sharp ${signal.movementDelta != null && signal.movementDelta >= 0 ? "+" : ""}${signal.movementDelta?.toFixed(1)}`,
      color: "var(--success)",
      bg: "var(--success-soft)",
      title: `Line moved ${signal.movementDelta?.toFixed(1)} since first capture, in our direction. Sharp money is on the same side.`,
    });
  } else if (signal.sharpAgreement === false) {
    chips.push({
      label: `📉 fade ${signal.movementDelta != null && signal.movementDelta >= 0 ? "+" : ""}${signal.movementDelta?.toFixed(1)}`,
      color: "var(--danger)",
      bg: "var(--danger-soft)",
      title: `Line moved ${signal.movementDelta?.toFixed(1)} since first capture, AGAINST our pick. Sharp money is on the other side.`,
    });
  }

  // 3. Expert article chip. ≥2 independent sources agreeing = green
  //    confirmation; ≥2 sources disagreeing = red fade.
  const ea = signal.expertAgree ?? 0;
  const ed = signal.expertDisagree ?? 0;
  if (ea >= 2 && ea > ed) {
    chips.push({
      label: `✓ ${ea} expert${ea > 1 ? "s" : ""}`,
      color: "var(--success)",
      bg: "var(--success-soft)",
      title: signal.expertTopRationale
        ? `${ea} expert sources agree with model. Top rationale: "${signal.expertTopRationale}"`
        : `${ea} independent expert sources took the same side as the model.`,
    });
  } else if (ed >= 2 && ed > ea) {
    chips.push({
      label: `⚠ ${ed} fade`,
      color: "var(--danger)",
      bg: "var(--danger-soft)",
      title: signal.expertTopRationale
        ? `${ed} expert sources are fading the model. Top rationale: "${signal.expertTopRationale}"`
        : `${ed} independent expert sources took the opposite side of the model.`,
    });
  } else if (ea >= 1 && ea === ed) {
    chips.push({
      label: `· ${ea}v${ed} split`,
      color: "var(--warn)",
      bg: "var(--warn-soft)",
      title: `Experts are split: ${ea} on the model's side, ${ed} on the other.`,
    });
  }

  if (chips.length === 0) return null;
  return (
    <span
      style={{
        display: "inline-flex",
        gap: 6,
        flexWrap: "wrap",
        marginLeft: 8,
      }}
    >
      {chips.map((c, i) => (
        <span
          key={i}
          title={c.title}
          style={{
            fontSize: 10,
            fontWeight: 700,
            letterSpacing: 0.3,
            padding: "2px 7px",
            borderRadius: 10,
            background: c.bg,
            color: c.color,
            border: `1px solid ${c.color}33`,
            whiteSpace: "nowrap",
            cursor: "help",
          }}
        >
          {c.label}
        </span>
      ))}
    </span>
  );
}

// Component: render a list of book lines with the best one highlighted.
//
// `pickLabel` (when provided) replaces the abstract OVER/UNDER badge with
// an explicit "Take X +N" / "Take X -N" pick — much clearer for spreads
// where "DOG COVER" vs "FAV COVER" is confusing. For totals, OVER/UNDER
// already mean what they say (over the total / under the total), so we
// keep the original badge there.
function BookLineList({
  lines,
  bestBook,
  modelDisplay,
  edge,
  side,
  edgeUnit,
  renderLine,
  pickLabel,
  marketSignal,
}: {
  lines: BookLine[];
  bestBook: string;
  modelDisplay: string;
  edge: number;
  side: "over" | "under";
  edgeUnit: string;
  renderLine: (l: BookLine) => string;
  pickLabel?: {
    text: string;
    strength: "lean" | "moderate" | "strong";
    onClick?: () => void;
  };
  // Market + expert consensus signals — when present, chips render to
  // the right of "Model X · best edge Y" so the user sees at a glance
  // whether other sources are confirming or fading the model's read.
  marketSignal?: StatProjection["marketSignal"];
}) {
  const overallLean = leanFor(side === "over" ? edge : -edge, 1.5, 4);
  // When the caller provides an explicit pickLabel, use that; otherwise
  // fall back to the abstract OVER/UNDER badge.
  const usingPickLabel = !!pickLabel;
  // Map our internal strength tokens to readable labels.
  const friendlyStrength =
    pickLabel?.strength ??
    (overallLean.strength === "strong"
      ? "strong"
      : overallLean.strength === "medium"
      ? "moderate"
      : "lean");
  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
        {(() => {
          const isClickable = usingPickLabel && pickLabel.onClick;
          const inner = (
            <>
              {usingPickLabel ? pickLabel.text : overallLean.label}
              {(usingPickLabel || overallLean.label !== "PASS") && (
                <span style={{ opacity: 0.75, marginLeft: 6, fontSize: 10.5 }}>
                  {friendlyStrength}
                </span>
              )}
              {isClickable && (
                <span
                  style={{
                    opacity: 0.7,
                    marginLeft: 8,
                    fontSize: 10,
                    textTransform: "none",
                    letterSpacing: 0,
                    fontWeight: 600,
                  }}
                  aria-hidden
                >
                  ▸ last 5
                </span>
              )}
            </>
          );
          const badgeStyle: React.CSSProperties = {
            background: overallLean.bg,
            color: overallLean.color,
            fontWeight: 800,
            letterSpacing: 0.8,
            fontSize: 12,
            padding: "5px 11px",
            borderRadius: 14,
            textTransform: "uppercase",
            display: "inline-flex",
            alignItems: "center",
          };
          if (isClickable) {
            return (
              <button
                type="button"
                onClick={pickLabel.onClick}
                title="Click to see last 5 games for this stat"
                style={{
                  ...badgeStyle,
                  cursor: "pointer",
                  border: "none",
                  font: "inherit",
                }}
              >
                {inner}
              </button>
            );
          }
          return <span style={badgeStyle}>{inner}</span>;
        })()}
        <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
          Model <strong style={{ color: "var(--text-primary)" }}>{modelDisplay}</strong> · best edge{" "}
          <strong style={{ color: edge >= 0 ? "var(--success)" : "var(--danger)" }}>
            {edge >= 0 ? "+" : ""}
            {edge.toFixed(1)} {edgeUnit}
          </strong>
        </span>
        <ConsensusChips signal={marketSignal} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {lines.map((l, i) => {
          const isBest = l.book === bestBook && i === 0;
          return (
            <div
              key={`${l.book}-${i}`}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "6px 10px",
                background: isBest
                  ? "var(--success-soft)"
                  : "transparent",
                border: isBest
                  ? "1px solid var(--success-border)"
                  : "1px solid var(--border-subtle)",
                borderRadius: 6,
                fontSize: 12.5,
              }}
            >
              <span
                style={{
                  color: isBest ? "var(--success)" : "var(--text-secondary)",
                  fontWeight: isBest ? 700 : 500,
                }}
              >
                {l.book}
                {isBest && (
                  <span
                    style={{
                      marginLeft: 8,
                      fontSize: 9.5,
                      fontWeight: 800,
                      letterSpacing: 0.8,
                      background: "var(--success)",
                      color: "var(--bg-base)",
                      padding: "2px 6px",
                      borderRadius: 8,
                      verticalAlign: "middle",
                      textTransform: "uppercase",
                    }}
                  >
                    Best Value
                  </span>
                )}
              </span>
              <span
                style={{
                  fontWeight: isBest ? 800 : 600,
                  color: isBest ? "var(--success)" : "var(--text-primary)",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {renderLine(l)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ManualTotalCompare({
  modelTotal,
  manualTotal,
}: {
  modelTotal: number;
  manualTotal: number;
}) {
  const delta = modelTotal - manualTotal;
  const lean = leanFor(delta, 2, 6);
  return (
    <div style={{ marginTop: 8, fontSize: 12 }}>
      <span
        style={{
          background: lean.bg,
          color: lean.color,
          fontWeight: 800,
          letterSpacing: 0.6,
          fontSize: 11,
          padding: "3px 8px",
          borderRadius: 10,
          textTransform: "uppercase",
        }}
      >
        {lean.label}
      </span>
      <span style={{ marginLeft: 8, color: "var(--text-secondary)" }}>
        Model {modelTotal.toFixed(1)} vs {manualTotal.toFixed(1)} ({delta >= 0 ? "+" : ""}
        {delta.toFixed(1)})
      </span>
    </div>
  );
}

function ManualSpreadCompare({
  modelFavTeam,
  modelMarginAbs,
  manualFavTeam,
  manualPoints,
}: {
  modelFavTeam: string;
  modelMarginAbs: number;
  manualFavTeam: string;
  manualPoints: number;
}) {
  const sameSide = modelFavTeam === manualFavTeam;
  if (!sameSide) {
    return (
      <div style={{ marginTop: 8, fontSize: 12, color: "var(--danger)" }}>
        Model favors {modelFavTeam}, you entered {manualFavTeam} as favorite —
        strong lean on the underdog cover.
      </div>
    );
  }
  const delta = modelMarginAbs - manualPoints;
  const lean = leanFor(delta, 1.5, 4);
  return (
    <div style={{ marginTop: 8, fontSize: 12 }}>
      <span
        style={{
          background: lean.bg,
          color: lean.color,
          fontWeight: 800,
          letterSpacing: 0.6,
          fontSize: 11,
          padding: "3px 8px",
          borderRadius: 10,
          textTransform: "uppercase",
        }}
      >
        {lean.label === "OVER" ? "FAV COVER" : lean.label === "UNDER" ? "DOG COVER" : "PASS"}
      </span>
      <span style={{ marginLeft: 8, color: "var(--text-secondary)" }}>
        Model {modelFavTeam} −{modelMarginAbs.toFixed(1)} vs book{" "}
        {manualFavTeam} −{manualPoints.toFixed(1)}
      </span>
    </div>
  );
}

function canonClient(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.'"`\-]/g, "")
    .trim()
    .toLowerCase();
}

// Avatar inner: tries the NBA headshot first, swaps to a tinted player
// silhouette SVG if the URL is missing or the CDN 404s. The silhouette
// reads as a "portrait" rather than a name initial, which keeps the visual
// language consistent across players (player photo or stylized photo —
// never a text bubble).
function PlayerAvatar({
  name,
  headshotUrl,
  tintColor,
}: {
  name: string;
  headshotUrl: string | null;
  tintColor: string;
}) {
  const [failed, setFailed] = useState(false);
  const showImage = !!headshotUrl && !failed;
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        borderRadius: "50%",
        // NBA headshots ship with a light grey gradient backdrop baked into
        // the PNG, so the avatar circle uses a matching off-white so the
        // photo doesn't look cut out. The silhouette path also sits on
        // that surface in either theme.
        background: "#e2e8f0",
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {showImage ? (
        <img
          src={headshotUrl!}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "cover",
            objectPosition: "center 12%",
          }}
        />
      ) : (
        <SilhouetteSvg tint={tintColor} />
      )}
    </div>
  );
}

function SilhouetteSvg({ tint }: { tint: string }) {
  // Stylized basketball-player silhouette. Uses currentColor for the body
  // and a separate fill for the negative-space accent, both tinted by the
  // team color via inline styles so each tile feels custom.
  return (
    <svg
      viewBox="0 0 64 64"
      width="100%"
      height="100%"
      aria-hidden
      style={{ color: tint, display: "block" }}
    >
      {/* Soft team-color wash behind the figure */}
      <defs>
        <linearGradient id="silhouetteBg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={tint} stopOpacity="0.18" />
          <stop offset="100%" stopColor={tint} stopOpacity="0.05" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" fill="url(#silhouetteBg)" />
      {/* Head */}
      <circle cx="32" cy="24" r="11" fill="currentColor" opacity="0.85" />
      {/* Shoulders / torso */}
      <path
        d="M12 64 C12 47 21 38 32 38 C43 38 52 47 52 64 Z"
        fill="currentColor"
        opacity="0.85"
      />
    </svg>
  );
}

// Per-stat config for picking the headline player-prop bet. Edge thresholds
// are calibrated to roughly equivalent confidence levels across stats — a
// 1.5-point edge on points is similar in significance to a 0.4-three or
// 0.7-assist edge — so ranking by `edgeAbs / edgeThreshold` gives the
// "biggest relative edge" rather than always favoring points just because
// its raw numbers are larger.
const STAT_TO_MARKET: Record<StatKind, LineMarket> = {
  points: "player_points",
  rebounds: "player_rebounds",
  assists: "player_assists",
  threes: "player_threes",
  pra: "player_pra",
};
const STAT_EDGE_THRESHOLD: Record<StatKind, number> = {
  points: 1.5,
  rebounds: 0.8,
  assists: 0.7,
  threes: 0.4,
  pra: 2.0,
};
const STAT_STRENGTH_BANDS: Record<
  StatKind,
  { strong: number; moderate: number }
> = {
  points: { strong: 4, moderate: 2.5 },
  rebounds: { strong: 1.6, moderate: 1.0 },
  assists: { strong: 1.6, moderate: 1.0 },
  threes: { strong: 0.9, moderate: 0.6 },
  pra: { strong: 4.5, moderate: 3.0 },
};

// Compute the displayed strength tier given the absolute edge (model
// vs best book line) AND the market signal — multi-book consensus
// + line-movement vs first-capture. Two ways to upgrade beyond the
// raw edge band:
//   1. Heavy multi-book consensus (≥4 books within 0.5 of median)
//      → market is converged, model agreement with consensus is a
//      higher-confidence signal.
//   2. Sharp line movement in our direction (≥0.5 toward our pick
//      since first capture) → sharp money already pushed the line
//      our way; we're in the same boat as the people moving it.
// Each path can lift "lean" → "moderate" or "moderate" → "strong"
// when paired with a real edge (must already be at the moderate
// threshold to qualify for either upgrade — pure noise picks don't
// get promoted just because books agree).
//
// And a downgrade path: line moved AGAINST our model (sharp money
// disagrees) — drop strength one tier. We don't override edge entirely,
// just temper our confidence.
type MarketSignalForStrength = {
  bookCount?: number;
  booksAtConsensus?: number;
  movementDelta?: number | null;
  sharpAgreement?: boolean | null;
  expertAgree?: number;
  expertDisagree?: number;
} | null | undefined;

function strengthFromEdge(
  absEdge: number,
  stat: StatKind,
  market?: MarketSignalForStrength,
): "lean" | "moderate" | "strong" {
  const bands = STAT_STRENGTH_BANDS[stat];
  let tier: "lean" | "moderate" | "strong" =
    absEdge >= bands.strong ? "strong" : absEdge >= bands.moderate ? "moderate" : "lean";
  if (!market) return tier;

  // Book-agreement is intentionally NOT used to upgrade strength
  // anymore. The two free sources we capture (Underdog + PrizePicks)
  // are both DFS-style books that typically clone each other's lines,
  // so "2/2 books agree" carries almost no independent information.
  // Real sportsbook divergence (DK + FD + MGM disagreeing) would be a
  // signal — when that data flows in via OddsAPI we can revisit.
  const sharpFor = market.sharpAgreement === true;
  const sharpAgainst = market.sharpAgreement === false;
  const expertAgree = market.expertAgree ?? 0;
  const expertDisagree = market.expertDisagree ?? 0;
  // ≥2 distinct expert sources on our side = meaningful confirmation.
  // 1 source alone is roughly noise (could be a single hot take from
  // a low-effort poster). We require at least 2 independent picks
  // saying the same thing.
  const expertConfirms = expertAgree >= 2 && expertAgree > expertDisagree;
  // Heavy expert disagreement: 2+ sources on the OTHER side and they
  // outnumber the agreers. Treat as a "fade" signal — temper the tier.
  const expertFades = expertDisagree >= 2 && expertDisagree > expertAgree;

  // Upgrade: sharp line movement OR expert confirmation. Both are
  // independent confirmations; either alone (paired with a real edge)
  // is enough to lift a tier.
  const upgradeSignal = sharpFor || expertConfirms;
  if (tier === "moderate" && upgradeSignal) {
    tier = "strong";
  } else if (tier === "lean" && upgradeSignal) {
    tier = "moderate";
  }

  // Downgrade: line moved against us OR experts collectively fade us.
  // Either signal alone is enough to drop a tier.
  if (sharpAgainst || expertFades) {
    if (tier === "strong") tier = "moderate";
    else if (tier === "moderate") tier = "lean";
  }
  return tier;
}
const STAT_LABEL: Record<StatKind, string> = {
  points: "Points",
  rebounds: "Rebounds",
  assists: "Assists",
  threes: "Threes",
  pra: "PRA",
};
const STAT_UNIT: Record<StatKind, string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3PM",
  pra: "PRA",
};

function prettyMarket(m: LineMarket): string {
  switch (m) {
    case "player_points":
      return "PTS";
    case "player_rebounds":
      return "REB";
    case "player_assists":
      return "AST";
    case "player_threes":
      return "3PM";
    case "player_pra":
      return "PRA";
    default:
      return m;
  }
}

const labelStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: 1.2,
  textTransform: "uppercase",
  color: "var(--text-muted)",
};

const inputStyle: React.CSSProperties = {
  border: "1px solid var(--border-strong)",
  borderRadius: 6,
  padding: "6px 10px",
  fontSize: 13,
  background: "var(--surface)",
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
  fontFamily: "inherit",
};

const selectStyle: React.CSSProperties = {
  border: "1px solid var(--border-strong)",
  borderRadius: 6,
  padding: "6px 10px",
  fontSize: 13,
  background: "var(--surface)",
  color: "var(--text-primary)",
  cursor: "pointer",
  fontFamily: "inherit",
};
