import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  fetchPlayer,
  fetchShotChart,
  fetchOnOff,
  fetchPlayerRecentGames,
  fetchPlayerGameShots,
  triggerPlayerGameShotsFetch,
  PlayerDetail,
  ShotBin,
  ZoneBin,
  OnOffData,
  PlayerRecentGame,
  PlayerWindowSummary,
  RawShot,
} from "../api";
import { ShotChart } from "../components/ShotChart";
import { PlayerAvatar, nbaHeadshotUrl } from "../components/PlayerAvatar";
import { teamColor } from "../lib/teamColors";
import { DocumentHead } from "../components/DocumentHead";
import { ShareButton } from "../components/ShareButton";

// Available averaging windows for the rich-stats panel. Player page
// fetches recent-games with the chosen limit; backend returns the
// per-game array AND the summary averages over the same window.
// Page size for the recent-games TABLE view. The table shows 20 at
// a time with Prev/Next arrows so the user can walk back through
// the full season game-by-game.
const RECENT_GAMES_PAGE_SIZE = 20;

// Averaging-window options for the Hero summary stats (FG%, 3P%, FT%,
// PPG, RPG, etc). Different concern from the games table — this
// controls how many recent games feed the AVERAGES card, not how
// many rows show in the table below.
const WINDOW_OPTIONS: { value: number; label: string }[] = [
  { value: 5, label: "5" },
  { value: 10, label: "10" },
  { value: 15, label: "15" },
  { value: 20, label: "20" },
  { value: 30, label: "30" },
  { value: 50, label: "50" },
  { value: 82, label: "Season" },
  { value: 100, label: "All" },
];

