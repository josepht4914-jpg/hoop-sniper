import { useEffect, useState } from "react";
import { useAuth } from "@clerk/clerk-react";
import { DocumentHead } from "../components/DocumentHead";
// Self-calibration / drift panel. Previously rendered on the public
// Dashboard + per-game matchup pages; May 2026 moved here so operator
// diagnostic copy stays out of the user-facing GUI.
import { ModelAccuracyPanel } from "./UpcomingGamesPage";

// Cross-origin API base. In production VITE_API_URL points at the Azure
// App Service backend; locally it's unset and we fall back to "" so the
// dev proxy / nginx (in Docker) handles `/api/*` routing.
const API_BASE = (import.meta.env.VITE_API_URL ?? "").replace(/\/$/, "");

interface PlayerResult {
  playerId: string;
  name: string;
  teamAbbr: string | null;
  // Which stat this row grades — points / rebounds / assists / threes / pra.
  // Falls back to "points" on cached rows that pre-date multi-stat grading.
  stat: "points" | "rebounds" | "assists" | "threes" | "pra";
  statLabel: string; // PTS / REB / AST / 3PM / PRA — display-ready
  modelLow: number;
  modelMid: number;
  modelHigh: number;
  modelLeaning: "over" | "under" | "neutral";
  actualPoints: number | null;
  hit: null | "in_range" | "above" | "below" | "dnp";
  gradedAgainstBaseline:
    | null
    | {
        line: number;
        lean: "over" | "under";
        result: "won" | "lost" | "push";
        strength: "lean" | "moderate" | "strong";
        edge: number;
        // "book" means we used the actual sportsbook line captured at pick
        // time; "baseline" means we fell back to the player's recent
        // season baseline because no live line was available. The frontend
        // shows a small chip indicator for baseline so users don't mistake
        // a proxy grade for a real ATS bet result.
        lineSource: "book" | "baseline";
        lineBook?: string;
      };
}

interface ResultRow {
  gameId: string;
  date: string;
  home: { abbreviation: string; name: string };
  away: { abbreviation: string; name: string };
  finalScore: { home: number; away: number; total: number };
  hadPrediction: boolean;
  total: null | {
    predicted: number;
    actual: number;
    error: number;
    referenceLine: number;
    lean: "over" | "under" | "neutral";
    result: "won" | "lost" | "push" | "no_pick";
  };
  spread: null | {
    favorite: string;
    dog: string;
    modelMargin: number;
    actualMargin: number;
    error: number;
    errorAbs: number;
    accuracy: "tight" | "close" | "loose";
    ats: null | {
      book: string;
      homeSpread: number;
      pickTeam: string;
      pickLine: number;
      edgePoints: number;
      result: "won" | "lost" | "push";
    };
  };
  moneyline: null | {
    pick: string;
    winProb: number;
    result: "won" | "lost";
  };
  players: PlayerResult[];
}

