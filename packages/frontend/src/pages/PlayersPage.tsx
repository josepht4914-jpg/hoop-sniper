import { useViewState } from "../components/NavigationHistory";
import { useCallback, useEffect, useId } from "react";
import { validNbaId } from "../hooks/useNbaFeed";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { NbaDirectory } from "../components/NbaDirectory";
import { ModelNotice } from "../components/NbaShared";
import { Link } from "react-router-dom";
import { fetchPlayers, Player } from "../api";
import { PlayerPhoto, playerPhotos, profileEspnId } from "../components/PlayerAvatar";
import { teamColor } from "../lib/teamColors";
import { DocumentHead } from "../components/DocumentHead";

export function PlayersPage() {
  const [page, setPage] = useViewState("playerPage", 1);
  const [search, setSearch] = useViewState("playerSearch", "");
  const [debouncedSearch, setDebouncedSearch] = useViewState("playerSearchApplied", "");
  const feed = useBoardFeed(useCallback(
    () => fetchPlayers(page, debouncedSearch || undefined, 102, true), [page, debouncedSearch],
  ), 450, true);
  const backup = feed.status === "unavailable" || (feed.status === "loading" && feed.delayed);
  useEffect(() => {
    // On the public directory, search locally without retrying the database per keystroke.
    if (backup || search === debouncedSearch) return;
    const handle = setTimeout(() => {
      // Batch both changes to avoid requesting page N of a new query.
      setPage(1);
      setDebouncedSearch(search);
    }, 200);
    return () => clearTimeout(handle);
  }, [search, debouncedSearch, backup]);

  const retry = () => {
    if (search === debouncedSearch) return feed.retry();
    setPage(1);
    setDebouncedSearch(search);
  };
  const players = (feed.value?.data ?? []).filter(p => !p.directoryOnly || validNbaId(p.espnId));
  const totalPages = feed.value?.pagination?.totalPages ?? 1;

  return (
    <div>
      <DocumentHead
        title="NBA Players"
        description="Browse NBA rosters and open a player’s latest game log, shooting splits and shot charts."
      />
      {/* Hero strip — matches the visual rhythm of the player page so
          the two views feel like the same product. */}
      <div
        style={{
          marginBottom: "1.25rem",
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          gap: "1rem",
          flexWrap: "wrap",
        }}
      >
        <div>
          <div className="lfg-eyebrow">Browse</div>
          <h1
            style={{
              margin: 0,
              fontSize: "clamp(1.5rem, 3.6vw, 1.95rem)",
              letterSpacing: "-0.01em",
              color: "var(--text-primary)",
            }}
          >
            Players
          </h1>
        </div>

        <SearchInput value={search} onChange={setSearch} />
      </div>

      {feed.value?.rosterChecked && Number.isFinite(Date.parse(feed.value.rosterChecked)) && (
        <p className="nba-source">
          Rosters checked {new Date(feed.value.rosterChecked).toLocaleString("en-US", {
            month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York",
          })} ET
          {!!feed.value.rosterUnmatched && " · ESPN profiles are listed separately from model data until their NBA IDs are verified."}
        </p>
      )}
      {backup ? (
        <>
          <ModelNotice label="Hoop Sniper player profiles are" retry={feed.status === "unavailable" ? retry : undefined} />
          <NbaDirectory query={search} />
        </>
      ) : feed.status === "loading" ? (
        <SkeletonGrid />
      ) : players.length === 0 ? (
        <EmptyState query={debouncedSearch} />
      ) : (
        <PlayerGrid players={players} />
      )}

      {totalPages > 1 && (
        <div
          style={{
            display: "flex",
            gap: "0.5rem",
            marginTop: "1.5rem",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <PageButton onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1}>
            ← Prev
          </PageButton>
          <span style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>
            Page {page} of {totalPages}
          </span>
          <PageButton
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page >= totalPages}
          >
            Next →
          </PageButton>
        </div>
      )}
    </div>
  );
}

function SearchInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div style={{ position: "relative", width: "min(100%, 360px)" }}>
      <label htmlFor={id} className="lfg-eyebrow" style={{ display: "block", marginBottom: 4 }}>
        Search
      </label>
      <span
        aria-hidden
        style={{
          position: "absolute",
          left: 14,
          top: "calc(50% + 9px)",
          transform: "translateY(-50%)",
          color: "var(--text-muted)",
          pointerEvents: "none",
          fontSize: "0.95rem",
        }}
      >
        ⌕
      </span>
      <input
        id={id}
        type="search"
        placeholder="Search players…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        style={{
          width: "100%",
          padding: "0.65rem 2.4rem 0.65rem 2.2rem",
          borderRadius: 10,
          border: "1px solid var(--border-strong)",
          background: "var(--surface)",
          color: "var(--text-primary)",
          fontSize: "0.92rem",
          outline: "none",
          fontFamily: "inherit",
          transition: "border-color 150ms ease, box-shadow 150ms ease",
        }}
        onFocus={(e) => {
          e.currentTarget.style.borderColor = "var(--accent)";
          e.currentTarget.style.boxShadow = "0 0 0 3px var(--accent-glow)";
        }}
        onBlur={(e) => {
          e.currentTarget.style.borderColor = "var(--border-strong)";
          e.currentTarget.style.boxShadow = "none";
        }}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          style={{
            position: "absolute",
            right: 10,
            top: "calc(50% + 9px)",
            transform: "translateY(-50%)",
            background: "var(--surface-alt)",
            border: "1px solid var(--border-subtle)",
            color: "var(--text-secondary)",
            cursor: "pointer",
            width: 22,
            height: 22,
            borderRadius: "50%",
            fontSize: "0.7rem",
            lineHeight: 1,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

function PlayerGrid({ players }: { players: Player[] }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
        gap: "0.85rem",
      }}
    >
      {players.map((p) => (
        <PlayerPhotoCard key={p.id} player={p} />
      ))}
    </div>
  );
}

