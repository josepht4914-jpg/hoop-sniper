import { useState } from "react";
import { teamBadgeText, teamColor } from "../lib/teamColors";

// Round team logo with a colored-abbreviation fallback. ESPN's CDN
// hosts every NBA team logo at a stable, abbreviation-keyed URL so
// we don't need to ship the assets locally or thread an externalId
// through the API. When the image is unavailable (offline, CDN
// hiccup, expansion team not yet mapped), we fall back to the
// previous colored circle with the abbreviation inside.
//
// Size is the outer pixel diameter; the logo image fills it.

// ESPN dropped the canonical /teamlogos/nba/500/{abbr}.png entries for
// New Orleans Pelicans and Utah Jazz at some point in 2025/2026; both
// abbreviations 404 across every casing + path variant we tried. To
// avoid the per-render 404 noise in DevTools (and the wasted network
// round-trip), we skip the <img> for these and render the colored
// abbreviation badge directly. If ESPN restores them, just remove the
// abbr from this set — the rest of the component still works.
const ESPN_404_ABBRS = new Set(["NOP", "UTA"]);

export function TeamLogo({
  abbr,
  size = 28,
  title,
}: {
  abbr: string;
  size?: number;
  title?: string;
}) {
  const [failed, setFailed] = useState(() => ESPN_404_ABBRS.has(abbr.toUpperCase()));
  const lower = abbr.toLowerCase();
  const tColor = teamColor(abbr);
  // ESPN's 500px asset is the cleanest source — preserves alpha and
  // looks crisp at any rendered size we'd reasonably use.
  const url = `https://a.espncdn.com/i/teamlogos/nba/500/${lower}.png`;
  if (failed) {
    // Drop aria-hidden so the abbreviation reaches the screen-reader
    // accessibility tree — without it, focused/active rows that rely
    // on this badge for team identification become anonymous.
    return (
      <span
        role="img"
        aria-label={title ?? abbr}
        title={title ?? abbr}
        style={{
          width: size,
          height: size,
          borderRadius: "50%",
          background: tColor,
          color: teamBadgeText(tColor),
          fontWeight: 800,
          fontSize: Math.max(8, Math.round(size * 0.36)),
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          letterSpacing: "0.04em",
          flexShrink: 0,
        }}
      >
        {abbr}
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={title ?? abbr}
      title={title ?? abbr}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      style={{
        width: size,
        height: size,
        objectFit: "contain",
        flexShrink: 0,
        // Slight white-tinted backdrop so logos with monochrome dark
        // elements (e.g. SAS) don't disappear against a dark surface.
        // The mix degrades to a near-noop in light mode where the
        // raw logo already pops on its own.
        background:
          "color-mix(in srgb, #ffffff 6%, transparent)",
        borderRadius: "50%",
        padding: Math.max(1, Math.round(size * 0.06)),
        boxSizing: "border-box",
      }}
    />
  );
}
