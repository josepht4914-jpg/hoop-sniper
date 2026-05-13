// Hoop Sniper logo. Target/sniper-scope mark with optional wordmark.
//
// Concept: concentric rings + crosshair extending past the outer ring,
// matching the brand identity (precision picks, data-driven). Reads as
// "tactical / sharp" rather than generic sports app. The mark stays
// recognizable at favicon size (16-32px) because the crosshair gives
// it a clear silhouette even when ring detail compresses.
//
// At medium+ sizes (≥24px) we add a small "HS" monogram inside the
// bullseye for brand recall on profile photos / app icons.
//
// Usage:
//   <Logo size={28} />                  // mark only (default)
//   <Logo size={28} withWordmark />     // mark + "Hoop Sniper" wordmark
//   <Logo size={28} variant="mono" />   // single-color (favicon, mono ctx)

import { useId, type CSSProperties } from "react";

export interface LogoProps {
  size?: number;
  withWordmark?: boolean;
  variant?: "gradient" | "mono";
  // Style override for the wrapping span.
  style?: CSSProperties;
  // Override the wordmark color (defaults to currentColor so it inherits).
  wordmarkColor?: string;
}

export function Logo({
  size = 28,
  withWordmark = false,
  variant = "gradient",
  style,
  wordmarkColor,
}: LogoProps): JSX.Element {
  // useId gives a stable, SSR-safe id per instance — avoids the
  // hydration mismatch + snapshot flakiness of Math.random while
  // keeping multiple Logos on the same page from colliding on the
  // gradient definition.
  const reactId = useId();
  const baseId = reactId.replace(/[^a-zA-Z0-9]/g, "");
  const gradId = `hs-grad${baseId}`;
  const isMono = variant === "mono";

  // Show the "HS" monogram inside the bullseye at medium+ sizes only.
  // Below 24px the inner letters become illegible pixel mush and hurt
  // the silhouette — clean target without text is the better small-size
  // read.
  const showMonogram = size >= 24;
  // The crosshair ticks are essential to the "sniper scope" read but
  // can crowd the silhouette below 16px. Strip on tiny renders.
  const showCrosshair = size >= 16;

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: withWordmark ? size * 0.42 : 0,
        ...style,
      }}
      aria-label="Hoop Sniper"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 40 40"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-hidden={withWordmark ? true : undefined}
      >
        {!isMono && (
          <defs>
            {/* Orange → red-orange gradient. Sniper energy. Matches
                --app-accent / --app-accent-hot from styles.css so the
                logo always feels tied to the rest of the brand palette. */}
            <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#ff7a3d" />
              <stop offset="100%" stopColor="#ff5e1a" />
            </linearGradient>
          </defs>
        )}

        {/* Dark badge surface — deep navy reads better than pure black
            at small sizes (pure black looks like a silhouette without
            a defined shape). */}
        <rect width="40" height="40" rx="9" fill="#0b0f1a" />

        {/* Inner highlight border picks up ambient light, gives the
            badge a physical, anodized-metal feel vs flat plastic. */}
        <rect
          x="0.5"
          y="0.5"
          width="39"
          height="39"
          rx="8.5"
          fill="none"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth="1"
        />

        {/* Crosshair ticks — four short bars at N/E/S/W extending toward
            the outer edge. The signature brand element; signals "scope"
            not just "target." */}
        {showCrosshair && (
          <g
            stroke={isMono ? "var(--accent, #ff7a3d)" : `url(#${gradId})`}
            strokeWidth="1.6"
            strokeLinecap="round"
          >
            <line x1="2.5" y1="20" x2="6" y2="20" />
            <line x1="34" y1="20" x2="37.5" y2="20" />
            <line x1="20" y1="2.5" x2="20" y2="6" />
            <line x1="20" y1="34" x2="20" y2="37.5" />
          </g>
        )}

        {/* Outer ring — cream for high contrast on the dark badge. */}
        <circle
          cx="20"
          cy="20"
          r="13"
          stroke={isMono ? "var(--accent, #ff7a3d)" : "#f4f6fb"}
          strokeWidth="1.6"
          fill="none"
        />

        {/* Middle ring — slate, gives depth. Without it the mark reads
            as a single ring (button-like) instead of a layered scope. */}
        <circle
          cx="20"
          cy="20"
          r="9.5"
          stroke={isMono ? "var(--accent, #ff7a3d)" : "#2a3658"}
          strokeWidth="1.4"
          fill="none"
          opacity={isMono ? 0.6 : 1}
        />

        {/* Bullseye — orange filled disc. Warm color + center position
            = the eye lands here first. */}
        <circle
          cx="20"
          cy="20"
          r="6.5"
          fill={isMono ? "var(--accent, #ff7a3d)" : `url(#${gradId})`}
        />

        {/* "HS" monogram inside the bullseye (medium+ sizes only). Dark
            navy on the orange disc — high contrast, legible. */}
        {showMonogram && (
          <text
            x="20"
            y="22.8"
            fontSize="6.5"
            fontWeight="900"
            fill="#0b0f1a"
            textAnchor="middle"
            fontFamily="Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
            letterSpacing="-0.3"
          >
            HS
          </text>
        )}
      </svg>

      {withWordmark && (
        <span
          style={{
            // Slightly heavier weight than PropEdge's 700 — the "Hoop
            // Sniper" wordmark is two words so the extra weight keeps
            // it from feeling diffuse next to the mark.
            fontWeight: 800,
            letterSpacing: "-0.015em",
            fontSize: size * 0.72,
            lineHeight: 1,
            color: wordmarkColor ?? "currentColor",
            // Inter is loaded in index.html.
            fontFamily:
              'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
          }}
        >
          Hoop Sniper
        </span>
      )}
    </span>
  );
}