export function PlayerPage() {
  const { id } = useParams<{ id: string }>();
  const [player, setPlayer] = useState<PlayerDetail | null>(null);
  const [shotBins, setShotBins] = useState<ShotBin[]>([]);
  const [zoneBins, setZoneBins] = useState<ZoneBin[]>([]);
  const [onOff, setOnOff] = useState<OnOffData | null>(null);
  const [recentGames, setRecentGames] = useState<PlayerRecentGame[]>([]);
  const [windowSummary, setWindowSummary] = useState<PlayerWindowSummary | null>(null);
  // Two independent pieces of state:
  //   `windowSize` — controls the AVERAGING WINDOW for the Hero
  //   summary card (FG%, 3P%, PPG over last N games). Selectable via
  //   the pill row at the top.
  //   `page` — controls which slice of the games TABLE is shown
  //   below. Always 20 rows per page, navigated with Prev/Next.
  // They're independent because users want to see "season FG%" while
  // also paging through individual games.
  const [windowSize, setWindowSize] = useState(15);
  const [page, setPage] = useState(0);
  const [paginationMeta, setPaginationMeta] = useState<{
    total: number;
    hasMore: boolean;
  } | null>(null);
  const [chartMode, setChartMode] = useState<"hex" | "zone">("hex");
  // When the user clicks a row in the recent-games table, the chart
  // switches into isolated mode for that single game. selectedGameId
  // is the gameId we're isolated on (null = season aggregate);
  // isolatedShots holds the fetched per-shot list and isolatedTitle
  // is the hover label rendered on the chart.
  const [selectedGameId, setSelectedGameId] = useState<string | null>(null);
  const [isolatedShots, setIsolatedShots] = useState<RawShot[] | null>(null);
  const [isolatedTitle, setIsolatedTitle] = useState<string | null>(null);
  const [isolatedLoading, setIsolatedLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [recentLoading, setRecentLoading] = useState(false);

  useEffect(() => {
    if (!id) return;
    setLoading(true);

    const loadPlayer = fetchPlayer(id)
      .then((res) => setPlayer(res.data))
      .catch((err) => console.warn("[player-page] player:", err));

    const loadHex = fetchShotChart(id, "hex")
      .then((res) => { if (res.data.mode === "hex") setShotBins(res.data.bins); })
      .catch((err) => console.warn("[player-page] hex chart:", err));

    const loadZones = fetchShotChart(id, "zone")
      .then((res) => { if (res.data.mode === "zone") setZoneBins(res.data.zones); })
      .catch((err) => console.warn("[player-page] zone chart:", err));

    const loadOnOff = fetchOnOff(id)
      .then((res) => setOnOff(res.data))
      .catch((err) => console.warn("[player-page] on/off:", err));

    Promise.allSettled([loadPlayer, loadHex, loadZones, loadOnOff])
      .finally(() => setLoading(false));
  }, [id]);

  // SUMMARY fetch: re-fires whenever windowSize changes (user
  // clicks 5/10/15/Season/All etc). Pulls last-N games and reads
  // ONLY the summary block — ignores the games array (the table
  // gets its own paginated fetch below).
  useEffect(() => {
    if (!id) return;
    fetchPlayerRecentGames(id, windowSize, 0)
      .then((res) => setWindowSummary(res.data.summary))
      .catch((err) => console.warn("[player-page] player summary:", err));
  }, [id, windowSize]);

  // GAMES TABLE fetch: re-fires whenever page changes (user clicks
  // Prev/Next). Pulls 20 rows starting at the page offset and reads
  // ONLY the games array — ignores the summary (Hero owns that).
  useEffect(() => {
    if (!id) return;
    setRecentLoading(true);
    fetchPlayerRecentGames(id, RECENT_GAMES_PAGE_SIZE, page * RECENT_GAMES_PAGE_SIZE)
      .then((res) => {
        setRecentGames(res.data.games);
        setPaginationMeta(
          res.data.pagination
            ? {
                total: res.data.pagination.total,
                hasMore: res.data.pagination.hasMore,
              }
            : null,
        );
      })
      .catch((err) => console.warn("[player-page] recent games:", err))
      .finally(() => setRecentLoading(false));
  }, [id, page]);

  // Reset to page 0 when the player changes — otherwise switching
  // from a player with 80 games (deep paging available) to one with
  // 15 games could land you on a beyond-the-end blank page.
  useEffect(() => {
    setPage(0);
  }, [id]);

  // Per-game isolation: when the user picks a game row, fetch that
  // game's raw shots and flip the chart into isolated mode. Clearing
  // the selection (clicking the same row again or the "Season" pill)
  // resets to the aggregated season view. Switching players or
  // window resets too — those changes invalidate the isolation
  // anchor.
  useEffect(() => {
    setSelectedGameId(null);
    setIsolatedShots(null);
    setIsolatedTitle(null);
  }, [id]);

  // Title derivation lives in its own effect so the shot fetch below
  // doesn't have to depend on recentGames — otherwise every background
  // revalidation of the games table would refetch the isolated game's
  // shots (and could re-fire the on-demand ingest POST).
  useEffect(() => {
    if (!selectedGameId) {
      setIsolatedTitle(null);
      return;
    }
    const game = recentGames.find((g) => g.gameId === selectedGameId);
    if (game) {
      const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(
        new Date(game.date),
      );
      setIsolatedTitle(`${game.isHome ? "vs" : "@"} ${game.opponent} · ${dateLabel}`);
    }
  }, [selectedGameId, recentGames]);

  useEffect(() => {
    if (!id || !selectedGameId) {
      setIsolatedShots(null);
      return;
    }
    setIsolatedLoading(true);
    // First try the cheap GET (DB-only). If it comes back empty, we
    // auto-fall-back to the POST endpoint which triggers an on-demand
    // PBP ingest from NBA.com. This handles the ~10-30% of games
    // where the original ingest scheduler tick failed/skipped.
    fetchPlayerGameShots(id, selectedGameId)
      .then((res) => {
        if (res.data.shots.length > 0) {
          setIsolatedShots(res.data.shots);
          return;
        }
        // DB has no shots for this game — try fetching from NBA.com.
        return triggerPlayerGameShotsFetch(id, selectedGameId)
          .then((fres) => setIsolatedShots(fres.data.shots))
          .catch((err) => {
            // NBA.com 404 / older game / transient error — show empty
            // state but log the cause for debugging.
            console.warn("On-demand shot fetch failed:", err);
            setIsolatedShots([]);
          });
      })
      .catch((err) => {
        console.warn("[player-page] game shots:", err);
        setIsolatedShots([]);
      })
      .finally(() => setIsolatedLoading(false));
  }, [id, selectedGameId]);

  if (loading) return <PlayerPageSkeleton />;
  if (!player) {
    return (
      <>
        <DocumentHead title="Player Not Found" noIndex />
        <div className="lfg-empty">
          <div className="lfg-empty-title">Player not found</div>
          <div>
            That player ID isn't on file.{" "}
            <Link to="/players" style={{ color: "var(--accent)" }}>
              Browse all players
            </Link>
            .
          </div>
        </div>
      </>
    );
  }

  const tColor = player.team ? teamColor(player.team.abbreviation) : "var(--accent)";
  const headshotUrl = nbaHeadshotUrl(player.externalId);
  const playerName = `${player.firstName} ${player.lastName}`;

  // Programmatic SEO copy — built from on-page numbers so the search
  // result snippet is descriptive rather than generic boilerplate. We
  // prefer season averages (totalPoints / gamesLogged) over the user-
  // selectable windowSummary because seasonTotals is deterministic on
  // first paint, and windowSummary depends on which pill the user
  // last clicked. Falls back gracefully when the player has no logs.
  const gp = player.seasonTotals.gamesLogged;
  const seasonPpg = gp > 0 ? player.seasonTotals.totalPoints / gp : null;
  const seasonRpg = gp > 0 ? player.seasonTotals.totalRebounds / gp : null;
  const seasonApg = gp > 0 ? player.seasonTotals.totalAssists / gp : null;
  const teamLine = player.team
    ? `${player.team.name}${player.position ? ` ${player.position}` : ""}`
    : "Free agent";
  const statLine =
    seasonPpg != null && seasonRpg != null && seasonApg != null
      ? ` Season averages: ${seasonPpg.toFixed(1)} PPG, ${seasonRpg.toFixed(1)} RPG, ${seasonApg.toFixed(1)} APG over ${gp} games.`
      : "";
  const seoDescription = `${playerName} — ${teamLine}.${statLine} Hoop Sniper tracks shooting splits, shot chart, recent game logs, and on-off impact for every NBA player.`;

  // Schema.org Person JSON-LD. Lets Google build a rich knowledge-
  // panel-style result for "<player name> stats" queries — pulling
  // the headshot, team, position, and season averages straight from
  // our DB. Keyed by player.id so navigating between players replaces
  // the block instead of stacking.
  const personJsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Person",
    name: playerName,
    jobTitle: "Basketball Player",
    description: seoDescription,
    ...(headshotUrl ? { image: headshotUrl } : {}),
    ...(player.team
      ? {
          affiliation: {
            "@type": "SportsTeam",
            name: player.team.name,
            sport: "Basketball",
          },
        }
      : {}),
    ...(seasonPpg != null
      ? {
          additionalProperty: [
            {
              "@type": "PropertyValue",
              name: "Points Per Game",
              value: Number(seasonPpg.toFixed(1)),
            },
            ...(seasonRpg != null
              ? [
                  {
                    "@type": "PropertyValue",
                    name: "Rebounds Per Game",
                    value: Number(seasonRpg.toFixed(1)),
                  },
                ]
              : []),
            ...(seasonApg != null
              ? [
                  {
                    "@type": "PropertyValue",
                    name: "Assists Per Game",
                    value: Number(seasonApg.toFixed(1)),
                  },
                ]
              : []),
            {
              "@type": "PropertyValue",
              name: "Games Logged",
              value: gp,
            },
          ],
        }
      : {}),
  };

  return (
    <div
      style={
        {
          ["--team-color" as string]: tColor,
        } as React.CSSProperties
      }
    >
      <DocumentHead
        title={`${playerName} — Stats, Shot Chart & Splits`}
        description={seoDescription}
        canonical={`/players/${player.id}`}
        ogImage={headshotUrl ?? undefined}
        jsonLd={personJsonLd}
        jsonLdId={`player-${player.id}`}
      />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: "0.85rem",
        }}
      >
        <Link
          to="/players"
          style={{
            fontSize: "0.8rem",
            color: "var(--text-muted)",
            textDecoration: "none",
          }}
        >
          ← All players
        </Link>
        <ShareButton
          text={seoDescription}
          url={`https://hoopsniper.app/players/${player.id}`}
          title={`${playerName} — Hoop Sniper`}
          tColor={tColor}
        />
      </div>

      {/* Single outer container so everything below reads as one card
          rather than three separate boxes. The team color streaks the
          top edge, bleeds into the hero gradient, and recurs as a
          subtle left-border accent on every interior section. */}
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--surface-border)",
          borderRadius: 16,
          overflow: "hidden",
          boxShadow: "var(--shadow-card)",
        }}
      >
        {/* Top edge — team color stripe so the player's identity is
            unmistakable at a glance. */}
        <div
          style={{
            height: 4,
            background: `linear-gradient(90deg, ${tColor} 0%, color-mix(in srgb, ${tColor} 55%, transparent) 100%)`,
          }}
        />

        <Hero
          player={player}
          headshotUrl={headshotUrl}
          tColor={tColor}
          summary={windowSummary}
          windowSize={windowSize}
          onWindowChange={setWindowSize}
          recentLoading={recentLoading}
        />

        {/* Splits — flat cards inside the same container so they feel
            like a continuation of the hero rather than a new widget. */}
        <SplitsRow summary={windowSummary} />

        {/* Two-up: recent games table on the left, shot chart on the
            right. Same surface as the hero — no inner card chrome. Stacks
            to a single column under ~960px so the chart column doesn't
            force horizontal scroll on mobile. */}
        <div
          className="lfg-player-split"
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1.25fr) minmax(360px, 1fr)",
            gap: 0,
            borderTop: "1px solid var(--surface-border)",
          }}
        >
          <div style={{ padding: "1.25rem 1.4rem 1.5rem", minWidth: 0 }}>
            {/* Header row: title on the left, page label + Prev/Next
                arrows on the right. The arrows scroll the games TABLE
                back/forward 20 rows at a time — independent from the
                Hero's averaging-window selector above. */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 8,
              }}
            >
              <SectionHeader
                title="Recent games"
                sub={
                  paginationMeta != null
                    ? `Games ${page * RECENT_GAMES_PAGE_SIZE + 1}–${page * RECENT_GAMES_PAGE_SIZE + recentGames.length} of ${paginationMeta.total}${selectedGameId ? " · 1 isolated" : ""}`
                    : `Showing ${recentGames.length}${selectedGameId ? " · 1 isolated" : ""}`
                }
                tColor={tColor}
              />
              {(() => {
                const canPrev = page > 0;
                const canNext = paginationMeta?.hasMore ?? false;
                const arrowStyle = (enabled: boolean): React.CSSProperties => ({
                  appearance: "none",
                  background: enabled ? tColor : "transparent",
                  color: enabled ? "var(--bg-base)" : "var(--text-muted)",
                  border: enabled ? "none" : "1px solid var(--surface-border)",
                  fontSize: "0.85rem",
                  fontWeight: 700,
                  width: 32,
                  height: 32,
                  borderRadius: 6,
                  cursor: enabled ? "pointer" : "not-allowed",
                  fontFamily: "inherit",
                  opacity: enabled ? 1 : 0.4,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transition: "background 120ms ease, color 120ms ease",
                });
                return (
                  <div
                    role="group"
                    aria-label="Recent games pagination"
                    style={{ display: "flex", gap: 6, alignItems: "center" }}
                  >
                    <button
                      type="button"
                      onClick={() => setPage(page - 1)}
                      disabled={!canPrev || recentLoading}
                      aria-label="Previous 20 games"
                      title="Previous 20 games"
                      style={arrowStyle(canPrev && !recentLoading)}
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      onClick={() => setPage(page + 1)}
                      disabled={!canNext || recentLoading}
                      aria-label="Next 20 games"
                      title="Next 20 games"
                      style={arrowStyle(canNext && !recentLoading)}
                    >
                      →
                    </button>
                  </div>
                );
              })()}
            </div>
            <RecentGamesTable
              games={recentGames}
              selectedGameId={selectedGameId}
              onSelect={(gameId) =>
                setSelectedGameId((cur) => (cur === gameId ? null : gameId))
              }
              tColor={tColor}
            />
          </div>
          <div
            className="lfg-player-split__chart"
            style={{
              padding: "1.25rem 1.4rem 1.5rem",
              borderLeft: "1px solid var(--surface-border)",
              minWidth: 0,
            }}
          >
            <SectionHeader
              title="Shot chart"
              sub={selectedGameId ? "Isolated game" : undefined}
              tColor={tColor}
              actions={
                <div style={{ display: "flex", gap: 4 }}>
                  {selectedGameId && (
                    <button
                      type="button"
                      onClick={() => setSelectedGameId(null)}
                      style={{
                        appearance: "none",
                        background: tColor,
                        color: "var(--bg-base)",
                        border: "none",
                        fontSize: "0.74rem",
                        fontWeight: 600,
                        padding: "4px 10px",
                        borderRadius: 6,
                        cursor: "pointer",
                        fontFamily: "inherit",
                      }}
                      title="Show full-season shots"
                    >
                      ← Season
                    </button>
                  )}
                  <ToggleButton
                    active={chartMode === "hex"}
                    onClick={() => setChartMode("hex")}
                    tColor={tColor}
                  >
                    Hex
                  </ToggleButton>
                  <ToggleButton
                    active={chartMode === "zone"}
                    onClick={() => setChartMode("zone")}
                    tColor={tColor}
                  >
                    Zone
                  </ToggleButton>
                </div>
              }
            />
            {chartMode === "hex" ? (
              <ShotChart
                bins={shotBins}
                rawShots={selectedGameId ? (isolatedLoading ? null : isolatedShots) : null}
                isolatedTitle={selectedGameId ? isolatedTitle : null}
              />
            ) : (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                  gap: 8,
                }}
              >
                {zoneBins.map((z) => (
                  <div
                    key={z.zone}
                    style={{
                      background: "var(--surface-alt)",
                      padding: "0.7rem 0.85rem",
                      borderRadius: 8,
                      border: "1px solid var(--surface-border)",
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: "0.82rem", marginBottom: 4, color: "var(--text-primary)" }}>
                      {z.zone}
                    </div>
                    <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                      {z.makes}/{z.attempts} ({(z.fgPct * 100).toFixed(1)}%) · {z.expectedPoints.toFixed(2)} ePts
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* On/Off — same container, soft divider above. Skip when
            we have no stint data so the section doesn't render an
            empty placeholder. */}
        {onOff && onOff.sampleSize > 0 && (
          <div
            style={{
              padding: "1.25rem 1.4rem 1.5rem",
              borderTop: "1px solid var(--surface-border)",
            }}
          >
            <SectionHeader title="On / off impact" tColor={tColor} />
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                gap: "0.75rem",
                marginTop: 8,
              }}
            >
              <ImpactCard
                label="On-court Net Rtg"
                value={onOff.on.netRatingPer100.toFixed(1)}
                sub={`${onOff.on.stints} stints`}
              />
              <ImpactCard
                label="Off-court Net Rtg"
                value={onOff.off.netRatingPer100.toFixed(1)}
                sub={`${onOff.off.stints} stints`}
              />
              <ImpactCard
                label="Delta"
                value={`${onOff.delta > 0 ? "+" : ""}${onOff.delta.toFixed(1)}`}
                sub={`${onOff.sampleSize} total stints`}
                accent={onOff.delta > 0 ? "var(--success)" : "var(--danger)"}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Hero — team-colored top section with headshot, identity, key averages, and
// the window selector inline at the top right.
// ============================================================================

function Hero({
  player,
  headshotUrl,
  tColor,
  summary,
  windowSize,
  onWindowChange,
  recentLoading,
}: {
  player: PlayerDetail;
  headshotUrl: string | null;
  tColor: string;
  summary: PlayerWindowSummary | null;
  windowSize: number;
  onWindowChange: (n: number) => void;
  recentLoading: boolean;
}) {
  void recentLoading; // not used anymore — pagination loading lives in table
  const teamLabel = player.team?.name ?? "Free Agent";
  const meta: string[] = [];
  if (player.position) meta.push(player.position);
  if (player.jersey != null) meta.push(`#${player.jersey}`);
  return (
    <div
      style={{
        position: "relative",
        padding: "1.5rem 1.6rem 1.6rem",
        // Team-colored wash that fades into the surface — the hero
        // and the rest of the card share the same background, so
        // the boundary is implied rather than a hard edge.
        background: `linear-gradient(135deg, color-mix(in srgb, ${tColor} 28%, transparent) 0%, color-mix(in srgb, ${tColor} 8%, transparent) 60%, transparent 100%)`,
        overflow: "hidden",
      }}
    >
      {/* Decorative blur in the corner — purely cosmetic, gives the
          hero a depth dimension without being noisy. */}
      <div
        aria-hidden
        style={{
          position: "absolute",
          right: -120,
          top: -100,
          width: 360,
          height: 360,
          borderRadius: "50%",
          background: `radial-gradient(circle, color-mix(in srgb, ${tColor} 35%, transparent) 0%, transparent 65%)`,
          pointerEvents: "none",
        }}
      />

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr) auto",
          alignItems: "flex-start",
          gap: "1.3rem",
          position: "relative",
        }}
      >
        <PlayerAvatar
          name={`${player.firstName} ${player.lastName}`}
          headshotUrl={headshotUrl}
          tintColor={tColor}
          size={104}
          ringWidth={3}
        />

        <div style={{ paddingTop: 4 }}>
          <h1
            style={{
              margin: 0,
              fontSize: "1.85rem",
              lineHeight: 1.1,
              letterSpacing: "-0.01em",
              fontWeight: 700,
            }}
          >
            {player.firstName} {player.lastName}
          </h1>
          <div
            style={{
              marginTop: 6,
              display: "flex",
              alignItems: "center",
              gap: "0.6rem",
              flexWrap: "wrap",
              fontSize: "0.85rem",
            }}
          >
            <TeamChip
              tColor={tColor}
              abbr={player.team?.abbreviation ?? "FA"}
              name={teamLabel}
            />
            {meta.map((m) => (
              <span
                key={m}
                style={{
                  color: "var(--text-muted)",
                  fontSize: "0.78rem",
                }}
              >
                {m}
              </span>
            ))}
          </div>

          {/* Headline averages — every counting stat from a typical
              ESPN box score sits in one row, plus TS% and +/-. The
              window selector to the right tells the user what
              these are averaged over. STL/BLK/TO/PF carry small
              sample-size badges when their underlying field is
              null on part of the window (e.g. games before the
              extended-fields ingest). */}
          <div
            style={{
              marginTop: "1.25rem",
              display: "flex",
              gap: "1.1rem",
              flexWrap: "wrap",
              alignItems: "baseline",
            }}
          >
            <HeroStat label="PTS" value={fmt1(summary?.ppg)} loading={recentLoading} accent />
            <HeroStat label="REB" value={fmt1(summary?.rpg)} loading={recentLoading} />
            <HeroStat label="AST" value={fmt1(summary?.apg)} loading={recentLoading} />
            <HeroStat
              label="STL"
              value={fmt1(summary?.spg)}
              loading={recentLoading}
              note={summary ? heroSampleNote(summary.coverage.steals, summary.windowSize) : undefined}
            />
            <HeroStat
              label="BLK"
              value={fmt1(summary?.bpg)}
              loading={recentLoading}
              note={summary ? heroSampleNote(summary.coverage.blocks, summary.windowSize) : undefined}
            />
            <HeroStat
              label="TO"
              value={fmt1(summary?.topg)}
              loading={recentLoading}
              note={summary ? heroSampleNote(summary.coverage.turnovers, summary.windowSize) : undefined}
            />
            <HeroStat
              label="PF"
              value={fmt1(summary?.pfpg)}
              loading={recentLoading}
              note={summary ? heroSampleNote(summary.coverage.personalFouls, summary.windowSize) : undefined}
            />
            <HeroStat label="MIN" value={fmt1(summary?.mpg)} loading={recentLoading} />
            <HeroStat
              label="TS%"
              value={fmtPct(summary?.truShootingPct)}
              loading={recentLoading}
            />
            <HeroStat
              label="+/−"
              value={fmtSigned(summary?.plusMinus)}
              loading={recentLoading}
              note={summary ? heroSampleNote(summary.coverage.plusMinus, summary.windowSize) : undefined}
              accent={
                summary?.plusMinus == null
                  ? undefined
                  : summary.plusMinus > 0
                    ? "var(--success)"
                    : summary.plusMinus < 0
                      ? "var(--danger)"
                      : undefined
              }
            />
          </div>
        </div>

        {/* Window selector — clipped to the top-right of the hero so
            the user can always see what averaging window is in
            effect. */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 8,
            paddingTop: 4,
          }}
        >
          <span
            style={{
              fontSize: "0.65rem",
              color: "var(--text-muted)",
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              fontWeight: 600,
            }}
          >
            Last
          </span>
          <div
            role="group"
            aria-label="Recent-games averaging window"
            style={{
              display: "flex",
              gap: 4,
              padding: 3,
              background: "var(--surface)",
              border: "1px solid var(--surface-border)",
              borderRadius: 8,
            }}
          >
            {WINDOW_OPTIONS.map((opt) => {
              const active = opt.value === windowSize;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onWindowChange(opt.value)}
                  aria-pressed={active}
                  aria-label={`Last ${opt.value} games`}
                  style={{
                    appearance: "none",
                    background: active ? tColor : "transparent",
                    color: active ? "var(--bg-base)" : "var(--text-secondary)",
                    border: "none",
                    fontSize: "0.74rem",
                    fontWeight: 700,
                    letterSpacing: "0.02em",
                    padding: "5px 9px",
                    borderRadius: 5,
                    cursor: "pointer",
                    fontFamily: "inherit",
                    transition: "background 120ms ease, color 120ms ease",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {summary && summary.windowSize < windowSize && (
            <span
              style={{
                fontSize: "0.65rem",
                color: "var(--warn)",
                fontWeight: 600,
                textAlign: "right",
                maxWidth: 130,
              }}
            >
              Only {summary.windowSize} games logged
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function TeamChip({ tColor, abbr, name }: { tColor: string; abbr: string; name: string }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "3px 10px 3px 4px",
        borderRadius: 999,
        background: `color-mix(in srgb, ${tColor} 18%, transparent)`,
        border: `1px solid color-mix(in srgb, ${tColor} 35%, transparent)`,
        fontSize: "0.78rem",
      }}
    >
      <span
        style={{
          width: 22,
          height: 22,
          borderRadius: "50%",
          background: tColor,
          color: "var(--bg-base)",
          fontWeight: 800,
          fontSize: "0.62rem",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          letterSpacing: "0.03em",
        }}
      >
        {abbr}
      </span>
      <span style={{ color: "var(--text-primary)", fontWeight: 500 }}>{name}</span>
    </span>
  );
}

function HeroStat({
  label,
  value,
  loading,
  accent,
  note,
}: {
  label: string;
  value: string;
  loading: boolean;
  accent?: boolean | string;
  // Small "n=X" badge tucked under the label when the stat is
  // averaged over a partial sample of the window (e.g. STL on
  // games that pre-date the extended-fields ingest).
  note?: string;
}) {
  const accentColor = typeof accent === "string" ? accent : accent ? "var(--text-primary)" : undefined;
  return (
    <div
      style={{ minWidth: 50 }}
      title={note ? `Averaged over ${note.replace("n=", "")} games (rest of window has no data for this stat).` : undefined}
    >
      <div
        style={{
          fontSize: "1.55rem",
          fontWeight: 700,
          fontVariantNumeric: "tabular-nums",
          letterSpacing: "-0.01em",
          color: accentColor,
          opacity: loading ? 0.55 : 1,
          transition: "opacity 150ms ease",
        }}
      >
        {value}
      </div>
      <div
        style={{
          fontSize: "0.65rem",
          color: "var(--text-muted)",
          letterSpacing: "0.08em",
          textTransform: "uppercase",
          fontWeight: 600,
          marginTop: 2,
          display: "flex",
          alignItems: "baseline",
          gap: 4,
        }}
      >
        <span>{label}</span>
        {note && (
          <span
            style={{
              fontSize: "0.55rem",
              color: "var(--text-muted)",
              opacity: 0.65,
              letterSpacing: "0.02em",
              textTransform: "none",
            }}
          >
            {note}
          </span>
        )}
      </div>
    </div>
  );
}

function heroSampleNote(count: number, windowSize: number): string | undefined {
  if (windowSize <= 0) return undefined;
  if (count >= windowSize) return undefined;
  if (count === 0) return undefined; // value will already render as "—"
  return `n=${count}`;
}

// ============================================================================
// Splits row — counting + shooting + advanced under the hero. Inline cards
// (no inner border) so the row reads as a continuation of the hero rather
// than a new section.
// ============================================================================

function SplitsRow({ summary }: { summary: PlayerWindowSummary | null }) {
  if (!summary) return null;
  return (
    <div
      style={{
        padding: "0.95rem 1.4rem 1.2rem",
        borderTop: "1px solid var(--surface-border)",
      }}
    >
      <SectionLabel>Shooting splits</SectionLabel>
      <div
        style={{
          marginTop: 10,
          display: "grid",
          gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
          gap: "0.65rem",
        }}
      >
        <SplitCard
          label="FG"
          made={summary.totals.fgMade}
          attempted={summary.totals.fgAttempted}
          pct={summary.fgPct}
          games={summary.totals.fgGames}
        />
        <SplitCard
          label="2P"
          made={summary.totals.twosMade}
          attempted={summary.totals.twosAttempted}
          pct={summary.twoPct}
          games={summary.totals.threesGames}
        />
        <SplitCard
          label="3P"
          made={summary.totals.threesMade}
          attempted={summary.totals.threesAttempted}
          pct={summary.threePct}
          games={summary.totals.threesGames}
        />
        <SplitCard
          label="FT"
          made={summary.totals.ftMade}
          attempted={summary.totals.ftAttempted}
          pct={summary.ftPct}
          games={summary.totals.ftGames}
        />
      </div>
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: "0.66rem",
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        color: "var(--text-muted)",
        fontWeight: 700,
      }}
    >
      {children}
    </div>
  );
}

// Split card — each shooting category (FG / 2P / 3P / FT) gets its own
// bordered tile so the four read as distinct grouped stats rather than
// a row of loose numbers. Layout: pill header for the category, big
// headline percentage, M/A breakdown beneath, and a thin progress bar
// at the bottom that visualizes the percentage at a glance. The bar's
// fill color tracks the percentage band (red < 35, amber < 45, green
// otherwise) — same scale the shot chart uses.
function SplitCard({
  label,
  made,
  attempted,
  pct,
  games,
}: {
  label: string;
  made: number | null | undefined;
  attempted: number | null | undefined;
  pct: number | null | undefined;
  // Number of games these totals were summed over. Used in the
  // tooltip so the user can verify the denominator matches the
  // window without confusion.
  games: number;
}) {
  // Color the percentage by band so a quick scan tells you "this is a
  // good FT shooter" without reading the number. Green = above-average
  // efficiency for that category, amber = average, red = poor.
  const pctColor =
    typeof pct !== "number"
      ? "var(--text-muted)"
      : pct >= 0.45
        ? "var(--success)"
        : pct >= 0.35
          ? "var(--warn)"
          : "var(--danger)";
  // Bar fill width — clamped to [0, 1]. When we have no data, render
  // the empty track so the card still has the visual mass of the
  // siblings.
  const barWidth = typeof pct === "number" ? Math.max(0, Math.min(1, pct)) * 100 : 0;
  // Totals come back as integers from the backend, but the 2P / 3P
  // split can be null when there's no 3PA data in the window. Show
  // "—" in that case rather than rendering "null/null".
  const totalsLabel =
    typeof made === "number" && typeof attempted === "number"
      ? `${made}/${attempted}`
      : "—";
  return (
    <div
      style={{
        background: "var(--surface-alt)",
        border: "1px solid var(--surface-border)",
        borderRadius: 10,
        padding: "0.7rem 0.8rem 0.65rem",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span
          style={{
            display: "inline-block",
            padding: "2px 8px",
            background: "var(--surface)",
            border: "1px solid var(--surface-border)",
            borderRadius: 999,
            fontSize: "0.65rem",
            fontWeight: 700,
            letterSpacing: "0.06em",
            color: "var(--text-primary)",
          }}
        >
          {label}
        </span>
        <span
          style={{
            marginLeft: "auto",
            fontSize: "0.72rem",
            color: "var(--text-muted)",
            fontVariantNumeric: "tabular-nums",
          }}
          title={`Made / Attempted across the last ${games} game${games === 1 ? "" : "s"}`}
        >
          {totalsLabel}
        </span>
      </div>
      {/* Headline percentage. Big and color-coded. */}
      <div
        style={{
          fontSize: "1.45rem",
          fontWeight: 700,
          fontVariantNumeric: "tabular-nums",
          letterSpacing: "-0.01em",
          color: pctColor,
          lineHeight: 1,
        }}
      >
        {fmtPct(pct)}
      </div>
      {/* Visual bar — the percentage as a fill against the track. */}
      <div
        style={{
          height: 4,
          borderRadius: 2,
          background: "var(--surface-border)",
          overflow: "hidden",
          marginTop: 2,
        }}
      >
        <div
          style={{
            width: `${barWidth}%`,
            height: "100%",
            background: pctColor,
            borderRadius: 2,
            transition: "width 250ms ease",
          }}
        />
      </div>
    </div>
  );
}

// ============================================================================
// Section header — used by every interior section so they share a
// consistent visual treatment (small left bar in team color + title +
// optional subtitle + actions on the right).
// ============================================================================

function SectionHeader({
  title,
  sub,
  tColor,
  actions,
}: {
  title: string;
  sub?: string;
  tColor: string;
  actions?: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        marginBottom: 10,
      }}
    >
      <span
        aria-hidden
        style={{
          width: 3,
          height: 16,
          borderRadius: 2,
          background: tColor,
        }}
      />
      <span style={{ fontWeight: 700, fontSize: "0.95rem", color: "var(--text-primary)" }}>{title}</span>
      {sub && (
        <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>· {sub}</span>
      )}
      <span style={{ flex: 1 }} />
      {actions}
    </div>
  );
}

function ToggleButton({
  active,
  onClick,
  children,
  tColor,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  tColor: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      style={{
        appearance: "none",
        background: active ? tColor : "transparent",
        color: active ? "var(--bg-base)" : "var(--text-secondary)",
        border: `1px solid ${active ? tColor : "var(--surface-border)"}`,
        fontSize: "0.74rem",
        fontWeight: 600,
        padding: "4px 10px",
        borderRadius: 6,
        cursor: "pointer",
        fontFamily: "inherit",
        transition: "background 120ms ease, color 120ms ease, border-color 120ms ease",
      }}
    >
      {children}
    </button>
  );
}

// ============================================================================
// Recent games table.
// ============================================================================

function RecentGamesTable({
  games,
  selectedGameId,
  onSelect,
  tColor,
}: {
  games: PlayerRecentGame[];
  selectedGameId: string | null;
  onSelect: (gameId: string) => void;
  tColor: string;
}) {
  if (games.length === 0) {
    return (
      <div className="lfg-empty" style={{ marginTop: 0 }}>
        <div className="lfg-empty-title">No recent games logged yet</div>
        <div>
          Game logs may still be syncing for this player. Check back after the
          next slate ingests.
        </div>
      </div>
    );
  }
  return (
    <div style={{ overflowX: "auto", marginRight: -4 }}>
      <table
        style={{
          width: "100%",
          borderCollapse: "collapse",
          fontSize: "0.78rem",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <thead>
          <tr style={{ color: "var(--text-muted)" }}>
            <Th>Date</Th>
            <Th>Opp</Th>
            <Th>W/L</Th>
            <Th right>MIN</Th>
            <Th right>PTS</Th>
            <Th right>REB</Th>
            <Th right>AST</Th>
            <Th right>STL</Th>
            <Th right>BLK</Th>
            <Th right>TO</Th>
            <Th right>FG</Th>
            <Th right>3P</Th>
            <Th right>FT</Th>
            <Th right>+/−</Th>
          </tr>
        </thead>
        <tbody>
          {games.map((g, idx) => (
            <Row
              key={g.gameId}
              game={g}
              striped={idx % 2 === 1}
              selected={g.gameId === selectedGameId}
              onClick={() => onSelect(g.gameId)}
              tColor={tColor}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Row({
  game,
  striped,
  selected,
  onClick,
  tColor,
}: {
  game: PlayerRecentGame;
  striped: boolean;
  selected: boolean;
  onClick: () => void;
  tColor: string;
}) {
  const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(
    new Date(game.date),
  );
  const oppLabel = `${game.isHome ? "vs" : "@"} ${game.opponent}`;
  const resultColor =
    game.result === "W" ? "var(--success)" : game.result === "L" ? "var(--danger)" : "var(--text-muted)";
  const fgStr = `${game.fgMade}/${game.fgAttempted}`;
  const threeStr = game.threesAttempted != null
    ? `${game.threesMade}/${game.threesAttempted}`
    : `${game.threesMade}`;
  const ftStr = `${game.ftMade}/${game.ftAttempted}`;
  const plusMinus = game.plusMinus;
  const plusMinusColor =
    plusMinus == null ? "var(--text-muted)" : plusMinus > 0 ? "var(--success)" : plusMinus < 0 ? "var(--danger)" : "inherit";
  const baseBg = striped ? "var(--surface-alt)" : "transparent";
  const selectedBg = `color-mix(in srgb, ${tColor} 14%, transparent)`;
  return (
    <tr
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      tabIndex={0}
      role="button"
      aria-pressed={selected}
      aria-label={`${oppLabel} ${dateLabel}, ${game.points} points. Click to ${selected ? "exit" : "isolate"} this game on the shot chart.`}
      style={{
        background: selected ? selectedBg : baseBg,
        cursor: "pointer",
        outline: selected ? `1px solid color-mix(in srgb, ${tColor} 55%, transparent)` : "none",
        transition: "background 120ms ease",
      }}
      onMouseEnter={(e) => {
        if (!selected) {
          e.currentTarget.style.background = `color-mix(in srgb, ${tColor} 7%, transparent)`;
        }
      }}
      onMouseLeave={(e) => {
        if (!selected) {
          e.currentTarget.style.background = baseBg;
        }
      }}
      title="Click to isolate this game on the shot chart"
    >
      <Td>{dateLabel}</Td>
      <Td>{oppLabel}</Td>
      <Td>
        <span style={{ color: resultColor, fontWeight: 700 }}>{game.result ?? "—"}</span>
      </Td>
      <Td right>{Math.round(game.minutes)}</Td>
      <Td right strong>{game.points}</Td>
      <Td right>{game.rebounds}</Td>
      <Td right>{game.assists}</Td>
      <Td right>{game.steals ?? "—"}</Td>
      <Td right>{game.blocks ?? "—"}</Td>
      <Td right>{game.turnovers ?? "—"}</Td>
      <Td right colorMuted>{fgStr}</Td>
      <Td right colorMuted>{threeStr}</Td>
      <Td right colorMuted>{ftStr}</Td>
      <Td right>
        <span style={{ color: plusMinusColor }}>
          {plusMinus == null ? "—" : plusMinus > 0 ? `+${plusMinus}` : plusMinus}
        </span>
      </Td>
    </tr>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return (
    <th
      scope="col"
      style={{
        textAlign: right ? "right" : "left",
        padding: "0.45rem 0.55rem",
        borderBottom: "1px solid var(--surface-border)",
        fontWeight: 600,
        fontSize: "0.66rem",
        textTransform: "uppercase",
        letterSpacing: "0.05em",
      }}
    >
      {children}
    </th>
  );
}

function Td({
  children,
  right,
  strong,
  colorMuted,
}: {
  children: React.ReactNode;
  right?: boolean;
  strong?: boolean;
  colorMuted?: boolean;
}) {
  return (
    <td
      style={{
        textAlign: right ? "right" : "left",
        padding: "0.45rem 0.55rem",
        fontWeight: strong ? 700 : 400,
        color: colorMuted ? "var(--text-muted)" : "var(--text-primary)",
      }}
    >
      {children}
    </td>
  );
}

// ============================================================================
// On/off impact card.
// ============================================================================

function ImpactCard({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub: string;
  accent?: string;
}) {
  return (
    <div
      style={{
        background: "var(--surface-alt)",
        border: `1px solid ${accent ?? "var(--surface-border)"}`,
        borderRadius: 10,
        padding: "0.85rem 1rem",
      }}
    >
      <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", letterSpacing: "0.04em" }}>
        {label}
      </div>
      <div
        style={{
          fontSize: "1.5rem",
          fontWeight: 700,
          color: accent ?? "var(--text-primary)",
          marginTop: 4,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </div>
      <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: 2 }}>{sub}</div>
    </div>
  );
}

function PlayerPageSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading player">
      <DocumentHead title="Loading…" noIndex />
      <div className="lfg-skeleton" style={{ width: 120, height: 14, marginBottom: "0.85rem" }} />
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--surface-border)",
          borderRadius: 16,
          overflow: "hidden",
          boxShadow: "var(--shadow-card)",
        }}
      >
        <div style={{ padding: "1.6rem" }}>
          <div style={{ display: "flex", gap: "1.3rem", alignItems: "center" }}>
            <div className="lfg-skeleton" style={{ width: 104, height: 104, borderRadius: "50%" }} />
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="lfg-skeleton" style={{ width: "60%", height: 28 }} />
              <div className="lfg-skeleton" style={{ width: "40%", height: 14 }} />
              <div style={{ display: "flex", gap: "1rem", marginTop: 14, flexWrap: "wrap" }}>
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="lfg-skeleton" style={{ width: 50, height: 36 }} />
                ))}
              </div>
            </div>
          </div>
        </div>
        <div style={{ padding: "1.2rem 1.4rem", borderTop: "1px solid var(--surface-border)", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "0.65rem" }}>
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="lfg-skeleton" style={{ height: 80 }} />
          ))}
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Formatters.
// ============================================================================

function fmt1(v: number | null | undefined): string {
  return typeof v === "number" ? v.toFixed(1) : "—";
}
function fmtPct(v: number | null | undefined): string {
  return typeof v === "number" ? `${(v * 100).toFixed(1)}%` : "—";
}
function fmtSigned(v: number | null | undefined): string {
  if (typeof v !== "number") return "—";
  const r = v.toFixed(1);
  return v > 0 ? `+${r}` : r;
}