export function AdminPage() {
  // Admin auth (May 2026): we used to mint a separate 8-hour admin JWT
  // via POST /api/admin/login (username + ADMIN_PASSWORD env var).
  // Now the backend gates admin routes on Clerk auth + ADMIN_EMAILS
  // allowlist directly — the frontend just attaches the user's normal
  // Clerk session token. AdminRouteGuard in App.tsx ensures only
  // admin emails ever render this page; the backend independently
  // enforces the allowlist so the gate isn't only client-side.
  const { getToken } = useAuth();
  const [token, setToken] = useState<string>("");

  const [rows, setRows] = useState<ResultRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState("");
  const [days, setDays] = useState(7);
  const [error, setError] = useState("");
  // Per-action loading flags. Box-score refresh runs ~30s on full slate;
  // expert scrape can take 3-10 minutes. Without aria-busy + disabled,
  // an admin clicks the button, sees nothing happen, and clicks again —
  // which fires a second concurrent scrape that races the first.
  const [refreshingActuals, setRefreshingActuals] = useState(false);
  const [refreshingExperts, setRefreshingExperts] = useState(false);

  // Fetch a fresh Clerk JWT on mount, then refresh every 50s to stay
  // ahead of the ~60s Clerk token TTL. Without periodic refresh, an
  // admin who left this tab open for a minute would see every action
  // (Reload, Pull box scores, Refresh experts) start 401-ing.
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const t = await getToken().catch(() => null);
      if (!cancelled && t) setToken(t);
    };
    void refresh();
    const id = setInterval(() => void refresh(), 50_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [getToken]);

  useEffect(() => {
    if (token) loadResults(token, days);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Force-refresh path. Wraps Clerk's `getToken({ skipCache: true })`
  // to ask Clerk for a brand-new JWT even if the cached one is still
  // technically valid. Hooked into the error banner's "Try again"
  // button so a stuck token can be replaced without a full page
  // refresh. Returns the new token (also stuffs it into state so
  // the 50s interval is reset).
  async function forceRefreshToken(): Promise<string | null> {
    try {
      const t = await getToken({ skipCache: true });
      if (t) {
        setToken(t);
        return t;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function loadResults(authToken: string, windowDays: number) {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/api/admin/results?days=${windowDays}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401 || res.status === 403) {
        // 401 = Clerk JWT rejected by the backend (expired, bad
        // azp / issuer, signature mismatch — see verifyClerkJwt).
        // 403 = signed in but email isn't on ADMIN_EMAILS allowlist.
        // We read the response body so the admin sees the REAL
        // cause instead of a generic "session expired" — historically
        // we'd hide the actual error and force a page refresh, which
        // didn't help when the underlying cause was a config issue
        // (mismatched FRONTEND_URL, www vs apex, etc.).
        let backendDetail = "";
        try {
          const body = (await res.json()) as { error?: string };
          if (typeof body.error === "string") backendDetail = body.error;
        } catch {
          /* non-JSON body, fall through */
        }
        if (res.status === 401) {
          // Try ONE auto-retry with a force-refreshed token before
          // surfacing the error. Covers the common "Clerk cached an
          // about-to-expire token" case — by the time we render the
          // banner, getToken({ skipCache: true }) usually returns
          // a fresh JWT and the next request just works.
          const fresh = await forceRefreshToken();
          if (fresh && fresh !== authToken) {
            const retry = await fetch(
              `${API_BASE}/api/admin/results?days=${windowDays}`,
              { headers: { Authorization: `Bearer ${fresh}` } },
            );
            if (retry.ok) {
              const json = (await retry.json()) as { data: ResultRow[] };
              setRows(json.data);
              return;
            }
            // Retry also failed — fall through to error banner.
          }
        }
        setError(
          res.status === 401
            ? `Session rejected by the server${backendDetail ? ` (${backendDetail})` : ""}. Click "Try again" to fetch a fresh token.`
            : `Your account is not on the admin allowlist${backendDetail ? ` (${backendDetail})` : ""}.`,
        );
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data: ResultRow[] };
      setRows(json.data);
    } catch (e) {
      setError(`Failed to load: ${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  // Click handler for the "Try again" button in the error banner.
  // Force-refreshes the Clerk token, then re-runs loadResults. If
  // the token refresh fails outright, surfaces a clearer error.
  async function handleTryAgain() {
    setError("");
    const fresh = await forceRefreshToken();
    if (!fresh) {
      setError(
        "Clerk couldn't mint a new session token — your sign-in may have lapsed. Reload the page to sign back in.",
      );
      return;
    }
    void loadResults(fresh, days);
  }

  async function refreshActuals() {
    if (refreshingActuals) return;
    setRefreshingActuals(true);
    setRefreshMsg("Fetching latest box scores from NBA.com…");
    try {
      const res = await fetch(`${API_BASE}/api/admin/results/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ days }),
      });
      const json = (await res.json()) as { data: { rowsWritten: number; errors: string[] } };
      setRefreshMsg(
        `Wrote ${json.data.rowsWritten} player rows.${
          json.data.errors.length ? ` Errors: ${json.data.errors.join("; ")}` : ""
        }`,
      );
      await loadResults(token, days);
    } catch (e) {
      setRefreshMsg(`Refresh failed: ${(e as Error).message}`);
    } finally {
      setRefreshingActuals(false);
    }
  }

  // Manual trigger for the expert-consensus scrape. Useful when the
  // background scheduler is stuck (CLI subprocess issues, hot-reload
  // glitches) and the admin tab shows missing expert confirmations
  // on tonight's slate.
  async function refreshExperts() {
    if (refreshingExperts) return;
    setRefreshingExperts(true);
    setRefreshMsg("Scraping expert consensus (this may take ~3-10 min for full slate)…");
    try {
      const res = await fetch(`${API_BASE}/api/admin/expert-consensus/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as {
        data: Array<{ gameId: string; picksWritten: number; errors: string[] }>;
      };
      const totalPicks = json.data.reduce((s, r) => s + r.picksWritten, 0);
      const totalErrors = json.data.reduce((s, r) => s + r.errors.length, 0);
      setRefreshMsg(
        `Wrote ${totalPicks} expert picks across ${json.data.length} games.${
          totalErrors > 0 ? ` ${totalErrors} per-source errors.` : ""
        }`,
      );
    } catch (e) {
      setRefreshMsg(`Expert refresh failed: ${(e as Error).message}`);
    } finally {
      setRefreshingExperts(false);
    }
  }

  if (!token) {
    // Brief loading state while Clerk mints the JWT. Should resolve in
    // <300ms — AdminRouteGuard already verified the user is signed in
    // and on the admin allowlist before rendering this page, so the
    // token fetch is just paperwork.
    return (
      <div style={{ maxWidth: 380, margin: "60px auto", textAlign: "center" }}>
        <DocumentHead title="Admin" noIndex />
        <p style={{ color: "var(--text-muted)" }}>Authenticating…</p>
      </div>
    );
  }

  return (
    <div
      style={{
        maxWidth: 1200,
        margin: "0 auto",
        color: "var(--text-primary)",
      }}
    >
      <DocumentHead title="Admin · Picks vs Results" noIndex />
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 18,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h1 className="lfg-page-title">Recent Picks vs Results</h1>
          <div className="lfg-page-lead" style={{ marginTop: 4 }}>
            How the model's predictions stacked up against actual outcomes.
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <select
            value={days}
            onChange={(e) => setDays(parseInt(e.target.value, 10))}
            className="lfg-select"
            aria-label="Result window"
          >
            <option value={2}>Last 2 days</option>
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
          </select>
          <button
            type="button"
            onClick={() => loadResults(token, days)}
            disabled={loading}
            aria-busy={loading}
            className="lfg-btn lfg-btn--sm"
          >
            {loading ? "Loading…" : "Reload"}
          </button>
          <button
            type="button"
            onClick={refreshActuals}
            disabled={refreshingActuals}
            aria-busy={refreshingActuals}
            className="lfg-btn lfg-btn--primary lfg-btn--sm"
          >
            {refreshingActuals ? "Pulling…" : "↻ Pull box scores"}
          </button>
          <button
            type="button"
            onClick={refreshExperts}
            disabled={refreshingExperts}
            aria-busy={refreshingExperts}
            className="lfg-btn lfg-btn--ghost lfg-btn--sm"
            title="Scrape covers.com / reddit / bettingpros / etc. for tonight's expert picks. Slow (~3-10 min)."
          >
            {refreshingExperts ? "Scraping…" : "↻ Refresh experts"}
          </button>
          {/* Logout removed (May 2026): admin auth now flows through
              Clerk; sign out via the UserButton in the top nav. */}
        </div>
      </header>

      {refreshMsg && (
        <div className="lfg-info-banner" role="status" aria-live="polite" style={{ marginBottom: 12 }}>
          {refreshMsg}
        </div>
      )}

      {/* Self-calibration / model accuracy panel. Lives ONLY on the admin
          tab now — used to render on the public Dashboard and on the
          per-game matchup page. Shows rolling Brier, MAE, win-rate, and
          the per-feature context slopes the model is currently applying
          to its raw projections. */}
      <section style={{ marginBottom: 16 }}>
        <ModelAccuracyPanel />
      </section>

      {error && (
        <div
          className="lfg-error-banner"
          role="alert"
          style={{
            marginBottom: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <span style={{ flex: 1, minWidth: 200 }}>{error}</span>
          <button
            type="button"
            onClick={handleTryAgain}
            style={{
              appearance: "none",
              background: "var(--surface)",
              color: "var(--text-primary)",
              border: "1px solid var(--surface-border)",
              padding: "6px 12px",
              borderRadius: 6,
              cursor: "pointer",
              fontSize: "0.8rem",
              fontWeight: 600,
              fontFamily: "inherit",
            }}
          >
            Try again
          </button>
        </div>
      )}

      <SummaryStrip rows={rows} />

      <LineSourceHealth token={token} />

      <SocialVariantsPanel token={token} />

      <RedditDraftsPanel token={token} />

      <SubscribersPanel token={token} />

      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {rows.length === 0 && !loading && (
          <div className="lfg-empty">
            <div className="lfg-empty-title">No completed games with predictions</div>
            <div>
              Click <strong>↻ Pull box scores</strong> to fetch actuals from NBA.com for
              this window.
            </div>
          </div>
        )}
        {rows.map((r) => (
          <GameCard key={r.gameId} row={r} />
        ))}
      </div>
    </div>
  );
}

function SummaryStrip({ rows }: { rows: ResultRow[] }) {
  let totalWon = 0,
    totalLost = 0,
    totalPush = 0,
    totalNoPick = 0;
  let mlWon = 0,
    mlLost = 0;
  let marginErrSum = 0;
  let marginErrCount = 0;
  let atsWon = 0,
    atsLost = 0,
    atsPush = 0;
  let propsHit = 0,
    propsMissed = 0;
  // Per-tier prop tally so we can show "STRONG 12-3 (80%)" etc.
  const strongProps = { won: 0, lost: 0 };
  const modProps = { won: 0, lost: 0 };
  const leanProps = { won: 0, lost: 0 };
  for (const r of rows) {
    if (r.total) {
      if (r.total.result === "won") totalWon++;
      else if (r.total.result === "lost") totalLost++;
      else if (r.total.result === "push") totalPush++;
      else totalNoPick++;
    }
    if (r.moneyline) {
      if (r.moneyline.result === "won") mlWon++;
      else mlLost++;
    }
    if (r.spread) {
      marginErrSum += r.spread.errorAbs;
      marginErrCount++;
      if (r.spread.ats) {
        if (r.spread.ats.result === "won") atsWon++;
        else if (r.spread.ats.result === "lost") atsLost++;
        else atsPush++;
      }
    }
    for (const p of r.players) {
      // Headline counter intentionally only tallies picks graded against a
      // real captured sportsbook line ("book"). PROXY rows (graded against
      // a season-baseline because no live line was available at pick time)
      // are still shown in the per-game tile so users can see the model's
      // direction, but they don't pollute the strength-tier scoreboard with
      // grades that aren't real bets the user could have placed.
      if (p.gradedAgainstBaseline && p.gradedAgainstBaseline.lineSource === "book") {
        if (p.gradedAgainstBaseline.result === "won") propsHit++;
        else if (p.gradedAgainstBaseline.result === "lost") propsMissed++;
        const tier = p.gradedAgainstBaseline.strength;
        const slot = (
          tier === "strong" ? strongProps : tier === "moderate" ? modProps : leanProps
        );
        if (p.gradedAgainstBaseline.result === "won") slot.won++;
        else if (p.gradedAgainstBaseline.result === "lost") slot.lost++;
      }
    }
  }
  if (rows.length === 0) return null;
  const marginMae = marginErrCount > 0 ? marginErrSum / marginErrCount : 0;
  const hasAts = atsWon + atsLost + atsPush > 0;
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
        gap: 12,
        marginBottom: 16,
      }}
    >
      <SummaryTile label="Moneyline" wins={mlWon} losses={mlLost} accent="var(--info)" />
      <SummaryTile label="Total O/U" wins={totalWon} losses={totalLost} pushes={totalPush + totalNoPick} accent="var(--accent)" />
      {hasAts ? (
        <SummaryTile
          label="ATS (vs book)"
          wins={atsWon}
          losses={atsLost}
          pushes={atsPush}
          accent="var(--warn)"
        />
      ) : (
        <MetricTile
          label="Margin MAE"
          value={marginErrCount > 0 ? `${marginMae.toFixed(1)} pts` : "—"}
          sublabel={`${marginErrCount} graded · no line captured yet`}
          accent="var(--warn)"
        />
      )}
      <SummaryTile
        label="Player props"
        wins={propsHit}
        losses={propsMissed}
        accent="var(--success)"
        sublabel="vs live book lines"
        breakdown={[
          { label: "Strong", won: strongProps.won, lost: strongProps.lost, color: "var(--accent)" },
          { label: "Mod", won: modProps.won, lost: modProps.lost, color: "var(--info)" },
          { label: "Lean", won: leanProps.won, lost: leanProps.lost, color: "var(--text-muted)" },
        ]}
      />
    </div>
  );
}

function MetricTile({
  label,
  value,
  sublabel,
  accent,
}: {
  label: string;
  value: string;
  sublabel: string;
  accent: string;
}) {
  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 12,
        padding: "14px 16px",
        boxShadow: "var(--shadow-card)",
        borderTop: `3px solid ${accent}`,
      }}
    >
      <div className="lfg-eyebrow">{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
        {value}
      </div>
      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{sublabel}</div>
    </div>
  );
}

function SummaryTile({
  label,
  wins,
  losses,
  pushes,
  accent,
  sublabel,
  breakdown,
}: {
  label: string;
  wins: number;
  losses: number;
  pushes?: number;
  accent: string;
  sublabel?: string;
  breakdown?: { label: string; won: number; lost: number; color: string }[];
}) {
  const total = wins + losses + (pushes ?? 0);
  const wp = wins + losses > 0 ? Math.round((wins / (wins + losses)) * 100) : 0;
  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 12,
        padding: "14px 16px",
        boxShadow: "var(--shadow-card)",
        borderTop: `3px solid ${accent}`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          gap: 6,
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: 1.3,
          textTransform: "uppercase",
          color: "var(--text-muted)",
        }}
      >
        {label}
        {sublabel && (
          <span
            style={{
              fontSize: 9,
              fontWeight: 600,
              letterSpacing: 0.6,
              color: "var(--text-muted)",
              textTransform: "none",
            }}
          >
            · {sublabel}
          </span>
        )}
      </div>
      <div style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
        {wins}-{losses}
        {pushes ? `-${pushes}` : ""}
      </div>
      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
        {total > 0 ? `${wp}% · ${total} graded` : "no live-line picks graded yet"}
      </div>
      {breakdown && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 3,
            marginTop: 8,
            paddingTop: 8,
            borderTop: "1px dashed var(--border-subtle)",
          }}
        >
          {breakdown.map((b) => {
            const sample = b.won + b.lost;
            const pct = sample > 0 ? Math.round((b.won / sample) * 100) : 0;
            return (
              <div
                key={b.label}
                style={{
                  display: "grid",
                  gridTemplateColumns: "auto auto 1fr auto",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 11,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: b.color,
                    boxShadow: `0 0 4px ${b.color}`,
                  }}
                />
                <span style={{ color: "var(--text-secondary)", fontWeight: 600, fontSize: 10, letterSpacing: 0.4 }}>
                  {b.label}
                </span>
                <span style={{ color: "var(--text-muted)" }}>
                  {b.won}-{b.lost}
                </span>
                <span style={{ color: sample > 0 ? "var(--text-primary)" : "var(--text-muted)", fontWeight: 700 }}>
                  {sample > 0 ? `${pct}%` : "—"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function GameCard({ row: r }: { row: ResultRow }) {
  const dt = new Date(r.date).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
    timeZoneName: "short",
  });
  const homeWon = r.finalScore.home > r.finalScore.away;
  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 12,
        padding: "16px 20px",
        boxShadow: "var(--shadow-card)",
        color: "var(--text-primary)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          marginBottom: 12,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
          <div style={{ fontSize: 18, fontWeight: 700 }}>
            <span style={{ opacity: homeWon ? 0.55 : 1 }}>
              {r.away.abbreviation} {r.finalScore.away}
            </span>
            <span style={{ color: "var(--text-muted)", margin: "0 8px" }}>@</span>
            <span style={{ opacity: homeWon ? 1 : 0.55 }}>
              {r.home.abbreviation} {r.finalScore.home}
            </span>
          </div>
          <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
            Total <strong style={{ color: "var(--text-primary)" }}>{r.finalScore.total}</strong>
          </div>
        </div>
        <div style={{ color: "var(--text-muted)", fontSize: 12 }}>{dt}</div>
      </div>

      {!r.hadPrediction ? (
        <div style={{ color: "var(--text-muted)", fontSize: 13, paddingTop: 8 }}>
          No prediction snapshot was recorded for this game. Either the analyzer
          never ran before tipoff, or the prediction-recorder failed silently
          (most often the calibration version string outgrew the column width —
          fixed in May 2026; older games stay un-graded).
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
            gap: 12,
            marginBottom: 12,
          }}
        >
          {r.moneyline && (
            <PickTile
              label="Moneyline"
              pick={`${r.moneyline.pick} ML (${r.moneyline.winProb}%)`}
              outcome={r.moneyline.result}
            />
          )}
          {r.total && (
            <PickTile
              label="Total"
              pick={
                r.total.lean === "neutral"
                  ? `Model ${r.total.predicted} (no lean)`
                  : `${r.total.lean === "over" ? "Over" : "Under"} ${r.total.referenceLine} · model ${r.total.predicted}`
              }
              actualLabel={`Actual ${r.total.actual} · ${signed(r.total.error)} model error`}
              outcome={r.total.result}
            />
          )}
          {r.spread && r.spread.ats ? (
            <PickTile
              label={`Spread / ATS · ${r.spread.ats.book}`}
              pick={`${r.spread.ats.pickTeam} ${signedLine(r.spread.ats.pickLine)} · model: ${r.spread.favorite} by ${r.spread.modelMargin}`}
              actualLabel={`Actual ${signedAbbr(r.spread.actualMargin, r.home.abbreviation, r.away.abbreviation)} · edge ${r.spread.ats.edgePoints} pts at pick time`}
              outcome={r.spread.ats.result}
            />
          ) : r.spread ? (
            <PickTile
              label="Margin (no line captured)"
              pick={`Model: ${r.spread.favorite} by ${r.spread.modelMargin}`}
              actualLabel={`Actual ${signedAbbr(r.spread.actualMargin, r.home.abbreviation, r.away.abbreviation)} · ${signed(r.spread.error)} model error`}
              outcome={accuracyToOutcome(r.spread.accuracy)}
              outcomeText={r.spread.accuracy.toUpperCase()}
            />
          ) : null}
        </div>
      )}

      <div>
        <div className="lfg-eyebrow" style={{ marginBottom: 8 }}>
          Player Projections vs Actual
        </div>
        {r.players.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {r.players.map((p) => (
              <PlayerRow key={p.playerId} p={p} />
            ))}
          </div>
        ) : (
          <div
            style={{
              fontSize: 12,
              color: "var(--text-muted)",
              fontStyle: "italic",
              padding: "8px 4px",
            }}
          >
            No per-player projections were generated for this game (matchup
            analysis not run before tip-off, or game finished outside our
            ingest window).
          </div>
        )}
      </div>
    </div>
  );
}

function PickTile({
  label,
  pick,
  actualLabel,
  outcome,
  outcomeText,
}: {
  label: string;
  pick: string;
  actualLabel?: string;
  outcome: "won" | "lost" | "push" | "no_pick";
  outcomeText?: string;
}) {
  const palette: Record<string, { bg: string; color: string; text: string }> = {
    won: { bg: "var(--success-soft)", color: "var(--success)", text: "WON" },
    lost: { bg: "var(--danger-soft)", color: "var(--danger)", text: "LOST" },
    push: { bg: "var(--surface-2)", color: "var(--text-secondary)", text: "PUSH" },
    no_pick: { bg: "var(--surface-2)", color: "var(--text-muted)", text: "NO PICK" },
  };
  const p = { ...palette[outcome], text: outcomeText ?? palette[outcome].text };
  return (
    <div
      style={{
        background: "var(--surface-alt)",
        border: "1px solid var(--surface-border)",
        borderRadius: 10,
        padding: "10px 12px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4, gap: 8, flexWrap: "wrap" }}>
        <span className="lfg-eyebrow">{label}</span>
        <span
          style={{
            background: p.bg,
            color: p.color,
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: 0.6,
            padding: "2px 8px",
            borderRadius: 10,
          }}
        >
          {p.text}
        </span>
      </div>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>{pick}</div>
      {actualLabel && <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>{actualLabel}</div>}
    </div>
  );
}

function PlayerRow({ p }: { p: PlayerResult }) {
  const dnp = p.hit === "dnp";
  // Point-estimate error: actual minus the model's mid prediction. Positive
  // means the player exceeded what the model expected, negative means they
  // came up short. Tier thresholds are stat-aware so a 1-rebound miss
  // doesn't read the same as a 1-point miss.
  const error = !dnp && p.actualPoints != null ? p.actualPoints - p.modelMid : null;
  const errTiers: Record<PlayerResult["stat"], { tight: number; close: number }> = {
    points: { tight: 3, close: 6 },
    rebounds: { tight: 2, close: 4 },
    assists: { tight: 2, close: 3.5 },
    threes: { tight: 1, close: 2 },
    pra: { tight: 4, close: 8 },
  };
  const errCfg = errTiers[p.stat] ?? errTiers.points;
  const errorTier: "tight" | "close" | "loose" | null =
    error == null
      ? null
      : Math.abs(error) <= errCfg.tight
        ? "tight"
        : Math.abs(error) <= errCfg.close
          ? "close"
          : "loose";
  const errorChip: { bg: string; color: string; label: string } | null =
    errorTier === "tight"
      ? { bg: "var(--success-soft)", color: "var(--success)", label: "TIGHT" }
      : errorTier === "close"
        ? { bg: "var(--warn-soft)", color: "var(--warn)", label: "CLOSE" }
        : errorTier === "loose"
          ? { bg: "var(--danger-soft)", color: "var(--danger)", label: "LOOSE" }
          : null;
  const propResult = p.gradedAgainstBaseline?.result ?? null;
  // Strength tier color coding. Same green/amber/gray palette as the
  // Best Bets page so a STRONG pick reads as a strong pick everywhere
  // — green = high confidence, amber = middling, gray = low. Declared
  // BEFORE propTag because propTag inherits its color.
  const strengthChip = p.gradedAgainstBaseline
    ? {
        strong: {
          bg: "color-mix(in srgb, #16a34a 22%, transparent)",
          color: "#16a34a",
          label: "STRONG",
        },
        moderate: {
          bg: "color-mix(in srgb, #d97706 22%, transparent)",
          color: "#d97706",
          label: "MOD",
        },
        lean: {
          bg: "color-mix(in srgb, #94a3b8 18%, transparent)",
          color: "#64748b",
          label: "LEAN",
        },
      }[p.gradedAgainstBaseline.strength]
    : null;
  // Prop result tag — green for WIN, red for LOSS, gray for PUSH.
  // Same green=good / red=bad pattern as the over/under pills on
  // the player props tab. Strength tier coloring stays on its own
  // dedicated chip; the result tag uses outcome coloring so the
  // user can scan won/lost rows at a glance.
  const propTag =
    propResult === "won"
      ? {
          bg: "var(--success-soft)",
          color: "var(--success)",
          text: "PROP WON",
        }
      : propResult === "lost"
        ? {
            bg: "var(--danger-soft)",
            color: "var(--danger)",
            text: "PROP LOST",
          }
        : propResult === "push"
          ? {
              bg: "var(--surface-2)",
              color: "var(--text-secondary)",
              text: "PUSH",
            }
          : null;
  // Tint each picked row with the same color family as its strength chip
  // (lean → slate, moderate → blue, strong → purple). Reads like "stronger
  // pick = stronger color" at a glance, and reinforces the chip color so
  // the eye groups them together.
  const tierColor = strengthChip?.bg ?? null;
  // Stat-chip color so PTS / REB / AST / 3PM / PRA rows are visually
  // distinct at a glance. Tints are deliberately low-saturation since the
  // tier color (lean / moderate / strong) is already doing the heavy
  // visual work on the row background.
  const statTints: Record<PlayerResult["stat"], { bg: string; color: string }> = {
    points: { bg: "var(--info-soft)", color: "var(--info)" },
    rebounds: { bg: "var(--accent-soft)", color: "var(--accent)" },
    assists: { bg: "var(--accent-soft)", color: "var(--accent)" },
    threes: { bg: "var(--warn-soft)", color: "var(--warn)" },
    pra: { bg: "var(--surface-2)", color: "var(--text-secondary)" },
  };
  const statTint = statTints[p.stat] ?? statTints.points;
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) 56px 60px 60px 110px 70px 180px",
        alignItems: "center",
        gap: 10,
        background: tierColor
          ? `color-mix(in srgb, ${tierColor} 7%, var(--surface-alt))`
          : "var(--surface-alt)",
        borderRadius: 8,
        padding: "8px 12px",
        fontSize: 13,
        borderLeft: tierColor ? `3px solid ${tierColor}` : "3px solid transparent",
        color: "var(--text-primary)",
      }}
    >
      <div>
        <span style={{ fontWeight: 600 }}>{p.name}</span>
        {p.teamAbbr && <span style={{ color: "var(--text-muted)", marginLeft: 8, fontSize: 11 }}>{p.teamAbbr}</span>}
      </div>
      {/* Stat tag — tells you which prop type this row is grading. */}
      <div style={{ textAlign: "center" }}>
        <span
          style={{
            background: statTint.bg,
            color: statTint.color,
            padding: "3px 8px",
            borderRadius: 8,
            fontSize: 10,
            fontWeight: 800,
            letterSpacing: 0.7,
            border: `1px solid ${statTint.color}33`,
          }}
        >
          {p.statLabel}
        </span>
      </div>
      {/* Single-number point estimate replaces the old low–high range. */}
      <div style={{ textAlign: "center", fontVariantNumeric: "tabular-nums" }}>
        <div style={{ color: "var(--text-muted)", fontSize: 10, textTransform: "uppercase", letterSpacing: 0.6 }}>Model</div>
        <div style={{ fontWeight: 700 }} title={`Range was ${p.modelLow.toFixed(1)}–${p.modelHigh.toFixed(1)}`}>
          {p.modelMid.toFixed(1)}
        </div>
      </div>
      <div style={{ textAlign: "center", fontVariantNumeric: "tabular-nums" }}>
        <div style={{ color: "var(--text-muted)", fontSize: 10, textTransform: "uppercase", letterSpacing: 0.6 }}>Actual</div>
        <div style={{ fontWeight: 700 }}>
          {dnp
            ? "DNP"
            : p.actualPoints != null
              ? p.actualPoints
              : <span style={{ color: "var(--text-muted)", fontWeight: 500, fontSize: 11 }}>Pending</span>}
        </div>
      </div>
      {/* Point-estimate error chip. Replaces the in-range / above-high band check. */}
      <div style={{ textAlign: "center" }}>
        {dnp ? (
          <span
            style={{
              background: "var(--surface-2)",
              color: "var(--text-secondary)",
              padding: "3px 8px",
              borderRadius: 10,
              fontSize: 10.5,
              fontWeight: 700,
              letterSpacing: 0.6,
            }}
          >
            DNP
          </span>
        ) : errorChip && error != null ? (
          <span
            style={{
              background: errorChip.bg,
              color: errorChip.color,
              padding: "3px 8px",
              borderRadius: 10,
              fontSize: 10.5,
              fontWeight: 700,
              letterSpacing: 0.6,
            }}
            title={`|actual - model| = ${Math.abs(error).toFixed(1)}; tier: tight ≤3, close ≤6, loose >6`}
          >
            {errorChip.label}
            <span style={{ opacity: 0.85, marginLeft: 5, fontWeight: 500 }}>
              {error >= 0 ? "+" : ""}
              {error.toFixed(1)}
            </span>
          </span>
        ) : null}
      </div>
      {/* Strength tier — shows whether this prop was a STRONG / MOD / LEAN call. */}
      <div style={{ textAlign: "center" }}>
        {strengthChip && p.gradedAgainstBaseline ? (
          <span
            style={{
              background: strengthChip.bg,
              color: strengthChip.color,
              padding: "3px 8px",
              borderRadius: 10,
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 0.7,
            }}
            title={`Model deviated ${Math.abs(p.gradedAgainstBaseline.edge).toFixed(1)} pts from recent baseline (${p.gradedAgainstBaseline.line.toFixed(1)}). Tiers: STRONG ≥2 pts off baseline, MOD ≥1, LEAN <1.`}
          >
            {strengthChip.label}
          </span>
        ) : (
          <span style={{ color: "var(--text-muted)", fontSize: 10.5 }}>—</span>
        )}
      </div>
      <div style={{ textAlign: "right" }}>
        {propTag && p.gradedAgainstBaseline ? (
          // inline-flex + nowrap keeps the result word ("PROP LOST"),
          // the lean ("· O 13.4") and the source sub-chip ("BOOK"/
          // "PROXY") on one line. Without this, narrow column widths
          // and the longer "PROP LOST" text were wrapping the chip
          // onto two rows in dark mode.
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              whiteSpace: "nowrap",
              background: propTag.bg,
              color: propTag.color,
              border: `1px solid color-mix(in srgb, ${propTag.color} 35%, transparent)`,
              padding: "3px 8px",
              borderRadius: 10,
              fontSize: 10.5,
              fontWeight: 700,
              letterSpacing: 0.6,
            }}
            title={
              p.gradedAgainstBaseline.lineSource === "book"
                ? `Graded against the live ${p.gradedAgainstBaseline.lineBook ?? "sportsbook"} line at pick time.`
                : "No live sportsbook line was captured at pick time (PrizePicks blocked / OddsAPI unconfigured), so this row is graded against the player's recent season average as a proxy. Read with that caveat."
            }
          >
            <span>{propTag.text}</span>
            <span style={{ opacity: 0.85, fontWeight: 500 }}>
              · {p.gradedAgainstBaseline.lean === "over" ? "O" : "U"} {p.gradedAgainstBaseline.line.toFixed(1)}
            </span>
            <span
              style={{
                fontSize: 9,
                fontWeight: 800,
                letterSpacing: 0.4,
                padding: "1px 5px",
                borderRadius: 6,
                background: p.gradedAgainstBaseline.lineSource === "book"
                  ? "color-mix(in srgb, currentColor 16%, transparent)"
                  : "var(--warn-soft)",
                color: p.gradedAgainstBaseline.lineSource === "book"
                  ? "currentColor"
                  : "var(--warn)",
              }}
            >
              {p.gradedAgainstBaseline.lineSource === "book"
                ? (p.gradedAgainstBaseline.lineBook?.slice(0, 3).toUpperCase() ?? "BOOK")
                : "PROXY"}
            </span>
          </span>
        ) : (
          <span style={{ color: "var(--text-muted)", fontSize: 11 }}>no lean</span>
        )}
      </div>
    </div>
  );
}

function signed(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(1)}`;
}
function signedLine(n: number): string {
  // Sportsbook convention: negative for favorite (already negative), explicit
  // "+" for the dog. e.g. -11.5 stays "−11.5", +11.5 prints as "+11.5".
  return n < 0 ? `−${Math.abs(n).toFixed(1)}` : `+${n.toFixed(1)}`;
}
function accuracyToOutcome(a: "tight" | "close" | "loose"): "won" | "push" | "lost" {
  return a === "tight" ? "won" : a === "close" ? "push" : "lost";
}
function signedAbbr(margin: number, homeAbbr: string, awayAbbr: string): string {
  if (margin === 0) return "TIE";
  return margin > 0
    ? `${homeAbbr} by ${margin}`
    : `${awayAbbr} by ${Math.abs(margin)}`;
}

// Email-gate signups panel — operator's view of who's coming in. Top-line
// totals (today / 7d / returning) plus a scrollable list with copy-on-click
// so retention follow-ups are one click away.
interface SubscriberRow {
  id: string;
  email: string;
  firstSeenAt: string;
  lastSeenAt: string;
  visits: number;
  source: string | null;
}
interface SubscriberSummary {
  subscribers: SubscriberRow[];
  totals: { total: number; last24h: number; last7d: number; returning: number };
}

// Line Source Health (added May 2026 — moved here from the public
// matchup page). Surfaces upstream-provider error sentinels (Underdog
// blocked, SportsGameOdds key missing, OddsAPI quota exhausted, etc.)
// in one place where operators check infrastructure health on
// purpose. Public matchup page no longer renders any of this — even
// for admin users — to keep prop research clean.
//
// Implementation: pull tonight's slate, fetch `/api/games/:id/lines`
// for the first up-to-3 games (the error sentinels are typically
// global to the slate, so a small sample covers the picture), then
// aggregate distinct error sentinels with human-readable messages.
interface LineErrorSummary {
  source: string;
  count: number;
  message: string;
  raw: string;
}
function LineSourceHealth({ token }: { token: string }) {
  void token; // not used yet — current /api/games/upcoming and /lines
              // are paid-tier endpoints reachable with a Clerk session.
              // If a future /api/admin/line-source-status endpoint
              // appears, swap to that for cheaper / more aggregated data.
  const [errors, setErrors] = useState<LineErrorSummary[]>([]);
  const [status, setStatus] = useState<"loading" | "healthy" | "degraded" | "error">("loading");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setStatusMsg("");
    (async () => {
      try {
        const upRes = await fetch(`${API_BASE}/api/games/upcoming`, {
          credentials: "include",
        });
        if (!upRes.ok) throw new Error(`upcoming: ${upRes.status}`);
        const upcoming = (await upRes.json()) as {
          data: Array<{ id: string; date: string }>;
        };
        if (cancelled) return;
        const sample = (upcoming.data ?? []).slice(0, 3);
        if (sample.length === 0) {
          setStatus("healthy");
          setStatusMsg("No upcoming games in window — line sources idle.");
          setErrors([]);
          return;
        }
        const aggregated = new Map<string, LineErrorSummary>();
        const KNOWN: Record<string, { source: string; message: string }> = {
          odds_api_quota_exhausted: {
            source: "OddsAPI",
            message: "Free-tier quota exhausted for this billing cycle. Spread/total/h2h lines paused until rollover.",
          },
          odds_api_unconfigured: {
            source: "OddsAPI",
            message: "API key not set. Add ODDS_API_KEY to .env to enable spread/total/h2h ingestion.",
          },
          prizepicks_blocked: {
            source: "PrizePicks",
            message: "Cloudflare blocking server requests. Falling back to Underdog for player props.",
          },
          underdog_blocked: {
            source: "Underdog",
            message: "Rate-limited or IP-blocked. Player props unavailable until block clears (retry hourly).",
          },
          sgo_no_api_key: {
            source: "SportsGameOdds",
            message: "API key not set. SGO is an optional aggregator — other sources still cover the slate.",
          },
          sgo_blocked: {
            source: "SportsGameOdds",
            message: "Provider currently blocking server. Other sources still cover the slate; retry hourly.",
          },
        };
        let totalGames = 0;
        for (const g of sample) {
          totalGames++;
          const linesRes = await fetch(`${API_BASE}/api/games/${g.id}/lines`, {
            credentials: "include",
          });
          if (!linesRes.ok) continue;
          const json = (await linesRes.json()) as {
            data: { errors: string[] } | null;
          };
          for (const e of json.data?.errors ?? []) {
            // Suppress informational/non-actionable noise.
            if (e.startsWith("underdog_stale_") || e.startsWith("stale_age_ms=")) continue;
            if (/draftkings|cloudflare/i.test(e) && !KNOWN[e]) continue;
            const known = KNOWN[e];
            const key = e;
            const entry = aggregated.get(key) ?? {
              source: known?.source ?? "Unknown",
              count: 0,
              message: known?.message ?? e,
              raw: e,
            };
            entry.count++;
            aggregated.set(key, entry);
          }
        }
        if (cancelled) return;
        const list = [...aggregated.values()].sort((a, b) => b.count - a.count);
        setErrors(list);
        if (list.length === 0) {
          setStatus("healthy");
          setStatusMsg(`All line sources healthy across ${totalGames} sampled game${totalGames === 1 ? "" : "s"}.`);
        } else {
          setStatus("degraded");
          setStatusMsg(
            `${list.length} distinct issue${list.length === 1 ? "" : "s"} across ${totalGames} sampled game${totalGames === 1 ? "" : "s"}.`,
          );
        }
      } catch (err) {
        if (cancelled) return;
        setStatus("error");
        setStatusMsg((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const accentColor =
    status === "healthy"
      ? "var(--success, #16a34a)"
      : status === "degraded"
        ? "var(--warning, #d97706)"
        : status === "error"
          ? "var(--danger, #dc2626)"
          : "var(--text-muted)";

  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 12,
        padding: "14px 16px",
        marginBottom: 16,
        boxShadow: "var(--shadow-card)",
        borderTop: `3px solid ${accentColor}`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          marginBottom: errors.length > 0 ? 10 : 0,
        }}
      >
        <div>
          <div className="lfg-eyebrow" style={{ marginBottom: 4 }}>
            Line source health
          </div>
          <div style={{ fontSize: 13, color: "var(--text-primary)" }}>
            {status === "loading" && "Checking upstream providers…"}
            {status !== "loading" && statusMsg}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setRefreshKey((k) => k + 1)}
          className="lfg-btn lfg-btn--ghost lfg-btn--sm"
          disabled={status === "loading"}
          aria-busy={status === "loading"}
        >
          {status === "loading" ? "Checking…" : "↻ Recheck"}
        </button>
      </div>
      {errors.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {errors.map((e) => (
            <div
              key={e.raw}
              style={{
                display: "flex",
                gap: 10,
                fontSize: 13,
                padding: "6px 10px",
                background: "var(--surface-2)",
                borderRadius: 6,
              }}
            >
              <span
                style={{
                  fontWeight: 600,
                  color: "var(--text-primary)",
                  minWidth: 110,
                }}
              >
                {e.source}
                {e.count > 1 && (
                  <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                    {" "}
                    ×{e.count}
                  </span>
                )}
              </span>
              <span style={{ color: "var(--text-muted)" }}>{e.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SubscribersPanel({ token }: { token: string }) {
  const [data, setData] = useState<SubscriberSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/api/admin/subscribers`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => {
        if (!r.ok) throw new Error(`Status ${r.status}`);
        return r.json() as Promise<{ data: SubscriberSummary }>;
      })
      .then((r) => {
        if (!cancelled) setData(r.data);
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (!data && !error) return null;

  const exportCsv = (): void => {
    if (!data) return;
    const rows = [
      ["email", "first_seen_at", "last_seen_at", "visits", "source"],
      ...data.subscribers.map((s) => [
        s.email,
        s.firstSeenAt,
        s.lastSeenAt,
        String(s.visits),
        s.source ?? "",
      ]),
    ];
    const csv = rows
      .map((r) => r.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `subscribers_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 12,
        padding: "14px 16px",
        marginBottom: 16,
        boxShadow: "var(--shadow-card)",
        borderTop: "3px solid var(--accent)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <div className="lfg-eyebrow" style={{ marginBottom: 4 }}>
            Email gate signups
          </div>
          {error ? (
            <div className="lfg-error-banner" role="alert">
              Couldn't load subscribers: {error}
            </div>
          ) : data ? (
            <div style={{ display: "flex", alignItems: "baseline", gap: 14, flexWrap: "wrap" }}>
              <span style={{ fontSize: 22, fontWeight: 800, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
                {data.totals.total}
              </span>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                <strong style={{ color: "var(--text-primary)" }}>{data.totals.last24h}</strong> in 24h ·{" "}
                <strong style={{ color: "var(--text-primary)" }}>{data.totals.last7d}</strong> this week ·{" "}
                <strong style={{ color: "var(--text-primary)" }}>{data.totals.returning}</strong> returning
              </span>
            </div>
          ) : null}
        </div>
        {data && data.subscribers.length > 0 && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="lfg-btn lfg-btn--sm"
            >
              {open ? "Hide list" : "Show list"}
            </button>
            <button type="button" onClick={exportCsv} className="lfg-btn lfg-btn--sm">
              Export CSV
            </button>
          </div>
        )}
      </div>
      {copyError && (
        <div
          className="lfg-error-banner"
          role="alert"
          aria-live="polite"
          style={{ marginTop: 10 }}
        >
          {copyError}
        </div>
      )}
      {open && data && (
        <div
          style={{
            marginTop: 12,
            paddingTop: 12,
            borderTop: "1px solid var(--surface-border)",
            maxHeight: 320,
            overflowY: "auto",
          }}
        >
          {data.subscribers.length === 0 ? (
            <div style={{ color: "var(--text-muted)", fontSize: 13, padding: 8 }}>
              No signups yet. Share the link to start collecting.
            </div>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1.6fr) auto auto auto auto",
                gap: 10,
                fontSize: 12,
                fontVariantNumeric: "tabular-nums",
                color: "var(--text-secondary)",
              }}
            >
              <div className="lfg-eyebrow">Email</div>
              <div className="lfg-eyebrow">First seen</div>
              <div className="lfg-eyebrow">Last seen</div>
              <div className="lfg-eyebrow" style={{ textAlign: "right" }}>Visits</div>
              <div className="lfg-eyebrow">Source</div>
              {data.subscribers.map((s) => (
                <SubscriberRow
                  key={s.id}
                  s={s}
                  copied={copied === s.email}
                  onCopy={() => {
                    if (!navigator.clipboard) {
                      setCopyError(
                        "Clipboard isn't available in this browser. Select the email and copy manually.",
                      );
                      return;
                    }
                    navigator.clipboard
                      .writeText(s.email)
                      .then(() => {
                        setCopied(s.email);
                        setCopyError(null);
                        setTimeout(() => setCopied((c) => (c === s.email ? null : c)), 1500);
                      })
                      .catch((err: unknown) => {
                        setCopyError(
                          `Couldn't copy email: ${err instanceof Error ? err.message : "permission denied"}`,
                        );
                      });
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SubscriberRow({
  s,
  copied,
  onCopy,
}: {
  s: SubscriberRow;
  copied: boolean;
  onCopy: () => void;
}) {
  const fmt = (iso: string): string =>
    new Date(iso).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  return (
    <>
      <button
        type="button"
        onClick={onCopy}
        title="Click to copy email"
        style={{
          textAlign: "left",
          background: copied ? "var(--success-soft)" : "transparent",
          border: "none",
          padding: "6px 8px",
          borderRadius: 6,
          color: copied ? "var(--success)" : "var(--text-primary)",
          fontWeight: 600,
          cursor: "pointer",
          fontSize: 12.5,
          fontFamily: "inherit",
        }}
      >
        {copied ? "Copied!" : s.email}
      </button>
      <span style={{ padding: "6px 0" }}>{fmt(s.firstSeenAt)}</span>
      <span style={{ padding: "6px 0" }}>{fmt(s.lastSeenAt)}</span>
      <span style={{ padding: "6px 0", textAlign: "right", fontWeight: 700, color: "var(--text-primary)" }}>
        {s.visits}
      </span>
      <span style={{ padding: "6px 0", color: "var(--text-muted)", fontSize: 11.5 }}>
        {s.source ?? "—"}
      </span>
    </>
  );
}

// ============================================================================
// Reddit drafts panel — semi-auto posting flow. Daily cron generates
// drafts; this panel surfaces them for human review + one-click publish.
// ============================================================================

interface RedditDraft {
  id: string;
  slateDate: string;
  subreddit: string;
  title: string;
  body: string;
  status: "pending" | "posted" | "discarded";
  redditUrl: string | null;
  redditId: string | null;
  postedAt: string | null;
  errorMsg: string | null;
  createdAt: string;
}

function RedditDraftsPanel({ token }: { token: string }) {
  const [drafts, setDrafts] = useState<RedditDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // draft id currently posting/saving

  const load = async () => {
    try {
      const res = await fetch(`${API_BASE}/api/admin/reddit-drafts`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        data: RedditDraft[];
        _schemaMissing?: boolean;
        _hint?: string;
      };
      setDrafts(json.data);
      if (json._schemaMissing) {
        setError(
          json._hint ??
            "Schema not synced to prod DB. Run `npx prisma db push` against prod first.",
        );
      } else {
        setError(null);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    if (!token) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const saveDraft = async (id: string, patch: Partial<RedditDraft>) => {
    setBusy(id);
    try {
      const res = await fetch(`${API_BASE}/api/admin/reddit-drafts/${id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`save failed (${res.status})`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const publishDraft = async (id: string) => {
    if (!window.confirm("Post this draft to Reddit now? This cannot be undone.")) {
      return;
    }
    setBusy(id);
    try {
      const res = await fetch(`${API_BASE}/api/admin/reddit-drafts/${id}/post`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as { data?: unknown; error?: string };
      if (!res.ok) throw new Error(json.error ?? `post failed (${res.status})`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const pending = drafts.filter((d) => d.status === "pending");
  const recent = drafts.filter((d) => d.status !== "pending").slice(0, 5);

  return (
    <section
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 14,
        padding: "18px 20px",
        marginBottom: 16,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          marginBottom: 12,
          gap: 12,
        }}
      >
        <div>
          <h2
            style={{
              margin: 0,
              fontSize: 15,
              fontWeight: 700,
              letterSpacing: "0.04em",
              textTransform: "uppercase",
              color: "var(--text-primary)",
            }}
          >
            Reddit drafts
          </h2>
          <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 2 }}>
            Daily cron generates drafts; review and one-click publish.
          </div>
        </div>
        <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
          {pending.length} pending · {drafts.filter((d) => d.status === "posted").length} posted
        </div>
      </header>

      {error && (
        <div className="lfg-error-banner" role="alert" style={{ marginBottom: 10 }}>
          {error}
        </div>
      )}

      {pending.length === 0 && (
        <div className="lfg-empty" style={{ marginBottom: recent.length > 0 ? 14 : 0 }}>
          <div className="lfg-empty-title">No pending drafts</div>
          <div>The daily cron generates one draft per target subreddit at 14:00 CT.</div>
        </div>
      )}

      {pending.map((d) => (
        <DraftCard
          key={d.id}
          draft={d}
          busy={busy === d.id}
          onSave={(patch) => void saveDraft(d.id, patch)}
          onDiscard={() => void saveDraft(d.id, { status: "discarded" })}
          onPublish={() => void publishDraft(d.id)}
        />
      ))}

      {recent.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary
            style={{
              cursor: "pointer",
              fontSize: 12,
              color: "var(--text-muted)",
              letterSpacing: "0.04em",
              textTransform: "uppercase",
              fontWeight: 600,
            }}
          >
            Recent ({recent.length})
          </summary>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {recent.map((d) => (
              <div
                key={d.id}
                style={{
                  fontSize: 12,
                  color: "var(--text-secondary)",
                  display: "flex",
                  gap: 8,
                  alignItems: "baseline",
                }}
              >
                <span style={{ fontWeight: 700 }}>
                  {d.status === "posted" ? "✓" : "—"} r/{d.subreddit}
                </span>
                <span style={{ color: "var(--text-muted)" }}>{d.slateDate}</span>
                {d.redditUrl && (
                  <a
                    href={d.redditUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: "var(--accent)" }}
                  >
                    View post →
                  </a>
                )}
                {d.errorMsg && (
                  <span style={{ color: "var(--danger)" }}>{d.errorMsg}</span>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

function DraftCard({
  draft,
  busy,
  onSave,
  onDiscard,
  onPublish,
}: {
  draft: RedditDraft;
  busy: boolean;
  onSave: (patch: Partial<RedditDraft>) => void;
  onDiscard: () => void;
  onPublish: () => void;
}) {
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body);
  const dirty = title !== draft.title || body !== draft.body;

  return (
    <div
      style={{
        background: "var(--surface-alt)",
        border: "1px solid var(--surface-border)",
        borderRadius: 10,
        padding: 14,
        marginBottom: 10,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          marginBottom: 10,
          gap: 12,
        }}
      >
        <div>
          <span
            style={{
              fontWeight: 700,
              color: "var(--accent)",
              fontSize: 13,
            }}
          >
            r/{draft.subreddit}
          </span>
          <span
            style={{
              marginLeft: 10,
              color: "var(--text-muted)",
              fontSize: 12,
            }}
          >
            slate {draft.slateDate}
          </span>
          {draft.errorMsg && (
            <span style={{ marginLeft: 10, color: "var(--danger)", fontSize: 12 }}>
              Last error: {draft.errorMsg}
            </span>
          )}
        </div>
      </div>

      <label
        style={{
          display: "block",
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          color: "var(--text-muted)",
          marginBottom: 4,
        }}
      >
        Title
      </label>
      <input
        type="text"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        maxLength={300}
        style={{
          width: "100%",
          padding: "8px 10px",
          border: "1px solid var(--surface-border)",
          borderRadius: 6,
          background: "var(--surface)",
          color: "var(--text-primary)",
          fontSize: 13,
          fontFamily: "inherit",
          marginBottom: 10,
        }}
      />

      <label
        style={{
          display: "block",
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          color: "var(--text-muted)",
          marginBottom: 4,
        }}
      >
        Body (Markdown)
      </label>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={10}
        style={{
          width: "100%",
          padding: "10px",
          border: "1px solid var(--surface-border)",
          borderRadius: 6,
          background: "var(--surface)",
          color: "var(--text-primary)",
          fontSize: 12,
          fontFamily: "ui-monospace, monospace",
          resize: "vertical",
          marginBottom: 10,
        }}
      />

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() => onSave({ title, body })}
          disabled={busy || !dirty}
          aria-busy={busy}
          className="lfg-btn"
        >
          {dirty ? "Save edits" : "Saved"}
        </button>
        <button
          type="button"
          onClick={onPublish}
          disabled={busy || dirty}
          aria-busy={busy}
          className="lfg-btn lfg-btn--primary"
          title={dirty ? "Save your edits first" : "Submit to Reddit now"}
        >
          {busy ? "Posting…" : `Post to r/${draft.subreddit}`}
        </button>
        <button
          type="button"
          onClick={onDiscard}
          disabled={busy}
          aria-busy={busy}
          className="lfg-btn lfg-btn--ghost"
        >
          Discard
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// Social variants panel — shows the 3 tweet variants, lets the admin
// trigger a preview email to themselves, and lists recent SocialPost
// rows with their variant tag so we can spot which variant is firing.
// ============================================================================

interface SocialPost {
  id: string;
  platform: string;
  variant: string | null;
  slateDate: string;
  body: string;
  utmCampaign: string;
  status: "sent" | "skipped" | "failed";
  externalId: string | null;
  externalUrl: string | null;
  errorMsg: string | null;
  impressions: number | null;
  clicks: number | null;
  likes: number | null;
  reposts: number | null;
  createdAt: string;
}

function SocialVariantsPanel({ token }: { token: string }) {
  const [posts, setPosts] = useState<SocialPost[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<string | null>(null);
  // "Fire pipeline now" — separate state from the email preview
  // since the two buttons can fire independently and we want each
  // to show its own status banner.
  const [firing, setFiring] = useState(false);
  const [fireResult, setFireResult] = useState<{
    text: string;
    previewUrls?: { reelMp4: string; carouselSlides?: string[] };
  } | null>(null);

  const load = async () => {
    try {
      const res = await fetch(`${API_BASE}/api/admin/social-posts`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        data: SocialPost[];
        _schemaMissing?: boolean;
        _hint?: string;
      };
      setPosts(json.data);
      // Surface schema-missing diagnostic instead of silently empty —
      // the user needs to know they have to push the schema before
      // any SocialPost rows can be written.
      if (json._schemaMissing) {
        setError(
          json._hint ??
            "Schema not synced to prod DB. Run `npx prisma db push` against prod, or add DATABASE_URL secret to GitHub Actions.",
        );
      } else {
        setError(null);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    if (!token) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const sendPreview = async () => {
    setSending(true);
    setSendResult(null);
    try {
      const res = await fetch(`${API_BASE}/api/admin/social-preview/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as {
        data?: { sentTo: string; reelAttached: boolean };
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setSendResult(
        `Sent to ${json.data?.sentTo}${json.data?.reelAttached ? " (reel attached)" : " (reel render failed — text only)"}`,
      );
    } catch (e) {
      setSendResult(`Failed: ${(e as Error).message}`);
    } finally {
      setSending(false);
    }
  };

  // "Fire pipeline now" — calls the admin /social-fire-now endpoint
  // which force-runs the video + carousel + cross-post pipeline on
  // today's picks. Returns preview URLs for the generated mp4 +
  // carousel slides so the admin can VIEW the output before any
  // platform receives it (assuming Meta/YouTube creds aren't yet
  // configured — in which case those steps return "skipped").
  const fireNow = async () => {
    setFiring(true);
    setFireResult(null);
    try {
      const res = await fetch(`${API_BASE}/api/admin/social-fire-now`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as {
        data?: {
          status: string;
          reelFilename?: string;
          carouselSlides?: number;
          twitter?: { status?: string; leadUrl?: string; count?: number; partial?: boolean; reason?: string };
          bluesky?: { status?: string; uri?: string; reason?: string };
          youtube?: { status?: string; url?: string };
          instagramReel?: { status?: string; url?: string };
          instagramCarousel?: { status?: string; url?: string };
          threads?: { status?: string };
          reason?: string;
          previewUrls?: { reelMp4: string; carouselSlides?: string[] };
        };
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      const d = json.data!;
      const parts: string[] = [`Status: ${d.status}`];
      if (d.reason) parts.push(`(${d.reason})`);
      if (d.twitter?.status) {
        const tweetCount = d.twitter.count ?? 0;
        const partial = d.twitter.partial ? " (PARTIAL)" : "";
        parts.push(
          `X: ${d.twitter.status}${partial} (${tweetCount} tweet${tweetCount === 1 ? "" : "s"})${d.twitter.leadUrl ? ` → ${d.twitter.leadUrl}` : ""}`,
        );
      }
      if (d.bluesky?.status)
        parts.push(`Bluesky: ${d.bluesky.status}${d.bluesky.uri ? ` → ${d.bluesky.uri}` : ""}`);
      if (d.youtube?.status)
        parts.push(`YouTube: ${d.youtube.status}${d.youtube.url ? ` → ${d.youtube.url}` : ""}`);
      if (d.instagramReel?.status)
        parts.push(`IG Reel: ${d.instagramReel.status}${d.instagramReel.url ? ` → ${d.instagramReel.url}` : ""}`);
      if (d.instagramCarousel?.status)
        parts.push(`IG Carousel: ${d.instagramCarousel.status}${d.instagramCarousel.url ? ` → ${d.instagramCarousel.url}` : ""}`);
      if (d.threads?.status) parts.push(`Threads: ${d.threads.status}`);
      if (d.carouselSlides) parts.push(`Generated ${d.carouselSlides} slides`);
      setFireResult({
        text: parts.join(" · "),
        previewUrls: d.previewUrls ?? undefined,
      });
    } catch (e) {
      setFireResult({ text: `Failed: ${(e as Error).message}` });
    } finally {
      setFiring(false);
    }
  };

  // Group posts by variant for the quick-stats strip. We're not yet
  // polling engagement metrics so this just shows counts; once the
  // engagement-polling job lands, the same UI surfaces avg
  // impressions/clicks per variant.
  const byVariant = new Map<string, { sent: number; failed: number; skipped: number }>();
  for (const p of posts) {
    const key = p.variant ?? "(no variant)";
    const acc = byVariant.get(key) ?? { sent: 0, failed: 0, skipped: 0 };
    if (p.status === "sent") acc.sent++;
    else if (p.status === "failed") acc.failed++;
    else acc.skipped++;
    byVariant.set(key, acc);
  }

  return (
    <section
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 14,
        padding: "18px 20px",
        marginBottom: 16,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          marginBottom: 12,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2
            style={{
              margin: 0,
              fontSize: 15,
              fontWeight: 700,
              letterSpacing: "0.04em",
              textTransform: "uppercase",
              color: "var(--text-primary)",
            }}
          >
            Social variants
          </h2>
          <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 2 }}>
            Three tweet variants rotate by date. UTM-tagged URLs let analytics attribute clicks.
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={sendPreview}
            disabled={sending}
            aria-busy={sending}
            className="lfg-btn"
          >
            {sending ? "Sending…" : "Send preview email"}
          </button>
          <button
            type="button"
            onClick={fireNow}
            disabled={firing}
            aria-busy={firing}
            className="lfg-btn lfg-btn--primary"
            title="Trigger the full social pipeline NOW (reel + carousel + cross-post). Force-runs the video sub-pipeline even if ENABLE_VIDEO_PIPELINE isn't set."
          >
            {firing ? "Firing pipeline…" : "Fire pipeline now"}
          </button>
        </div>
      </header>

      {error && (
        <div className="lfg-error-banner" role="alert" style={{ marginBottom: 10 }}>
          {error}
        </div>
      )}
      {fireResult && (
        <div
          className="lfg-info-banner"
          style={{ marginBottom: 10, fontSize: 12, lineHeight: 1.5 }}
        >
          <div style={{ fontWeight: 700, marginBottom: 4 }}>Pipeline fired</div>
          <div>{fireResult.text}</div>
          {fireResult.previewUrls && (
            <div style={{ marginTop: 8, display: "flex", gap: 12, flexWrap: "wrap" }}>
              <a
                href={fireResult.previewUrls.reelMp4}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: "var(--accent)" }}
              >
                Preview reel.mp4 ↗
              </a>
              {fireResult.previewUrls.carouselSlides?.map((url, i) => (
                <a
                  key={url}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: "var(--accent)" }}
                >
                  Slide {i + 1} ↗
                </a>
              ))}
            </div>
          )}
        </div>
      )}
      {sendResult && (
        <div
          className="lfg-info-banner"
          style={{ marginBottom: 10 }}
        >
          {sendResult}
        </div>
      )}

      {/* Variant cheat-sheet — quick reference for what each one is. */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gap: 8,
          marginBottom: 14,
        }}
      >
        {[
          { id: "v-a", label: "MODEL CALL", desc: "Data-forward · list of picks + numbers" },
          { id: "v-b", label: "EDGE STORY", desc: "Narrative hook · biggest gap" },
          { id: "v-c", label: "CONFIDENCE TIER", desc: "Strength-led · STRONG/MODERATE" },
        ].map((v) => {
          const stats = byVariant.get(v.id) ?? { sent: 0, failed: 0, skipped: 0 };
          return (
            <div
              key={v.id}
              style={{
                background: "var(--surface-alt)",
                border: "1px solid var(--surface-border)",
                borderRadius: 8,
                padding: "10px 12px",
              }}
            >
              <div style={{ fontSize: 11, fontWeight: 700, color: "var(--accent)", letterSpacing: 1 }}>
                {v.id.toUpperCase()} · {v.label}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.4 }}>
                {v.desc}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 6 }}>
                Sent {stats.sent} · Failed {stats.failed} · Skipped {stats.skipped}
              </div>
            </div>
          );
        })}
      </div>

      {/* Recent posts table */}
      {posts.length === 0 ? (
        <div className="lfg-empty">
          <div className="lfg-empty-title">No posts logged yet</div>
          <div>The daily 14:00 CT cron writes a row per platform per fire.</div>
        </div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: 12,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead>
              <tr style={{ color: "var(--text-muted)" }}>
                <th scope="col" style={cellHeader}>When</th>
                <th scope="col" style={cellHeader}>Platform</th>
                <th scope="col" style={cellHeader}>Variant</th>
                <th scope="col" style={cellHeader}>Status</th>
                <th scope="col" style={cellHeader}>UTM</th>
                <th scope="col" style={cellHeader}>Link</th>
              </tr>
            </thead>
            <tbody>
              {posts.slice(0, 15).map((p) => (
                <tr
                  key={p.id}
                  style={{ borderTop: "1px solid var(--surface-border)" }}
                >
                  <td style={cellBody}>
                    {new Intl.DateTimeFormat("en-US", {
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    }).format(new Date(p.createdAt))}
                  </td>
                  <td style={cellBody}>{p.platform}</td>
                  <td style={cellBody}>
                    <span
                      style={{
                        background: p.variant === "v-a" ? "rgba(34,211,238,0.12)" : p.variant === "v-b" ? "rgba(124,92,255,0.12)" : "rgba(170,177,197,0.12)",
                        color: "var(--text-primary)",
                        padding: "2px 8px",
                        borderRadius: 12,
                        fontSize: 11,
                      }}
                    >
                      {p.variant ?? "—"}
                    </span>
                  </td>
                  <td
                    style={{
                      ...cellBody,
                      color:
                        p.status === "sent"
                          ? "var(--success)"
                          : p.status === "failed"
                            ? "var(--danger)"
                            : "var(--text-muted)",
                    }}
                    title={p.errorMsg ?? undefined}
                  >
                    {p.status}
                  </td>
                  <td style={{ ...cellBody, color: "var(--text-muted)", fontFamily: "ui-monospace, monospace", fontSize: 11 }}>
                    {p.utmCampaign}
                  </td>
                  <td style={cellBody}>
                    {p.externalUrl ? (
                      <a
                        href={p.externalUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ color: "var(--accent)" }}
                      >
                        Open
                      </a>
                    ) : (
                      <span style={{ color: "var(--text-muted)" }}>—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const cellHeader: React.CSSProperties = {
  textAlign: "left",
  padding: "6px 8px",
  fontWeight: 600,
  fontSize: 11,
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  borderBottom: "1px solid var(--surface-border)",
};

const cellBody: React.CSSProperties = {
  padding: "8px 8px",
  color: "var(--text-primary)",
  verticalAlign: "middle",
};

