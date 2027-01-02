import { useEffect, useId, useMemo, useRef, useState } from "react";
import { fetchPlayers, fetchMatchup, fetchShotChart, Player, MatchupData, ShotBin, RawShot } from "../api";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { useViewState } from "../components/NavigationHistory";
import { NbaComparison } from "../components/NbaStats";
import { FeedFailure } from "../components/FeedFailure";
import { ShotChart } from "../components/ShotChart";
import { DocumentHead } from "../components/DocumentHead";
import { PlayerAvatar, playerPhotos } from "../components/PlayerAvatar";
import { teamColor } from "../lib/teamColors";
import { track } from "../lib/analytics";

const fetchRoster = () => fetchPlayers(1, undefined, 1000);

export function MatchupExplorer() {
  // Mount-only — tracks "user opened the matchup explorer".
  useEffect(() => {
    track("matchup_explored");
  }, []);
  const roster = useBoardFeed(fetchRoster, 450, true);
  const [keepComparison, setKeepComparison] = useViewState("keepComparison", false);
  const players = roster.value?.data ?? [];
  const [offPlayerId, setOffPlayerId] = useViewState("offPlayerId", "");
  const [defPlayerId, setDefPlayerId] = useViewState("defPlayerId", "");
  const [offSearch, setOffSearch] = useViewState("offSearch", "");
  const [defSearch, setDefSearch] = useViewState("defSearch", "");
  const [matchup, setMatchup] = useState<MatchupData | null>(null);
  const [offShots, setOffShots] = useState<ShotBin[]>([]);
  // Raw shot coordinates surfaced when a defender is selected — lets
  // the chart render individual dots rather than hex bins, so the
  // displayed shot count matches what the user can count on the
  // chart (May 2026 fix). Unfiltered mode keeps using bins via
  // `offShots` because aggregating 700+ shots into hexes is the
  // right viz at that scale.
  const [matchupRawShots, setMatchupRawShots] = useState<RawShot[] | null>(null);
  // shotsVsDefender = number of Shot ROWS we have in the DB for this
  // player in the matchup games. Used to compute the chart-shown-vs-
  // matchup-actual gap, not as the authoritative matchup count.
  const [shotsVsDefender, setShotsVsDefender] = useState<number>(0);
  const [matchupGameCount, setMatchupGameCount] = useState<number>(0);
  const [matchupMinutes, setMatchupMinutes] = useState<number>(0);
  // Authoritative matchup totals from PlayerDefenderMatchup
  // (NBA boxscorematchupsv3). These are the REAL shots-vs-this-
  // defender numbers — what the user expects to see in the header.
  const [matchupFga, setMatchupFga] = useState<number>(0);
  const [matchupFgm, setMatchupFgm] = useState<number>(0);
  const [matchupThreesAttempted, setMatchupThreesAttempted] = useState<number>(0);
  const [matchupThreesMade, setMatchupThreesMade] = useState<number>(0);
  const [matchupPoints, setMatchupPoints] = useState<number>(0);
  const [shotStatus, setShotStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const filteredOff = useMemo(() => filterPlayers(players, offSearch), [players, offSearch]);
  const filteredDef = useMemo(() => filterPlayers(players, defSearch), [players, defSearch]);

  const offPlayer = players.find((p) => p.id === offPlayerId);
  const defPlayer = players.find((p) => p.id === defPlayerId);
  const bothSelected = !!offPlayer && !!defPlayer;

  // Tracks the (off, def) pair for the most recently-completed
  // comparison. The auto-recompute effect below uses this to skip
  // refetching the same pair after handleSwap / handleCompare have
  // already kicked off the request directly.
  const lastComparedRef = useRef<{ off: string; def: string } | null>(null);
  // Fix (May 2026 review): rapid pair changes (clicking through several
  // defenders, or typing in search before the previous pair's response
  // returns) could cause an OLDER fetch to resolve LAST and overwrite
  // the user's current pair with stale data. Track a monotonic request
  // id; only the latest one is allowed to call setState.
  const requestIdRef = useRef(0);

  // Accepts explicit IDs so callers (e.g. handleSwap) can fire the
  // comparison with the just-swapped values without waiting for state
  // to flush — React's setState is async so reading offPlayerId here
  // would still see the OLD value if we called this right after a swap.
  const runCompare = async (offId: string, defId: string) => {
    if (!offId || !defId) return;
    lastComparedRef.current = { off: offId, def: defId };
    const myRequestId = ++requestIdRef.current;
    setLoading(true);
    setError("");
    setMatchup(null);
    setShotStatus("loading");
    // The matchup is useful even if shot locations arrive late or fail.
    void fetchShotChart(offId, "hex", defId).then((shotRes) => {
      if (requestIdRef.current !== myRequestId) return;
      if (shotRes.data.mode === "hex") {
        setOffShots(shotRes.data.bins);
        setMatchupRawShots(shotRes.data.rawShots ?? null);
        setShotsVsDefender(shotRes.data.defenderShotCount ?? 0);
        setMatchupGameCount(shotRes.data.matchupGameCount ?? 0);
        setMatchupMinutes(shotRes.data.matchupMinutes ?? 0);
        setMatchupFga(shotRes.data.matchupFga ?? 0);
        setMatchupFgm(shotRes.data.matchupFgm ?? 0);
        setMatchupThreesAttempted(shotRes.data.matchupThreesAttempted ?? 0);
        setMatchupThreesMade(shotRes.data.matchupThreesMade ?? 0);
        setMatchupPoints(shotRes.data.matchupPoints ?? 0);
        setShotStatus("ready");
      } else {
        setShotStatus("unavailable");
      }
    }).catch(() => {
      if (requestIdRef.current === myRequestId) setShotStatus("unavailable");
    });
    try {
      const matchupRes = await fetchMatchup(offId, defId);
      if (requestIdRef.current === myRequestId) setMatchup(matchupRes.data);
    } catch (e) {
      if (requestIdRef.current !== myRequestId) return;
      setError(e instanceof Error ? e.message : "Failed to fetch matchup data");
    } finally {
      if (requestIdRef.current === myRequestId) setLoading(false);
    }
  };

  // Auto-fire the comparison whenever BOTH players are selected and
  // the pair differs from the last one we fetched. This replaces the
  // explicit Compare button — the moment you pick a defender (or
  // change either player), the request fires automatically. Guards:
  //   1. The current roster must confirm both restored IDs and the
  //      head-to-head view must be active.
  //   2. The pair must differ from the most recently-fetched pair
  //      (avoids redundant refetch right after handleSwap fires
  //      runCompare directly)
  useEffect(() => {
    if (!bothSelected || keepComparison) {
      requestIdRef.current++;
      lastComparedRef.current = null;
      setLoading(false);
      setMatchup(null);
      return;
    }
    const last = lastComparedRef.current;
    if (last && last.off === offPlayerId && last.def === defPlayerId) return;
    void runCompare(offPlayerId, defPlayerId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offPlayerId, defPlayerId, bothSelected, keepComparison]);

  // Track shot chart views — fires once per shooter selection, not on
  // every re-render. defPlayerId is reported as a property so we can
  // distinguish "shooter only" views from "shooter vs defender" views
  // in the dashboard.
  useEffect(() => {
    if (!offPlayerId) return;
    track("shot_chart_viewed", {
      shooterId: offPlayerId,
      defenderId: defPlayerId || null,
    });
  }, [offPlayerId, defPlayerId]);

  // Swap auto-fires the comparison so the user sees the inverse matchup
  // immediately — no second click required.
  const handleSwap = () => {
    const newOff = defPlayerId;
    const newDef = offPlayerId;
    setOffPlayerId(newOff);
    setDefPlayerId(newDef);
    setOffSearch("");
    setDefSearch("");
    if (newOff && newDef) {
      void runCompare(newOff, newDef);
    } else {
      setMatchup(null);
      setOffShots([]);
      setShotsVsDefender(0);
      setMatchupGameCount(0);
      setMatchupMinutes(0);
    }
  };

  const handleReset = () => {
    setOffPlayerId("");
    setDefPlayerId("");
    setOffSearch("");
    setDefSearch("");
    setMatchup(null);
    setOffShots([]);
    setShotsVsDefender(0);
    setMatchupGameCount(0);
    setMatchupMinutes(0);
    setError("");
    lastComparedRef.current = null;
  };

  // A delayed recovery must not silently discard an active comparison.
  if (keepComparison || roster.status === "unavailable" || (roster.status === "loading" && roster.delayed)) {
    return (
      <>
        <DocumentHead title="Compare NBA players" />
        {roster.status === "ready" ? (
          <div className="nba-note" role="status">
            <span>Multi-season matchup history is available.</span>
            <button type="button" className="dash-refresh" onClick={() => setKeepComparison(false)}>
              Switch to head-to-head
            </button>
          </div>
        ) : roster.status === "unavailable" ? (
          <div className="nba-note" role="status">
            <span>Head-to-head history couldn't load. You can still compare players.</span>
            <button type="button" className="dash-refresh" onClick={roster.retry}>Retry head-to-head</button>
          </div>
        ) : null}
        <NbaComparison onInteract={() => setKeepComparison(true)} />
      </>
    );
  }

  // A defender can force no attempts or send the scorer to the free throw line.
  const noMatchupData = matchup != null && matchup.totalContestedShots === 0 &&
    !matchup.gamesPlayed && !matchup.partialPoss && !matchup.trackedPoints;

  return (
    <div>
      <DocumentHead
        title="Matchup Explorer"
        description="Compare any NBA offensive player against any defender. Head-to-head FG%, points per shot, zone breakdown, and the offensive shot chart."
      />

      {/* Outer card — wraps the whole page so the picker, results, and shot chart
          read as one piece of UI rather than three loose sections. Mirrors the
          single-container shell used on the Player page. */}
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--surface-border)",
          borderRadius: 16,
          // NOTE: deliberately NOT setting `overflow: hidden` here.
          // The picker dropdowns are absolutely positioned and need
          // to render beyond the bottom edge of this card when no
          // comparison is loaded yet — clipping them was the cause
          // of the "only 3 players visible" bug.
          boxShadow: "var(--shadow-card)",
        }}
      >
        {/* Top edge — gradient stripe so the page feels intentional rather
            than a bare form. We round its top corners explicitly to
            match the card's `borderRadius` since the card itself no
            longer clips overflow. */}
        <div
          style={{
            height: 4,
            background:
              "linear-gradient(90deg, var(--accent) 0%, color-mix(in srgb, var(--accent) 55%, transparent) 100%)",
            borderTopLeftRadius: 16,
            borderTopRightRadius: 16,
          }}
        />

        {/* Hero header */}
        <div style={{ padding: "1.5rem 1.6rem 1.25rem" }}>
          <div className="lfg-eyebrow">Compare</div>
          <h1
            style={{
              margin: "0.15rem 0 0.45rem",
              fontSize: "clamp(1.5rem, 3.6vw, 2.05rem)",
              letterSpacing: "-0.01em",
              color: "var(--text-primary)",
            }}
          >
            Matchup Explorer
          </h1>
          <p
            style={{
              margin: 0,
              color: "var(--text-secondary)",
              fontSize: "0.95rem",
              maxWidth: 720,
              lineHeight: 1.45,
            }}
          >
            Pick an offensive player and a defender. We pull head-to-head matchup
            data straight from NBA Stats — contested shots, FG%, points per shot,
            and a zone-by-zone breakdown — alongside the offensive player's full
            shot chart.
          </p>
          <button type="button" className="dash-refresh" style={{ marginTop: ".8rem" }}
            onClick={() => setKeepComparison(true)}>
            Browse NBA defender totals by season
          </button>
        </div>

        {/* Picker section */}
        <div
          style={{
            padding: "0 1.6rem 1.4rem",
            borderTop: "1px solid var(--surface-border)",
            paddingTop: "1.25rem",
          }}
        >
          {roster.status === "loading" && (
            <p style={{ color: "var(--text-muted)", margin: "0 0 0.75rem" }} aria-live="polite">
              Loading players…
            </p>
          )}

          {roster.status === "ready" && players.length < 100 && (
            <p role="status">The player list may be incomplete.</p>
          )}

          {/* Pickers row — two equal columns with a visual VS divider in
              the middle. Stacks on mobile. The Compare button lives BELOW
              this row in its own action bar, so it can never be visually
              misaligned with the picker controls. */}
          <div
            className="lfg-matchup-pickers"
            style={{
              display: "grid",
              gridTemplateColumns: "1fr auto 1fr",
              gap: "1rem",
              alignItems: "stretch",
            }}
          >
            <PlayerPicker
              label="Offensive Player"
              accentLabel="Scorer"
              search={offSearch}
              onSearch={setOffSearch}
              players={filteredOff}
              allPlayers={players}
              selectedId={offPlayerId}
              onSelect={setOffPlayerId}
            />

            {/* VS divider — only really pops on wide screens. CSS will
                hide it on narrow widths via the lfg-matchup-vs class. */}
            <div
              className="lfg-matchup-vs"
              aria-hidden="true"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                paddingTop: 22, // align with input/select baseline
              }}
            >
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 44,
                  height: 44,
                  borderRadius: "50%",
                  background: "var(--accent-soft)",
                  border: "1px solid var(--surface-border)",
                  color: "var(--text-primary)",
                  fontWeight: 700,
                  fontSize: 13,
                  letterSpacing: "0.04em",
                }}
              >
                VS
              </div>
            </div>

            <PlayerPicker
              label="Defensive Player"
              accentLabel="Defender"
              search={defSearch}
              onSearch={setDefSearch}
              players={filteredDef}
              allPlayers={players}
              selectedId={defPlayerId}
              onSelect={setDefPlayerId}
            />
          </div>

          {/* Action bar — Compare button removed (auto-fires on
              selection). Only secondary actions (Swap / Reset) remain
              when both players are picked. Hidden entirely while no
              pair is set so the empty state isn't cluttered. */}
          {bothSelected && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: "0.5rem",
                marginTop: "1.1rem",
              }}
            >
              <button
                type="button"
                onClick={handleSwap}
                className="lfg-btn lfg-btn--ghost lfg-btn--sm"
                title="Swap offense and defense"
              >
                ⇄ Swap
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="lfg-btn lfg-btn--ghost lfg-btn--sm"
              >
                Reset
              </button>
            </div>
          )}

          {error && bothSelected && (
            <FeedFailure label="the comparison" retry={() => void runCompare(offPlayerId, defPlayerId)} />
          )}
        </div>

        {/* Results section.
            We render in this priority order:
              1. Loading skeleton — while a fetch is in flight (covers
                 both initial pair AND auto-recompute on swap).
              2. No-data empty state — fetch completed but the pair
                 didn't cross.
              3. Real results — full stats + chart.
            The loading branch comes FIRST so we don't briefly flash
            stale data underneath the spinner during auto-recompute. */}
        {loading && (
          <div
            style={{
              padding: "2rem 1.6rem",
              borderTop: "1px solid var(--surface-border)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "0.85rem",
              color: "var(--text-muted)",
            }}
            aria-live="polite"
          >
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: "50%",
                border: "3px solid var(--surface-border)",
                borderTopColor: "var(--accent)",
                animation: "lfg-spin 0.9s linear infinite",
              }}
              aria-hidden="true"
            />
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-secondary)" }}>
              {offPlayer && defPlayer
                ? `Looking up ${offPlayer.lastName} vs ${defPlayer.lastName}…`
                : "Loading matchup…"}
            </div>
            <div style={{ fontSize: 12 }}>
              Pulling head-to-head stats and shot chart
            </div>
          </div>
        )}

        {!loading && matchup && noMatchupData && (
          <div
            style={{
              padding: "1.4rem 1.6rem 1.6rem",
              borderTop: "1px solid var(--surface-border)",
            }}
          >
            <div className="lfg-empty">
              <div className="lfg-empty-title">No matchup data returned</div>
              <div>
                {matchup.reason ??
                  "These two players haven't guarded each other in our matchup data yet."}
              </div>
            </div>
          </div>
        )}

        {!loading && matchup && !noMatchupData && (
          <div
            style={{
              borderTop: "1px solid var(--surface-border)",
              padding: "1.4rem 1.6rem 1.6rem",
            }}
          >
            {/* Matchup banner — big circular headshots flanking a VS
                badge. Gives the page a visual anchor once a result is
                loaded; users see "this is who you're looking at"
                without having to scan the picker chips above. */}
            {offPlayer && defPlayer && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "1rem",
                  marginBottom: "1.4rem",
                  flexWrap: "wrap",
                }}
              >
                <PlayerSide player={offPlayer} role="Offense" align="right" />
                <div
                  aria-hidden="true"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 56,
                    height: 56,
                    borderRadius: "50%",
                    background:
                      "linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 50%, var(--accent-soft)))",
                    color: "white",
                    fontWeight: 800,
                    fontSize: 14,
                    letterSpacing: "0.05em",
                    boxShadow: "var(--shadow-card)",
                    flexShrink: 0,
                  }}
                >
                  VS
                </div>
                <PlayerSide player={defPlayer} role="Defense" align="left" />
              </div>
            )}

            <div
              className="lfg-matchup-results"
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                gap: "1.5rem",
              }}
            >
              {/* Left: Head-to-head + zone breakdown */}
              <div style={{ minWidth: 0 }}>
                <SectionTitle
                  eyebrow="Head-to-Head"
                  title={
                    offPlayer && defPlayer
                      ? `${offPlayer.lastName} vs ${defPlayer.lastName}`
                      : "Head-to-Head Stats"
                  }
                />
                {(matchup.source === "nba-live" || matchup.source === "local-aggregate") && (
                  <p
                    style={{
                      fontSize: 12,
                      color: "var(--text-muted)",
                      margin: "0.15rem 0 0.6rem",
                      lineHeight: 1.4,
                    }}
                  >
                    {matchup.source === "local-aggregate" ? (
                      <>
                        Local aggregate · {matchup.gamesPlayed ?? 0} games
                        {matchup.partialPoss != null
                          ? ` · ${matchup.partialPoss.toFixed(1)} matchup poss`
                          : ""}
                        {matchup.seasons && matchup.seasons.length > 0
                          ? ` · ${matchup.seasons.join(", ")}`
                          : ""}
                      </>
                    ) : (
                      <>
                        Live from NBA Stats
                        {matchup.liveSeason ? ` (${matchup.liveSeason})` : ""}
                        {" · "}
                        {matchup.gamesPlayed ?? 0} games
                        {matchup.partialPoss != null
                          ? ` · ${matchup.partialPoss.toFixed(1)} matchup poss`
                          : ""}
                      </>
                    )}
                  </p>
                )}

                {/* Stat tile grid — replaces the plain Row stack with
                    visually weighted cards. Three across on wide, two on
                    narrow. FG% gets a color cue. */}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
                    gap: "0.6rem",
                    marginBottom: "1rem",
                  }}
                >
                  <StatTile label="Shots" value={matchup.totalContestedShots} />
                  <StatTile label="Made" value={matchup.contestedMakes} />
                  <StatTile
                    label="FG%"
                    value={matchup.totalContestedShots ? `${(matchup.contestedFgPct * 100).toFixed(1)}%` : "—"}
                    accent={fgPctAccent(matchup.contestedFgPct)}
                  />
                  <StatTile label={matchup.trackedPoints != null ? "Points" : "FG points"} value={matchup.trackedPoints ?? matchup.pointsScored} />
                  <StatTile label="PPS" value={matchup.totalContestedShots ? matchup.pointsPerShot.toFixed(2) : "—"} />
                </div>
                <p className="nba-source">
                  {matchup.trackedPoints != null && "Tracked points include free throws. "}
                  PPS measures field-goal points per attempt.
                </p>

                {matchup.zoneBreakdown.length > 0 && (
                  <div>
                    <SectionTitle eyebrow="By Zone" title="Zone Breakdown" small />
                    {/* May 2026: data-source caveat. Prior version surfaced
                        FGM/FGA per zone with no disclaimer, while the
                        adjacent shot chart sometimes showed zero plotted
                        shots — confusing users (e.g. "table says 10/7,
                        chart shows nothing"). The mismatch is real and
                        structural: NBA's boxscorematchupsv3 returns per-
                        pair shot tallies but the PBP feed does NOT tag
                        individual shots with closest-defender, so the
                        spatial chart's source (Shot.defenderId) is
                        almost always empty for the same pair. Surface
                        the discrepancy explicitly. */}
                    <p
                      style={{
                        fontSize: 11,
                        color: "var(--text-muted)",
                        margin: "0.2rem 0 0.4rem",
                        lineHeight: 1.4,
                      }}
                    >
                      ⓘ FGM/FGA come from NBA's per-pair matchup feed
                      (aggregate counts when these two were on the floor
                      together). NBA's PBP feed does NOT tag individual
                      shots with the closest defender, so these counts
                      may not line up with the spatial chart →
                    </p>
                    {matchup.totalContestedShots < 5 && (
                      <p
                        style={{
                          fontSize: 11,
                          color: "var(--accent-warning, #c97a1f)",
                          margin: "0 0 0.4rem",
                          fontWeight: 600,
                        }}
                      >
                        ⚠ Small sample ({matchup.totalContestedShots} total
                        shots) — directional only, not a reliable rate.
                      </p>
                    )}
                    <div className="lfg-table-wrap" style={{ marginTop: "0.4rem" }}>
                      <div className="lfg-table-scroll">
                        <table className="lfg-table">
                          <thead>
                            <tr>
                              <th scope="col">Zone</th>
                              <th scope="col">FGM/FGA</th>
                              <th scope="col">FG%</th>
                            </tr>
                          </thead>
                          <tbody>
                            {matchup.zoneBreakdown.map((z) => (
                              <tr key={z.zone}>
                                <td>{z.zone}</td>
                                <td>
                                  {z.makes}/{z.attempts}
                                </td>
                                <td
                                  style={{
                                    color: fgPctAccent(z.fgPct) ?? "var(--text-primary)",
                                    fontWeight: 600,
                                  }}
                                >
                                  {(z.fgPct * 100).toFixed(1)}%
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Right: shot chart — narrowed to ONLY shots taken with
                  the selected defender as primary defender (Shot.defenderId
                  from boxscorematchupsv3). Empty state when they've never
                  crossed in our shot-tracking data. */}
              <div style={{ minWidth: 0 }}>
                <SectionTitle
                  eyebrow={
                    defPlayer
                      ? `Shots vs ${defPlayer.lastName}`
                      : "Shots vs Defender"
                  }
                  title={
                    offPlayer && defPlayer
                      ? `${offPlayer.firstName} ${offPlayer.lastName} — guarded by ${defPlayer.firstName} ${defPlayer.lastName}`
                      : "Offensive Player Shot Chart"
                  }
                />
                {shotStatus === "loading" ? (
                  <p role="status">Loading shot locations…</p>
                ) : shotStatus === "unavailable" ? (
                  <p role="status">Shot locations are unavailable for this matchup.</p>
                ) : (
                  <>
                <p
                  style={{
                    fontSize: 12,
                    color: "var(--text-muted)",
                    margin: "0.15rem 0 0.6rem",
                    lineHeight: 1.45,
                  }}
                >
                  {matchupGameCount > 0 ? (
                    <>
                      {/* Lead with the AUTHORITATIVE matchup count from
                          NBA's boxscorematchupsv3 endpoint — what the
                          user actually wants to know. */}
                      <strong style={{ color: "var(--text-primary)" }}>
                        {matchupFga} attempt{matchupFga === 1 ? "" : "s"}
                        {matchupFga > 0 ? ` (${matchupFgm}/${matchupFga} FG` : ""}
                        {matchupFga > 0 && matchupThreesAttempted > 0
                          ? `, ${matchupThreesMade}/${matchupThreesAttempted} 3PT`
                          : ""}
                        {matchupFga > 0 ? `, ${matchupPoints} pts)` : ""}
                      </strong>{" "}
                      vs {defPlayer?.lastName ?? "this defender"} across{" "}
                      {matchupGameCount} game{matchupGameCount === 1 ? "" : "s"}
                      {matchupMinutes > 0
                        ? ` · ${matchupMinutes.toFixed(1)} matchup min`
                        : ""}
                      .
                      <br />
                      <span style={{ opacity: 0.75 }}>
                        {/* Honest framing about what the chart is. The
                            chart can't be filtered to just-the-1-shot-vs-
                            Achiuwa because NBA's PBP feed doesn't tag
                            individual shots with defender ids. So we
                            show all of {Shooter}'s shots in those games
                            as context, and label the gap if we have
                            fewer Shot rows than the matchup says. */}
                        ⓘ Chart below shows{" "}
                        {shotsVsDefender > 0
                          ? `${shotsVsDefender} of ${offPlayer?.lastName ?? "the shooter"}'s shots`
                          : "no shot locations"}
                        {" "}from those {matchupGameCount} games. NBA's PBP
                        doesn't tag shots with defenders, so we can't
                        isolate which were specifically vs{" "}
                        {defPlayer?.lastName ?? "this defender"}.
                        {shotsVsDefender > 0 && shotsVsDefender < matchupFga ? (
                          <>
                            {" "}<span style={{ color: "var(--warning, #d97706)" }}>
                              Note:
                            </span>{" "}
                            our PBP coverage is missing {matchupFga - shotsVsDefender}{" "}
                            of the {matchupFga} matchup attempts (older games).
                          </>
                        ) : null}
                      </span>
                    </>
                  ) : (
                    "No qualifying matchup games (boxscorematchupsv3 requires ≥1.0 matchup minute or ≥5 partial possessions)."
                  )}
                </p>
                <div style={{ marginTop: "0.4rem" }}>
                  {/* When a defender is selected, render individual shot
                      dots (rawShots) so the visible chart matches the
                      "X shots" count above. Hex bins aggregate 10-30
                      shots into 3-5 hexagons, which used to make the
                      count and the chart look inconsistent (e.g., "10
                      shots" with only 3 hexagons rendered). With
                      individual dots there's a 1:1 mapping. Falls back
                      to bins for the unfiltered season-wide view. */}
                  {matchupRawShots && matchupRawShots.length > 0 ? (
                    <ShotChart
                      bins={offShots}
                      rawShots={matchupRawShots}
                      isolatedTitle={
                        defPlayer
                          ? `vs ${defPlayer.firstName} ${defPlayer.lastName}`
                          : null
                      }
                    />
                  ) : (
                    <ShotChart bins={offShots} />
                  )}
                </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Color cue for FG% — red when defense is winning the shot, amber neutral,
// green when offense is. Same thresholds the Player page uses.
function fgPctAccent(pct: number): string | undefined {
  if (pct >= 0.5) return "#22c55e"; // green
  if (pct >= 0.4) return "#f59e0b"; // amber
  return "#ef4444"; // red
}

function SectionTitle({
  eyebrow,
  title,
  small,
}: {
  eyebrow?: string;
  title: string;
  small?: boolean;
}) {
  return (
    <div style={{ marginBottom: "0.25rem" }}>
      {eyebrow && <div className="lfg-eyebrow">{eyebrow}</div>}
      <h2
        style={{
          margin: "0.1rem 0 0",
          fontSize: small ? "0.95rem" : "1.15rem",
          color: "var(--text-primary)",
          letterSpacing: "-0.005em",
        }}
      >
        {title}
      </h2>
    </div>
  );
}

// One side of the matchup banner — circular headshot (large), name,
// team abbrev, and a role tag (Offense / Defense). The `align` prop
// controls which side of the avatar the text sits on so the two sides
// mirror each other across the central VS badge.
function PlayerSide({
  player,
  role,
  align,
}: {
  player: Player;
  role: "Offense" | "Defense";
  align: "left" | "right";
}) {
  const tColor = player.team ? teamColor(player.team.abbreviation) : "var(--accent)";
  const isRight = align === "right";
  return (
    <div
      style={{
        display: "flex",
        flexDirection: isRight ? "row-reverse" : "row",
        alignItems: "center",
        gap: "0.75rem",
        minWidth: 0,
        maxWidth: 280,
      }}
    >
      <PlayerAvatar
        name={`${player.firstName} ${player.lastName}`}
        {...playerPhotos(player)}
        tintColor={tColor}
        size={84}
        ringWidth={3}
      />
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: isRight ? "flex-end" : "flex-start",
          minWidth: 0,
          textAlign: isRight ? "right" : "left",
        }}
      >
        <div
          style={{
            fontSize: 10,
            color: "var(--text-secondary)",
            textTransform: "uppercase",
            letterSpacing: "0.08em",
            fontWeight: 700,
          }}
        >
          {role}
        </div>
        <div
          style={{
            fontSize: "1rem",
            fontWeight: 700,
            color: "var(--text-primary)",
            lineHeight: 1.2,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            maxWidth: 200,
          }}
          title={`${player.firstName} ${player.lastName}`}
        >
          {player.firstName} {player.lastName}
        </div>
        <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          {player.team?.abbreviation ?? "—"}
          {player.position ? ` · ${player.position}` : ""}
        </div>
      </div>
    </div>
  );
}

function StatTile({
  label,
  value,
  accent,
}: {
  label: string;
  value: string | number;
  accent?: string;
}) {
  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 10,
        padding: "0.65rem 0.75rem",
        display: "flex",
        flexDirection: "column",
        gap: 2,
        minWidth: 0,
      }}
    >
      <div
        style={{
          fontSize: 11,
          color: "var(--text-muted)",
          textTransform: "uppercase",
          letterSpacing: "0.06em",
          fontWeight: 600,
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: "1.35rem",
          fontWeight: 700,
          color: accent ?? "var(--text-primary)",
          lineHeight: 1.1,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </div>
    </div>
  );
}

// Tokenize on whitespace so multi-word queries match in either order
// ("santi aldama" and "aldama santi" both hit "Santi Aldama"). A plain
// substring check on the joined "first last" string only handled the
// natural order and missed reversed input. Each token must match at
// least one of firstName / lastName / team abbreviation; all tokens
// must match somewhere — same AND-of-ORs shape the backend uses.
function filterPlayers(players: Player[], search: string): Player[] {
  const tokens = search
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return players;
  return players.filter((p) => {
    const first = p.firstName.toLowerCase();
    const last = p.lastName.toLowerCase();
    const tri = p.team?.abbreviation?.toLowerCase() ?? "";
    return tokens.every(
      (t) => first.includes(t) || last.includes(t) || tri.includes(t),
    );
  });
}

function PlayerPicker({
  label,
  accentLabel,
  search,
  onSearch,
  players,
  allPlayers,
  selectedId,
  onSelect,
}: {
  label: string;
  accentLabel?: string;
  search: string;
  onSearch: (v: string) => void;
  players: Player[];
  allPlayers: Player[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const inputId = useId();
  const listId = useId();
  const selected = allPlayers.find((p) => p.id === selectedId);
  const [activeIndex, setActiveIndex] = useState(0);
  // Dropdown defaults to CLOSED — opens only when the user clicks
  // or focuses the input. Avoids the page popping up with two giant
  // 260-row dropdowns on first load (visual noise, especially on
  // mobile). User explicitly requested the dropdown not auto-show
  // when first navigating to the Matchup Explorer tab.
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setActiveIndex(0);
  }, [search, players.length]);

  // Esc + click-outside dismisses the dropdown. Listener only attached
  // while open so we don't waste cycles on a global handler at rest.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const handlePick = (id: string) => {
    onSelect(id);
    onSearch("");
    setOpen(false);
  };
  // Click on the chip → open the dropdown to browse, but do NOT
  // clear the current selection. If the user picks a new player it
  // gets replaced; if they click outside / press Esc, the original
  // selection survives. This is the "I want to look around but
  // might keep what I have" affordance.
  const handleChange = () => {
    onSearch("");
    setOpen(true);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setOpen(false);
      return;
    }
    if (!open) {
      // Any other navigation key re-opens the dropdown so the user
      // doesn't get stuck after dismissing it.
      if (
        e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "Enter" ||
        e.key.length === 1
      ) {
        setOpen(true);
      }
      return;
    }
    if (players.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(players.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const p = players[activeIndex];
      if (p) handlePick(p.id);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveIndex(players.length - 1);
    }
  };

  useEffect(() => {
    if (!listRef.current) return;
    const active = listRef.current.querySelector<HTMLElement>(
      `[data-option-index="${activeIndex}"]`,
    );
    active?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <div
      ref={containerRef}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        minWidth: 0,
        background: "var(--surface)",
        border: "1px solid var(--surface-border)",
        borderRadius: 12,
        padding: "0.8rem 0.85rem",
        // Anchor for the absolutely-positioned dropdown below.
        position: "relative",
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
        <label htmlFor={inputId} className="lfg-eyebrow" style={{ marginBottom: 0 }}>
          {label}
        </label>
        {accentLabel && (
          <span
            style={{
              fontSize: 10,
              color: "var(--text-muted)",
              textTransform: "uppercase",
              letterSpacing: "0.06em",
              fontWeight: 600,
            }}
          >
            {accentLabel}
          </span>
        )}
      </div>
      {selected && !open ? (
        // Full-width chip — visible when a player IS selected AND
        // the dropdown is closed. Clicking it opens the dropdown so
        // the user can browse alternates; the original selection is
        // PRESERVED unless they pick a different one. Click outside
        // or Esc dismisses without losing the current player.
        <button
          type="button"
          onClick={handleChange}
          title="Click to browse — original pick stays unless you choose a new one"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            padding: "0.7rem 0.75rem",
            borderRadius: 8,
            border: "1px solid var(--accent)",
            background: "var(--accent-soft)",
            color: "var(--text-primary)",
            cursor: "pointer",
            font: "inherit",
            textAlign: "center",
          }}
        >
          <span
            style={{
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: "100%",
            }}
          >
            <strong>
              {selected.firstName} {selected.lastName}
            </strong>{" "}
            <span style={{ color: "var(--text-secondary)" }}>
              ({selected.team?.abbreviation ?? "FA"})
            </span>
          </span>
        </button>
      ) : (
        <>
          <input
            id={inputId}
            type="search"
            value={search}
            onChange={(e) => {
              onSearch(e.target.value);
              if (!open) setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            placeholder={
              selected
                ? `Browse — ${selected.lastName} stays selected if you cancel`
                : "Search by name or team…"
            }
            autoComplete="off"
            className="lfg-input"
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={
              open && players[activeIndex] ? `${listId}-${players[activeIndex].id}` : undefined
            }
            onKeyDown={handleKeyDown}
          />
          {/* Dropdown floats absolutely below the input. Only renders
              while `open` is true. Default-open on first paint, but
              Esc / click-outside dismisses; re-focusing the input
              re-opens. Outer card no longer has overflow:hidden so
              this can render its full maxHeight (260px ≈ 8 rows). */}
          {open && (
          <div
            id={listId}
            role="listbox"
            aria-label={label}
            ref={listRef}
            style={{
              position: "absolute",
              top: "100%",
              left: 0,
              right: 0,
              marginTop: 4,
              maxHeight: 260,
              overflowY: "auto",
              borderRadius: 8,
              border: "1px solid var(--border-strong)",
              background: "var(--surface)",
              boxShadow: "var(--shadow-card)",
              zIndex: 30,
            }}
          >
            {players.length === 0 && (
              <div
                style={{ padding: "0.6rem 0.75rem", color: "var(--text-muted)", fontSize: 13 }}
              >
                No matches
              </div>
            )}
            {players.map((p, idx) => {
              const isActive = idx === activeIndex;
              return (
                <div
                  key={p.id}
                  id={`${listId}-${p.id}`}
                  role="option"
                  aria-selected={isActive}
                  data-option-index={idx}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => handlePick(p.id)}
                  style={{
                    padding: "0.45rem 0.7rem",
                    cursor: "pointer",
                    background: isActive ? "var(--accent-soft)" : "var(--surface)",
                    color: "var(--text-primary)",
                    fontSize: 13,
                    borderBottom: "1px solid var(--border-subtle)",
                  }}
                >
                  {p.firstName} {p.lastName}{" "}
                  <span style={{ color: "var(--text-muted)" }}>
                    ({p.team?.abbreviation ?? "FA"})
                  </span>
                </div>
              );
            })}
          </div>
          )}
        </>
      )}
    </div>
  );
}
