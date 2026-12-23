import { useBoardFeed } from "../hooks/useBoardFeed";
import { NbaStandings } from "../components/NbaStandings";
import { ModelNotice } from "../components/NbaShared";
import { Link } from "react-router-dom";
import { fetchElo } from "../api";
import { readableTeamColor } from "../lib/teamColors";
import { useTheme } from "../hooks/useTheme";
import { TeamLogo } from "../components/TeamLogo";
import { DocumentHead } from "../components/DocumentHead";

export function EloPage() {
  const feed = useBoardFeed(fetchElo, 450, true);
  const backup = feed.status === "unavailable" || (feed.status === "loading" && feed.delayed);
  const rows = feed.value?.data ?? [];
  const { theme } = useTheme();

  return (
    <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 20 }}>
      <DocumentHead
        title="NBA Team ELO Ratings"
        description="Hoop Sniper ELO ratings for every NBA team — live ladder with last-5 trend and most-recent game date."
        canonical="/elo"
      />
      <header>
        <div className="lfg-eyebrow">League</div>
        <h1
          style={{
            margin: 0,
            fontSize: "clamp(1.6rem, 3vw, 1.85rem)",
            letterSpacing: "-0.01em",
          }}
        >
          ELO Ratings
        </h1>
        {backup ? (
          <ModelNotice label="Hoop Sniper Elo ratings are" retry={feed.status === "unavailable" ? feed.retry : undefined} />
        ) : (
          <p className="lfg-page-lead">Teams ranked by Elo. Select a team for its rating history.</p>
        )}
      </header>

      {backup ? <NbaStandings /> : feed.status === "loading" && <EloTableSkeleton />}
      {feed.status === "ready" && rows.length === 0 && (
        <div className="lfg-empty">
          <div className="lfg-empty-title">No ELO ratings yet.</div>
          <div>Once tonight&apos;s game data is ingested, the ladder will populate automatically.</div>
        </div>
      )}
      {rows.length > 0 && (
        <div className="lfg-table-wrap">
          <div className="lfg-table-scroll">
            <table className="lfg-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Team</th>
                  <th scope="col" style={{ textAlign: "right" }}>Rating</th>
                  <th scope="col" style={{ textAlign: "right" }}>GP</th>
                  <th scope="col" style={{ textAlign: "right" }}>Trend (last 5)</th>
                  <th scope="col">Last game</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const tColor = readableTeamColor(r.abbreviation, theme);
                  const trendColor =
                    r.trendDirection === "up"
                      ? "var(--success)"
                      : r.trendDirection === "down"
                        ? "var(--danger)"
                        : "var(--text-muted)";
                  return (
                    <tr key={r.teamId}>
                      <td style={{ color: "var(--text-muted)", fontWeight: 600 }}>{i + 1}</td>
                      <td>
                        <Link
                          to={`/elo/${r.teamId}`}
                          style={{
                            textDecoration: "none",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 10,
                          }}
                        >
                          <TeamLogo abbr={r.abbreviation} size={32} title={r.teamName} />
                          <span
                            style={{
                              color: tColor,
                              fontWeight: 700,
                              fontSize: "0.95rem",
                              letterSpacing: "-0.005em",
                            }}
                          >
                            {r.teamName}
                          </span>
                        </Link>
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          fontWeight: 700,
                        }}
                      >
                        {Math.round(r.rating)}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          color: "var(--text-muted)",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {r.gamesPlayed}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          color: trendColor,
                        }}
                      >
                        <span
                          style={{
                            display: "inline-grid",
                            gridTemplateColumns: "14px 60px",
                            alignItems: "baseline",
                            gap: 4,
                          }}
                        >
                          <span style={{ textAlign: "center" }}>
                            {r.trendDirection === "up"
                              ? "▲"
                              : r.trendDirection === "down"
                                ? "▼"
                                : "·"}
                          </span>
                          <span style={{ textAlign: "right" }}>
                            {r.trend5 > 0 ? "+" : ""}
                            {r.trend5.toFixed(1)}
                          </span>
                        </span>
                      </td>
                      <td style={{ color: "var(--text-muted)" }}>
                        {r.lastGameDate
                          ? new Date(r.lastGameDate).toLocaleDateString("en-US", {
                              timeZone: "America/New_York",
                            })
                          : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function EloTableSkeleton() {
  return (
    <div className="lfg-table-wrap" aria-hidden>
      <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
        {Array.from({ length: 8 }).map((_, i) => (
          <div
            key={i}
            className="lfg-skeleton"
            style={{ height: 44, borderRadius: 0 }}
          />
        ))}
      </div>
    </div>
  );
}
