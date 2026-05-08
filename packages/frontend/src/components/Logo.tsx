// PropEdge logo. SVG mark + optional wordmark.
//
// Concept: an outlined "P" with an upward sparkline beneath the bowl —
// the letter is the brand, the sparkline is the value-prop ("edge from
// trend data"). Cleaner than the previous chevron-pierces-line motif:
// works at 16px favicon size, scales cleanly to 200px hero, and reads
// as a premium analytics product rather than a sportsbook arcade.
//
// Color: cyan→violet gradient on a deep-navy badge. Cyan signals
// freshness / data / signal; violet picks up the existing app accent
// (kept var(--accent) compatible so future re-themes still apply).
//
// Usage:
//   <Logo size={28} />                  // mark only, gradient default
//   <Logo size={28} withWordmark />     // mark + "PropEdge" wordmark
//   <Logo size={28} variant="mono" />   // single-color (favicon, dark bg)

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
  const gradId = `pe-grad${baseId}`;
  const isMono = variant === "mono";
  const strokeFill = isMono ? "var(--accent, #a78bfa)" : `url(#${gradId})`;

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: withWordmark ? size * 0.42 : 0,
        ...style,
      }}
      aria-label="PropEdge"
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
            {/* Cyan → violet diagonal. The slight off-axis (1,1.05)
                stops the gradient banding from looking too uniform —
                gives the mark a subtle dimensional sheen. */}
            <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1.05">
              <stop offset="0%" stopColor="#22d3ee" />
              <stop offset="55%" stopColor="#7c5cff" />
              <stop offset="100%" stopColor="#a78bfa" />
            </linearGradient>
          </defs>
        )}

        {/* Dark badge surface. The deep navy reads better than pure
            black at small sizes — pure black tends to look like a
            silhouette without a defined shape. */}
        <rect width="40" height="40" rx="9" fill="#0b0f1a" />

        {/* Inner highlight border. 1px alpha-white outline picks up
            ambient light, gives the badge a physical, "premium" feel
            (think: anodized metal vs flat plastic). */}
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

        {/* The "P". Composed as a single open path so the gradient
            paints continuously across stem + bowl without a seam at
            the join. The bowl is constructed as a quadratic Bezier on
            each side rather than a half-circle, which keeps the
            curve looking deliberate (not "letterform") and reads
            slightly more geometric / brand-y. */}
        <path
          d="M 11 9 L 11 32 M 11 9 L 22 9 Q 28 9, 28 15 Q 28 21, 22 21 L 11 21"
          stroke={strokeFill}
          strokeWidth="3.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />

        {/* Upward sparkline beneath the P. Tells the brand story —
            "edge derived from rising data" — without resorting to
            literal chart-up icons. Kept low-opacity so it reads as a
            secondary detail; the P remains the dominant shape. The
            terminal up-tick at x=29 carries the eye out to the right
            and slightly up, mirroring the gradient's direction. */}
        <path
          d="M 13 31 L 17.5 28 L 21 29 L 25 24.5 L 29 26"
          stroke={isMono ? "rgba(255,255,255,0.55)" : "rgba(255,255,255,0.55)"}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>

      {withWordmark && (
        <span
          style={{
            // Tighter tracking + heavier weight = more "premium
            // analytics" feel and less "consumer sports app." 0.85x of
            // mark size matches typical app-bar pairing ratios
            // (Stripe, Linear, Vercel logos all sit around 0.7–0.85x).
            fontWeight: 700,
            letterSpacing: "-0.015em",
            fontSize: size * 0.72,
            lineHeight: 1,
            color: wordmarkColor ?? "currentColor",
            // System font stack — Inter is loaded in index.html and
            // gives a precise, geometric feel that pairs with the
            // mark's mathematical curves.
            fontFamily:
              'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
          }}
        >
          PropEdge
        </span>
      )}
    </span>
  );
}