function PlayerPhotoCard({ player }: { player: Player }) {
  const tColor = player.team ? teamColor(player.team.abbreviation) : "var(--text-muted)";
  const name = `${player.firstName} ${player.lastName}`;
  // The local archive can lag a full season. Use the same verified ID as
  // Projections and load archive queries only when explicitly requested.
  const current = profileEspnId(player);
  const archive = `/players/${player.id}`;
  return (
    <div
      style={
        {
          ["--team-color" as string]: tColor,
          textDecoration: "none",
          color: "inherit",
          background: "var(--surface)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 14,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          position: "relative",
          transition:
            "transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease",
        } as React.CSSProperties
      }
      onMouseEnter={(e) => {
        e.currentTarget.style.transform = "translateY(-3px)";
        e.currentTarget.style.borderColor = `color-mix(in srgb, ${tColor} 65%, var(--border-subtle))`;
        e.currentTarget.style.boxShadow = `0 0 0 1px color-mix(in srgb, ${tColor} 30%, transparent), 0 18px 32px -16px color-mix(in srgb, ${tColor} 60%, transparent)`;
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.transform = "";
        e.currentTarget.style.borderColor = "var(--border-subtle)";
        e.currentTarget.style.boxShadow = "";
      }}
    >
      <Link
        to={current ? `/nba/players/${current}` : archive}
        style={{ flex: 1, color: "inherit", textDecoration: "none", outlineOffset: -3 }}
      >
        {/* Photo region — team-color gradient backdrop (matches NBA's
            official trading-card look, where the photo sits on a
            team-colored field). The headshot's PNG already has its own
            subtle backdrop, so a stronger team color underneath shows
            through the edges and around the silhouette. */}
        <div
          style={{
            position: "relative",
            aspectRatio: "1 / 1",
            background: `linear-gradient(165deg, color-mix(in srgb, ${tColor} 70%, #ffffff) 0%, color-mix(in srgb, ${tColor} 90%, #000000) 100%)`,
            overflow: "hidden",
          }}
        >
          <span
            aria-hidden
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              height: 4,
              background: `linear-gradient(90deg, ${tColor} 0%, color-mix(in srgb, ${tColor} 35%, transparent) 100%)`,
              zIndex: 2,
            }}
          />
          {player.jersey != null && (
            <span
              aria-hidden
              style={{
                position: "absolute",
                right: -4,
                bottom: -22,
                fontSize: "5.5rem",
                fontWeight: 900,
                color: "color-mix(in srgb, #ffffff 22%, transparent)",
                letterSpacing: "-0.04em",
                lineHeight: 1,
                fontVariantNumeric: "tabular-nums",
                pointerEvents: "none",
                userSelect: "none",
                zIndex: 1,
              }}
            >
              {player.jersey}
            </span>
          )}
          <PlayerPhoto
            name={name}
            {...playerPhotos(player)}
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%",
              objectFit: "cover", objectPosition: "center 18%", zIndex: 2 }}
          >
            <CardSilhouette name={name} />
          </PlayerPhoto>
        </div>

        {/* Info strip — name + team/position chips. */}
        <div
          style={{
            padding: "0.7rem 0.85rem 0.85rem",
            borderTop: "1px solid var(--border-subtle)",
            background: "var(--surface)",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            minHeight: 70,
          }}
        >
          <div
            style={{
              fontWeight: 700,
              fontSize: "0.92rem",
              lineHeight: 1.2,
              color: "var(--text-primary)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
            title={`${player.firstName} ${player.lastName}`}
          >
            {player.firstName} {player.lastName}
          </div>
          <div
            style={{
              fontSize: "0.7rem",
              color: "var(--text-muted)",
              display: "flex",
              alignItems: "center",
              gap: "0.45rem",
            }}
          >
            {player.team && (
              <span
                style={{
                  color: "var(--text-primary)",
                  fontWeight: 700,
                  letterSpacing: "0.04em",
                }}
              >
                {player.team.abbreviation}
              </span>
            )}
            {player.directoryOnly && <span>ESPN profile</span>}
            {!current && <span>Archive</span>}
            {player.position && <span>{player.position}</span>}
            {player.jersey != null && <span>#{player.jersey}</span>}
          </div>
        </div>
      </Link>
      {current && !player.directoryOnly && (
        <Link
          to={archive}
          aria-label={`Archived stats for ${name}`}
          style={{ display: "flex", alignItems: "center", minHeight: 40, padding: "0 0.85rem",
            borderTop: "1px solid var(--border-subtle)", fontSize: "0.78rem", fontWeight: 600,
            color: "var(--text-secondary)", textDecoration: "none", outlineOffset: -3 }}
        >
          Archived stats →
        </Link>
      )}
    </div>
  );
}

function CardSilhouette({ name }: { name: string }) {
  return (
    <div
      role="img"
      aria-label={`${name} (no photo available)`}
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
        zIndex: 2,
      }}
    >
      <svg viewBox="0 0 64 64" width="80%" height="80%" aria-hidden>
        <circle cx="32" cy="22" r="11" fill="color-mix(in srgb, #ffffff 85%, transparent)" />
        <path
          d="M10 64 C10 46 19 36 32 36 C45 36 54 46 54 64 Z"
          fill="color-mix(in srgb, #ffffff 85%, transparent)"
        />
      </svg>
    </div>
  );
}

function SkeletonGrid() {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
        gap: "0.85rem",
      }}
      aria-busy="true"
      aria-label="Loading players"
    >
      {Array.from({ length: 16 }).map((_, i) => (
        <div
          key={i}
          style={{
            background: "var(--surface)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 14,
            overflow: "hidden",
          }}
        >
          <div
            className="lfg-skeleton"
            style={{ aspectRatio: "1 / 1", borderRadius: 0 }}
          />
          <div style={{ padding: "0.7rem 0.85rem", minHeight: 60, display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="lfg-skeleton" style={{ width: "70%", height: 12 }} />
            <div className="lfg-skeleton" style={{ width: "40%", height: 9 }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyState({ query }: { query: string }) {
  return (
    <div className="lfg-empty">
      <div className="lfg-empty-title">
        {query ? <>No players match "{query}"</> : "No players found"}
      </div>
      <div>
        {query
          ? "Try a different spelling, last name only, or clear the search to browse the full roster."
          : "Player records may still be syncing. Check back in a few minutes."}
      </div>
    </div>
  );
}

function PageButton({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="lfg-btn lfg-btn--sm"
      aria-disabled={disabled}
    >
      {children}
    </button>
  );
}
