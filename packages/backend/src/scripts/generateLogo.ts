// Generates Hoop Sniper profile-picture variants (1080×1080 PNG, the
// universal social-profile size that works for Instagram, Twitter/X,
// Bluesky, Reddit, YouTube, Threads, Discord, etc.).
//
// Outputs 3 variants to a known directory so you can pick the one
// you like best:
//   - hoopsniper-logo-mark.png    — dark bg, cyan "PE" monogram (matches the app)
//   - hoopsniper-logo-cyan.png    — cyan bg, white "PE" (highest contrast at small sizes)
//   - hoopsniper-logo-full.png    — dark bg, full "HOOP SNIPER" wordmark + chart accent
//
// Run: `cd packages/backend && npx tsx src/scripts/generateLogo.ts`

import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const SIZE = 1080;
const OUT_DIR = path.join(tmpdir(), "hoopsniper-logos");

const BG = "#0b0e16";
const BG_GRAD_END = "#1a2138";
const ACCENT = "#22d3ee";
const ACCENT_DEEP = "#0891b2";
const ACCENT_SOFT = "#7c5cff";
const TEXT_WHITE = "#f4f6fb";
const TEXT_DIM = "#aab1c5";

// Variant 1: Dark background, cyan "PE" monogram with chart accent.
// Closest to the in-app brand. Best when displayed at medium-large
// sizes (Twitter header, Discord, etc.). At very small sizes the
// "PE" letters still read because of the high contrast.
function markVariant(): string {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="40%" r="55%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.25"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>
  <circle cx="${cx}" cy="${cy}" r="${SIZE * 0.5}" fill="url(#glow)"/>

  <!-- Outer ring (subtle) -->
  <circle cx="${cx}" cy="${cy}" r="${SIZE * 0.43}" fill="none" stroke="${ACCENT}" stroke-width="6" stroke-opacity="0.35"/>

  <!-- Monogram "PE" -->
  <text x="${cx}" y="${cy + 75}" fill="${ACCENT}" font-size="380" font-weight="900" letter-spacing="-6" text-anchor="middle" font-family="Inter, system-ui, sans-serif">
    PE
  </text>

  <!-- Wordmark below -->
  <text x="${cx}" y="${cy + 195}" fill="${TEXT_DIM}" font-size="58" font-weight="700" letter-spacing="12" text-anchor="middle" font-family="Inter, system-ui, sans-serif">
    HOOP SNIPER
  </text>

  <!-- Chart accent (3 ascending bars) -->
  <g transform="translate(${cx - 90} ${cy - 240})">
    <rect x="0"   y="50" width="40" height="40" fill="${ACCENT}" opacity="0.5" rx="3"/>
    <rect x="60"  y="25" width="40" height="65" fill="${ACCENT}" opacity="0.75" rx="3"/>
    <rect x="120" y="0"  width="40" height="90" fill="${ACCENT}" rx="3"/>
  </g>
</svg>`;
}

// Variant 2: Cyan brand-color background, large white "PE". Highest
// contrast — guarantees legibility at favicon size (16×16, 32×32).
// Use this if you expect to be displayed VERY small most of the time.
function cyanVariant(): string {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="bg2" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${ACCENT}"/>
      <stop offset="100%" stop-color="${ACCENT_DEEP}"/>
    </linearGradient>
  </defs>

  <rect width="${SIZE}" height="${SIZE}" fill="url(#bg2)"/>

  <!-- Inner darker ring for depth -->
  <circle cx="${cx}" cy="${cy}" r="${SIZE * 0.46}" fill="none" stroke="${BG}" stroke-width="4" stroke-opacity="0.18"/>

  <!-- Big white "PE" -->
  <text x="${cx}" y="${cy + 130}" fill="${TEXT_WHITE}" font-size="540" font-weight="900" letter-spacing="-10" text-anchor="middle" font-family="Inter, system-ui, sans-serif">
    PE
  </text>

  <!-- Small wordmark at bottom -->
  <text x="${cx}" y="${SIZE - 80}" fill="${TEXT_WHITE}" font-size="48" font-weight="700" letter-spacing="10" text-anchor="middle" opacity="0.85" font-family="Inter, system-ui, sans-serif">
    HOOP SNIPER
  </text>
</svg>`;
}

// Variant 4: iOS app-icon style — rounded-square dark background,
// single bold "P" filled with cyan→purple gradient, wavy line-chart
// beneath. Designed to match the look-and-feel of native iOS / Android
// app icons (where most modern social profile pics now live). The
// gradient + chart line make the data-analytics theme legible at any
// size, while the single-letter mark scans cleanly even at 32×32.
function appIconVariant(): string {
  const cx = SIZE / 2;
  // iOS app-icon corner radius is 22% of the icon size. We're not
  // forced to mask to that radius since most platforms display the
  // image inside their own circular/rounded masks, but baking it in
  // keeps the design consistent across platforms that DO show the
  // square (Discord avatars, X profile if it shows square, etc).
  const cornerRadius = SIZE * 0.22;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <!-- Cyan-to-purple gradient applied to BOTH the P glyph and the
         chart line below it, so they read as a unified mark even
         though they're distinct shapes. -->
    <linearGradient id="brandGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${ACCENT}"/>
      <stop offset="50%" stop-color="#5eb6f6"/>
      <stop offset="100%" stop-color="${ACCENT_SOFT}"/>
    </linearGradient>

    <!-- Background gradient: subtle radial highlight at upper-left,
         falling to deep navy at lower-right. Adds depth so the icon
         doesn't look flat against any backdrop. -->
    <radialGradient id="appBg" cx="35%" cy="25%" r="80%">
      <stop offset="0%" stop-color="${BG_GRAD_END}"/>
      <stop offset="100%" stop-color="${BG}"/>
    </radialGradient>

    <!-- Soft inner glow behind the P so the gradient letter pops
         off the dark background. -->
    <radialGradient id="pGlow" cx="50%" cy="45%" r="50%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.15"/>
      <stop offset="100%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <!-- Rounded square background, iOS-style 22% corner radius -->
  <rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${cornerRadius}" fill="url(#appBg)"/>

  <!-- Inner glow behind the P -->
  <circle cx="${cx}" cy="${SIZE * 0.42}" r="${SIZE * 0.35}" fill="url(#pGlow)"/>

  <!-- The "P" — single bold letter, gradient-filled. Positioned
       slightly above center to leave room for the chart line. The
       baseline math (y = SIZE * 0.62) compensates for the font's
       default baseline so the visual center of the P sits at
       approximately 40% of the canvas height. -->
  <text x="${cx}" y="${SIZE * 0.65}"
        fill="url(#brandGrad)"
        font-size="${SIZE * 0.78}"
        font-weight="900"
        letter-spacing="-20"
        text-anchor="middle"
        font-family="Inter, system-ui, sans-serif">P</text>

  <!-- Wavy chart line beneath the P. Smooth Bezier curve with three
       peaks/troughs evoking a stock/data chart. stroke-linecap=round
       gives it the polished feel of the reference design. -->
  <path d="
    M ${SIZE * 0.18} ${SIZE * 0.78}
    Q ${SIZE * 0.30} ${SIZE * 0.72}, ${SIZE * 0.40} ${SIZE * 0.76}
    T ${SIZE * 0.60} ${SIZE * 0.74}
    T ${SIZE * 0.82} ${SIZE * 0.79}
  "
        stroke="url(#brandGrad)"
        stroke-width="${SIZE * 0.022}"
        stroke-linecap="round"
        stroke-linejoin="round"
        fill="none"/>

  <!-- Small accent dots on the chart line's peaks (data points) -->
  <circle cx="${SIZE * 0.40}" cy="${SIZE * 0.76}" r="${SIZE * 0.013}" fill="${ACCENT}"/>
  <circle cx="${SIZE * 0.60}" cy="${SIZE * 0.74}" r="${SIZE * 0.013}" fill="${ACCENT_SOFT}"/>
</svg>`;
}

// Variant 3: Full "HOOP SNIPER" wordmark in cyan on dark, with chart
// accent. Most informative — best when displayed at large sizes
// (YouTube banner, profile page header). Less ideal as a tiny avatar.
function fullWordmarkVariant(): string {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="bg3" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow3" cx="50%" cy="50%" r="60%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.18"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${SIZE}" height="${SIZE}" fill="url(#bg3)"/>
  <circle cx="${cx}" cy="${cy}" r="${SIZE * 0.55}" fill="url(#glow3)"/>

  <!-- Big wordmark -->
  <text x="${cx}" y="${cy + 35}" fill="${ACCENT}" font-size="160" font-weight="900" letter-spacing="8" text-anchor="middle" font-family="Inter, system-ui, sans-serif">
    HOOP SNIPER
  </text>

  <!-- Subtitle -->
  <text x="${cx}" y="${cy + 125}" fill="${TEXT_DIM}" font-size="46" font-weight="700" letter-spacing="14" text-anchor="middle" font-family="Inter, system-ui, sans-serif">
    NBA MODEL PICKS
  </text>

  <!-- Ascending bar chart accent (top) -->
  <g transform="translate(${cx - 220} ${cy - 280})">
    <rect x="0"   y="120" width="60" height="40"  fill="${ACCENT}" opacity="0.4" rx="4"/>
    <rect x="80"  y="90"  width="60" height="70"  fill="${ACCENT}" opacity="0.6" rx="4"/>
    <rect x="160" y="50"  width="60" height="110" fill="${ACCENT}" opacity="0.8" rx="4"/>
    <rect x="240" y="0"   width="60" height="160" fill="${ACCENT}" rx="4"/>
    <rect x="320" y="60"  width="60" height="100" fill="${ACCENT_SOFT}" opacity="0.7" rx="4"/>
  </g>

  <!-- Bottom-edge accent bar -->
  <rect x="${cx - 200}" y="${SIZE - 120}" width="400" height="6" fill="${ACCENT}" rx="3"/>
</svg>`;
}

// =============================================================================
// SEO-optimized family extensions. All share the gradient-P + chart-line DNA
// the user approved, but each is tuned for a different surface:
//   - circle:   round-mask platforms (Discord, X round avatars) — guarantees
//               the full mark is visible after round-cropping
//   - hex:      sportier feel (hexagon evokes basketball-court geometry)
//   - lockup:   horizontal P + HOOP SNIPER wordmark — for site headers, YouTube
//               banners, Twitter headers (wide-aspect surfaces)
//   - light:    white background variant — for emails / docs / press kits
//               that render against light themes
//   - inverted: cyan filled background, white P — max contrast at very small
//               sizes (favicons, browser-tab visibility)
//   - court:    basketball-court line pattern under the P — leans into the
//               sport vertical for NBA-specific audiences
//   - minimal:  transparent background, just P + chart — for use as a
//               watermark on imagery / video / merch
// =============================================================================

// Shared SVG defs block. The brand gradient + chart-line path are the
// "brand DNA"; every variant pulls from this to stay consistent.
function brandDefs(idSuffix = ""): string {
  const id = (name: string) => `${name}${idSuffix}`;
  return `
    <linearGradient id="${id("brandGrad")}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${ACCENT}"/>
      <stop offset="50%" stop-color="#5eb6f6"/>
      <stop offset="100%" stop-color="${ACCENT_SOFT}"/>
    </linearGradient>
  `;
}

// Standard wavy chart line path, parameterized by position + width.
// Three peaks/troughs evoke a stock or stat-line chart.
function chartLinePath(
  startX: number,
  endX: number,
  centerY: number,
  amplitude: number,
): string {
  const w = endX - startX;
  return `M ${startX} ${centerY + amplitude * 0.5}
    Q ${startX + w * 0.2} ${centerY - amplitude * 0.5}, ${startX + w * 0.33} ${centerY}
    T ${startX + w * 0.67} ${centerY - amplitude * 0.3}
    T ${endX} ${centerY + amplitude * 0.5}`;
}

// 2: Circular badge — round bg, gradient P centered, chart underneath.
// Best for platforms that round-mask avatars (Discord, modern X, etc).
function circleVariant(): string {
  const cx = SIZE / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    ${brandDefs("Circ")}
    <radialGradient id="circBg" cx="40%" cy="30%" r="80%">
      <stop offset="0%" stop-color="${BG_GRAD_END}"/>
      <stop offset="100%" stop-color="${BG}"/>
    </radialGradient>
  </defs>
  <circle cx="${cx}" cy="${cx}" r="${SIZE * 0.49}" fill="url(#circBg)"/>
  <circle cx="${cx}" cy="${cx}" r="${SIZE * 0.46}" fill="none" stroke="${ACCENT}" stroke-width="3" stroke-opacity="0.3"/>
  <text x="${cx}" y="${SIZE * 0.62}" fill="url(#brandGradCirc)" font-size="${SIZE * 0.72}" font-weight="900" letter-spacing="-20" text-anchor="middle" font-family="Inter, system-ui, sans-serif">P</text>
  <path d="${chartLinePath(SIZE * 0.25, SIZE * 0.75, SIZE * 0.78, 30)}" stroke="url(#brandGradCirc)" stroke-width="${SIZE * 0.022}" stroke-linecap="round" fill="none"/>
</svg>`;
}

// 3: Hexagon — sportier, evokes athletic / data geometry.
function hexVariant(): string {
  const cx = SIZE / 2;
  const r = SIZE * 0.46;
  // Hexagon points (flat-top orientation)
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i + Math.PI / 6;
    pts.push(`${cx + r * Math.cos(angle)},${cx + r * Math.sin(angle)}`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    ${brandDefs("Hex")}
    <radialGradient id="hexBg" cx="50%" cy="30%" r="70%">
      <stop offset="0%" stop-color="${BG_GRAD_END}"/>
      <stop offset="100%" stop-color="${BG}"/>
    </radialGradient>
  </defs>
  <polygon points="${pts.join(" ")}" fill="url(#hexBg)" stroke="${ACCENT}" stroke-width="6" stroke-opacity="0.45"/>
  <text x="${cx}" y="${SIZE * 0.6}" fill="url(#brandGradHex)" font-size="${SIZE * 0.62}" font-weight="900" letter-spacing="-18" text-anchor="middle" font-family="Inter, system-ui, sans-serif">P</text>
  <path d="${chartLinePath(SIZE * 0.30, SIZE * 0.70, SIZE * 0.76, 25)}" stroke="url(#brandGradHex)" stroke-width="${SIZE * 0.020}" stroke-linecap="round" fill="none"/>
</svg>`;
}

// 4: Horizontal lockup — P icon on the left, "HOOP SNIPER" wordmark on
// the right. Aspect ratio 2.5:1 (1080×432) so headers/banners look
// right. NOT a profile picture — use for site headers, YT banners,
// Twitter cover photo.
function lockupVariant(): string {
  const W = 1080;
  const H = 432;
  const padX = 40;
  const iconR = (H - padX * 2) / 2;
  const iconCx = padX + iconR;
  const iconCy = H / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    ${brandDefs("Lock")}
    <linearGradient id="lockBg" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#lockBg)" rx="${H * 0.18}"/>

  <!-- P mark on left, inside a circle -->
  <circle cx="${iconCx}" cy="${iconCy}" r="${iconR}" fill="none" stroke="${ACCENT}" stroke-width="3" stroke-opacity="0.35"/>
  <text x="${iconCx}" y="${iconCy + iconR * 0.32}" fill="url(#brandGradLock)" font-size="${iconR * 1.45}" font-weight="900" letter-spacing="-12" text-anchor="middle" font-family="Inter, system-ui, sans-serif">P</text>
  <path d="${chartLinePath(iconCx - iconR * 0.55, iconCx + iconR * 0.55, iconCy + iconR * 0.7, 12)}" stroke="url(#brandGradLock)" stroke-width="6" stroke-linecap="round" fill="none"/>

  <!-- Wordmark right -->
  <text x="${iconCx + iconR + 50}" y="${H * 0.55}" fill="url(#brandGradLock)" font-size="120" font-weight="900" letter-spacing="6" font-family="Inter, system-ui, sans-serif">
    HOOP SNIPER
  </text>
  <text x="${iconCx + iconR + 52}" y="${H * 0.75}" fill="${TEXT_DIM}" font-size="36" font-weight="700" letter-spacing="10" font-family="Inter, system-ui, sans-serif">
    NBA MODEL PICKS
  </text>
</svg>`;
}

// 5: Light-mode variant — white bg, dark P with gradient. For emails,
// press kits, light-themed embeds. Same content as the app-icon
// variant but inverted contrast.
function lightVariant(): string {
  const cx = SIZE / 2;
  const cornerRadius = SIZE * 0.22;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    ${brandDefs("Light")}
    <radialGradient id="lightBg" cx="50%" cy="30%" r="80%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#e2e8f0"/>
    </radialGradient>
  </defs>
  <rect width="${SIZE}" height="${SIZE}" rx="${cornerRadius}" fill="url(#lightBg)"/>
  <text x="${cx}" y="${SIZE * 0.65}" fill="url(#brandGradLight)" font-size="${SIZE * 0.78}" font-weight="900" letter-spacing="-20" text-anchor="middle" font-family="Inter, system-ui, sans-serif">P</text>
  <path d="${chartLinePath(SIZE * 0.18, SIZE * 0.82, SIZE * 0.78, 30)}" stroke="url(#brandGradLight)" stroke-width="${SIZE * 0.022}" stroke-linecap="round" fill="none"/>
</svg>`;
}

// 6: Inverted — solid cyan background, white P. Maximum legibility
// at small sizes (16×16, 32×32 favicons, mobile push notifications).
function invertedVariant(): string {
  const cx = SIZE / 2;
  const cornerRadius = SIZE * 0.22;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="invBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${ACCENT}"/>
      <stop offset="100%" stop-color="${ACCENT_DEEP}"/>
    </linearGradient>
  </defs>
  <rect width="${SIZE}" height="${SIZE}" rx="${cornerRadius}" fill="url(#invBg)"/>
  <text x="${cx}" y="${SIZE * 0.65}" fill="${TEXT_WHITE}" font-size="${SIZE * 0.78}" font-weight="900" letter-spacing="-20" text-anchor="middle" font-family="Inter, system-ui, sans-serif">P</text>
  <path d="${chartLinePath(SIZE * 0.18, SIZE * 0.82, SIZE * 0.78, 30)}" stroke="${TEXT_WHITE}" stroke-width="${SIZE * 0.022}" stroke-linecap="round" stroke-opacity="0.85" fill="none"/>
</svg>`;
}

// 7: Court — basketball-court line pattern in the background, P + chart on top.
// Leans into the sport vertical. Subtle enough to remain a recognizable
// brand mark, sport-themed enough to telegraph "NBA picks" at a glance.
function courtVariant(): string {
  const cx = SIZE / 2;
  const cornerRadius = SIZE * 0.22;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    ${brandDefs("Court")}
    <radialGradient id="courtBg" cx="50%" cy="30%" r="80%">
      <stop offset="0%" stop-color="${BG_GRAD_END}"/>
      <stop offset="100%" stop-color="${BG}"/>
    </radialGradient>
  </defs>
  <rect width="${SIZE}" height="${SIZE}" rx="${cornerRadius}" fill="url(#courtBg)"/>

  <!-- Faint basketball-court lines: center circle + free-throw arc.
       Drawn at low opacity so they're texture, not foreground. -->
  <g stroke="${ACCENT}" stroke-width="3" stroke-opacity="0.12" fill="none">
    <circle cx="${cx}" cy="${cx}" r="${SIZE * 0.22}"/>
    <circle cx="${cx}" cy="${cx}" r="${SIZE * 0.08}"/>
    <line x1="0" y1="${cx}" x2="${SIZE}" y2="${cx}"/>
    <path d="M ${SIZE * 0.25} ${SIZE * 0.92} Q ${cx} ${SIZE * 0.78}, ${SIZE * 0.75} ${SIZE * 0.92}"/>
  </g>

  <!-- Foreground P + chart -->
  <text x="${cx}" y="${SIZE * 0.65}" fill="url(#brandGradCourt)" font-size="${SIZE * 0.78}" font-weight="900" letter-spacing="-20" text-anchor="middle" font-family="Inter, system-ui, sans-serif">P</text>
  <path d="${chartLinePath(SIZE * 0.18, SIZE * 0.82, SIZE * 0.78, 30)}" stroke="url(#brandGradCourt)" stroke-width="${SIZE * 0.022}" stroke-linecap="round" fill="none"/>
</svg>`;
}

// =============================================================================
// ANTI-AI-SLOP VARIANTS (May 2026, after /design-consultation audit)
//
// The variants above (app-icon, circle, hex, light, court, lockup, inverted)
// hit four AI-slop anti-patterns simultaneously per the design-consultation
// skill's audit:
//   1. Cyan→purple gradient on the letter
//   2. Inter / system-ui as the typeface (convergence-trap default)
//   3. Bubble-radius iOS-style corners
//   4. Centered, symmetric composition
// Plus the wavy chart line is a sports-analytics cliché.
//
// These three variants deliberately commit to ONE memorable design move
// each and strip everything else. Real-designer restraint.
// =============================================================================

const EDGE_BLUE = "#0ea5e9"; // single flat, no gradient — Sky-500
const TERMINAL_AMBER = "#f59e0b"; // single flat — Amber-500
const DARK_BG = "#0a0e1a"; // deeper than the gradient bg, more black

// VARIANT A — "Forward Edge"
// One move: italic black-weight P leaning right. Sharp square corners,
// flat single color, asymmetric composition with negative space.
function forwardEdgeVariant(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <!-- Hard square corners (no rounding) + flat fill, no gradient -->
  <rect width="${SIZE}" height="${SIZE}" fill="${DARK_BG}"/>

  <!-- Italic black-weight P, weighted LEFT (not centered).
       font-stretch lets us call for condensed if available; the chain
       prefers Bahnschrift (Windows) / Helvetica Neue / Arial Black
       fallbacks specifically AVOIDING Inter and system-ui. -->
  <text x="${SIZE * 0.10}" y="${SIZE * 0.78}"
        fill="${EDGE_BLUE}"
        font-size="${SIZE * 0.95}"
        font-weight="900"
        font-style="italic"
        letter-spacing="-40"
        font-family="Bahnschrift, 'Helvetica Neue Condensed Black', 'Arial Black', 'Impact', sans-serif">P</text>

  <!-- Single chevron mark in upper-right negative space.
       Replaces the wavy-line chart cliché with one decisive angular
       glyph that echoes "edge" semantically. -->
  <text x="${SIZE * 0.85}" y="${SIZE * 0.28}"
        fill="${EDGE_BLUE}"
        font-size="${SIZE * 0.16}"
        font-weight="900"
        text-anchor="middle"
        font-family="Bahnschrift, 'Helvetica Neue', sans-serif">›</text>

  <!-- Bottom edge accent: ONE bold straight line, not wavy.
       Anchors the composition without being a chart-line cliché. -->
  <rect x="${SIZE * 0.10}" y="${SIZE * 0.88}" width="${SIZE * 0.20}" height="${SIZE * 0.012}" fill="${EDGE_BLUE}"/>
</svg>`;
}

// VARIANT B — "Mono Terminal"
// One move: monospace typeface. Sports analytics has an underused
// "data terminal" visual vocabulary (Bloomberg, fantasy lab tools).
// Amber-on-dark = serious-tool, not generic-app.
function monoTerminalVariant(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <rect width="${SIZE}" height="${SIZE}" fill="${DARK_BG}"/>

  <!-- Subtle grid lines (terminal aesthetic) -->
  <g stroke="${TERMINAL_AMBER}" stroke-width="1" stroke-opacity="0.06">
    <line x1="0" y1="${SIZE * 0.5}" x2="${SIZE}" y2="${SIZE * 0.5}"/>
    <line x1="${SIZE * 0.5}" y1="0" x2="${SIZE * 0.5}" y2="${SIZE}"/>
  </g>

  <!-- The P in monospace, big and heavy.
       Monospace font chain explicitly avoids the AI-default sans family. -->
  <text x="${SIZE * 0.5}" y="${SIZE * 0.62}"
        fill="${TERMINAL_AMBER}"
        font-size="${SIZE * 0.72}"
        font-weight="900"
        letter-spacing="0"
        text-anchor="middle"
        font-family="'JetBrains Mono', 'Berkeley Mono', 'IBM Plex Mono', Consolas, 'SF Mono', Menlo, monospace">P</text>

  <!-- Blinking-cursor accent: a single filled rectangle to the right
       of the P, evoking a terminal prompt. Static (no animation in PNG)
       but the visual reads as "data/terminal" instantly. -->
  <rect x="${SIZE * 0.66}" y="${SIZE * 0.31}" width="${SIZE * 0.045}" height="${SIZE * 0.32}" fill="${TERMINAL_AMBER}"/>

  <!-- Small wordmark below in the same mono family -->
  <text x="${SIZE * 0.5}" y="${SIZE * 0.85}"
        fill="${TERMINAL_AMBER}"
        font-size="${SIZE * 0.06}"
        font-weight="700"
        letter-spacing="8"
        text-anchor="middle"
        opacity="0.7"
        font-family="'JetBrains Mono', 'Berkeley Mono', Consolas, monospace">[ HOOP SNIPER ]</text>
</svg>`;
}

// VARIANT C — "Cut Edge"
// One move: serif typography (NOT the safe sans). The serif tells
// "credible, considered, editorial" — same posture as The Athletic,
// FiveThirtyEight, The Action Network. Diagonal slash on the icon
// is a visual pun on "edge."
function cutEdgeVariant(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <rect width="${SIZE}" height="${SIZE}" fill="${DARK_BG}"/>

  <!-- The serif P — using a font chain that prefers display serifs.
       Georgia is the universal fallback that ALWAYS has serifs (unlike
       relying on Times to be installed). Cambria + Playfair are
       upgrades when available. -->
  <text x="${SIZE * 0.5}" y="${SIZE * 0.72}"
        fill="${EDGE_BLUE}"
        font-size="${SIZE * 0.85}"
        font-weight="900"
        letter-spacing="-15"
        text-anchor="middle"
        font-family="'Playfair Display', 'Source Serif Pro', Cambria, Georgia, 'Times New Roman', serif">P</text>

  <!-- The diagonal "cut" — a thick line slashing across the icon at a
       sharp angle. Literal visual translation of "edge." Single color,
       same as the P, so it reads as one mark not decoration. -->
  <line x1="${SIZE * 0.15}" y1="${SIZE * 0.85}"
        x2="${SIZE * 0.85}" y2="${SIZE * 0.15}"
        stroke="${EDGE_BLUE}"
        stroke-width="${SIZE * 0.018}"
        stroke-linecap="square"
        opacity="0.85"/>

  <!-- The slash continues through the P, suggesting the letter
       itself has been "cut" by the line. Done by drawing the line
       AFTER the P with mix-blend-mode-like opacity, since resvg
       doesn't support mix-blend-mode reliably. -->
</svg>`;
}

// =============================================================================
// EDITORIAL — built via /frontend-design (May 2026)
//
// Direction: editorial-brutalist. Single bold move, executed precisely.
// Inspired by Bloomberg Terminal, The Athletic, FiveThirtyEight — serious
// data publications, not sports-betting playthings. The amber-on-near-black
// palette is genuinely unused in the prop-picks category (DK green, FanDuel
// blue, PrizePicks purple, Underdog orange — no one owns Bloomberg amber).
//
// The P is a CUSTOM geometric path — not a font glyph. All 90° angles.
// Every letterform is deliberate. The skill explicitly bans Inter/Roboto/
// system-ui; building the letter from rectangles bypasses the font question
// entirely AND lets the brutalist geometry come through cleanly.
//
// The triangular wedge inside the bowl is the single detail that earns its
// place — visual pun on "edge" + "forward direction." No second detail.
//
// The period after "HOOP SNIPER." is the editorial confidence tell ("The
// Atlantic.", "Vox.", "The Athletic." — single trailing period as voice).
// =============================================================================

const EDITORIAL_BG = "#0a0a0a"; // Near-black, deeper than navy
const EDITORIAL_FG = "#facc15"; // Amber — Bloomberg-adjacent, owned by nobody in this category

// Editorial — alternate inner-detail treatments. The "play wedge" inside
// the bowl was an unintended YouTube/Spotify visual collision; these three
// variants try different inner details (or nothing at all).
function editorialEmptyVariant(): string {
  return editorialBase("");
}

function editorialDotVariant(): string {
  // Single filled circle — reads as a data point / model output. The most
  // abstract option, doesn't anchor to any platform's visual language.
  return editorialBase(`<circle cx="460" cy="370" r="32" fill="${EDITORIAL_FG}"/>`);
}

function editorialBarVariant(): string {
  // Single thin horizontal line — reads as a stat row / ledger entry.
  // Editorial-data publications use these as "rule lines" between data
  // groups.
  return editorialBase(`<rect x="350" y="358" width="220" height="24" fill="${EDITORIAL_FG}"/>`);
}

// Stats-related inner details. The skill emphasized "match implementation
// complexity to vision" and avoiding decoration that doesn't earn its place.
// Each variant below uses ONE math/stats symbol that:
//   (a) Carries semantic weight for sports analytics
//   (b) Doesn't read as any other platform's icon
//   (c) Maintains the brutalist geometric aesthetic

function editorialDeltaVariant(): string {
  // Δ (capital delta) — the Greek letter math uses for "change between two
  // values" / differential. In finance and sports analytics, delta IS edge:
  // options-trading delta, plus/minus delta, net-rating delta. Triangle
  // points UP (not RIGHT) so it doesn't collide with the play-button
  // pattern. Reads as math symbol, not arrow.
  const cx = 460;
  const top = 318;
  const bottomY = 420;
  const halfBase = 64;
  return editorialBase(
    `<path d="M ${cx},${top} L ${cx + halfBase},${bottomY} L ${cx - halfBase},${bottomY} Z" fill="${EDITORIAL_FG}"/>`,
  );
}

function editorialSigmaVariant(): string {
  // Σ (capital sigma) — the math symbol for "sum." Sports betting models
  // fundamentally sum probability distributions; Hoop Sniper picks are sums
  // of edge signals. The capital sigma has a strong angular zigzag that
  // pairs visually with the brutalist square P. Rendered as a serif-style
  // Σ via SVG path so it doesn't depend on a Greek-character font being
  // installed.
  //
  // Sigma geometry: top bar, top-right inward slope, middle pinch,
  // bottom-right inward slope, bottom bar. Stroked, not filled — gives
  // the lattice/skeleton look that contrasts the solid P.
  const sigmaPath = `
    M 360,310
    L 560,310
    L 560,330
    L 410,330
    L 480,375
    L 410,420
    L 560,420
    L 560,440
    L 360,440
    L 440,375
    Z
  `;
  return editorialBase(`<path d="${sigmaPath}" fill="${EDITORIAL_FG}"/>`);
}

function editorialStairVariant(): string {
  // Stairstep chart going up-right inside the bowl. Every segment is
  // horizontal or vertical — same 90° angle vocabulary as the P itself,
  // so the chart reads as part of the letterform's geometry, not as a
  // pasted-on decoration.
  //
  // Five steps from bottom-left to top-right, monotonically increasing.
  // Reads as a winning streak / accuracy curve / model gains over time.
  // The straight-segment shape avoids the AI-slop wavy-curve cliché.
  //
  // Bowl interior is x=320-600, y=300-440. Stairs are stroked, not
  // filled, with stroke-width chosen to read at favicon sizes.
  const path = `
    M 340,425
    L 340,405 L 400,405
    L 400,385 L 460,385
    L 460,360 L 520,360
    L 520,335 L 580,335
    L 580,315
  `;
  return editorialBase(`
    <path d="${path}"
      stroke="${EDITORIAL_FG}"
      stroke-width="14"
      stroke-linecap="butt"
      stroke-linejoin="miter"
      fill="none"/>
  `);
}

// Softened variant — user said the brutalist version was too rigid.
// Switches to: rounded-square canvas, curved P glyph (text-rendered, not
// custom-pathed sharp angles), green emerald fill, rounded-corner
// staircase, no wordmark. Returns to the warmth of the original app-icon
// shape while keeping the stairstep stats reference.
const GREEN = "#10b981"; // Emerald-500 — modern success/growth, not candy-Kelly

// Bars-only variant — same ascending-bar chart as the wordmark variant,
// but positioned in the TOP HALF of the canvas with the bottom half left
// clean. Per user request: for page-header / section-divider use where
// they want the graph visible up top without the full wordmark stack.
// Bars-only icon — the primary brand mark when used in contexts that
// already display "Hoop Sniper" alongside it (favicon next to tab title,
// og:image next to share card heading, app icon next to home-screen
// label, social profile pic next to handle). Saying "HOOP SNIPER" inside
// the image too is redundant — the icon job is recognition, not
// labeling.
//
// Bars are scaled to fill ~65% of canvas height (vs the top-half variant
// which sized them for header use with empty space below). Rounded-
// square mask matches iOS app-icon conventions so the same image works
// across Android adaptive icons, Discord avatars, and bookmark icons
// without per-platform redesigns.
function barsIconVariant(): string {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const cornerRadius = SIZE * 0.22; // iOS app-icon corner radius
  const barWidth = SIZE * 0.09;
  const barGap = SIZE * 0.025;
  const groupWidth = barWidth * 5 + barGap * 4;
  const groupLeft = cx - groupWidth / 2;
  // Heights for the 5 ascending bars, as fractions of canvas.
  const heights = [0.22, 0.32, 0.45, 0.58, 0.42];
  // Baseline (where all bars sit) — slightly below center for visual weight
  const baseline = cy + SIZE * 0.30;

  const bars = heights
    .map((h, i) => {
      const x = groupLeft + i * (barWidth + barGap);
      const barH = SIZE * h;
      const y = baseline - barH;
      // Color emphasis: rising teal-to-cyan progression with a cooler
      // purple closer at the end (the slight "regression" to purple
      // visually anchors the composition without flattening the
      // momentum).
      const color =
        i === 0
          ? "#0e7490" // teal-700
          : i === 1
            ? "#0891b2" // cyan-600
            : i === 2
              ? "#06b6d4" // cyan-500
              : i === 3
                ? "#22d3ee" // cyan-400 (the apex)
                : "#7c5cff"; // purple — cooler closer
      const opacity = i === 3 ? 1 : i === 4 ? 0.75 : 0.6 + i * 0.1;
      return `<rect x="${x}" y="${y}" width="${barWidth}" height="${barH}" fill="${color}" opacity="${opacity}" rx="6"/>`;
    })
    .join("\n  ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="iconBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="iconGlow" cx="50%" cy="50%" r="55%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.20"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${SIZE}" height="${SIZE}" rx="${cornerRadius}" fill="url(#iconBg)"/>
  <circle cx="${cx}" cy="${cy}" r="${SIZE * 0.45}" fill="url(#iconGlow)"/>
  ${bars}
</svg>`;
}

function barsTopHalfVariant(): string {
  const cx = SIZE / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="barsBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="barsGlow" cx="50%" cy="40%" r="55%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.18"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${SIZE}" height="${SIZE}" fill="url(#barsBg)"/>
  <!-- Glow centered on the upper half where the bars live -->
  <circle cx="${cx}" cy="${SIZE * 0.30}" r="${SIZE * 0.45}" fill="url(#barsGlow)"/>

  <!-- Ascending bars — same colors and rough proportions as the wordmark
       variant the user picked, but positioned in the TOP HALF (centered
       around y = 30% of canvas height). Five bars rising left to right,
       with the apex (4th) in the brand cyan and a softer 5th bar for
       visual rhythm. Rounded corners (rx=4) match the wordmark variant's
       chart aesthetic. -->
  <g transform="translate(${cx - 220} ${SIZE * 0.08})">
    <rect x="0"   y="160" width="60" height="80"  fill="${ACCENT}" opacity="0.4" rx="4"/>
    <rect x="80"  y="120" width="60" height="120" fill="${ACCENT}" opacity="0.6" rx="4"/>
    <rect x="160" y="70"  width="60" height="170" fill="${ACCENT}" opacity="0.8" rx="4"/>
    <rect x="240" y="20"  width="60" height="220" fill="${ACCENT}" rx="4"/>
    <rect x="320" y="80"  width="60" height="160" fill="${ACCENT_SOFT}" opacity="0.7" rx="4"/>
  </g>
</svg>`;
}

function softGreenStairVariant(): string {
  const cornerRadius = SIZE * 0.22; // iOS app-icon radius — soft, not brutalist
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <!-- Rounded-square dark canvas, back to the warmer original silhouette -->
  <rect width="${SIZE}" height="${SIZE}" rx="${cornerRadius}" fill="${EDITORIAL_BG}"/>

  <!-- Curved P via SVG text, heavy weight. The font chain prefers a
       distinctive heavy-weight sans (NOT Inter), falling back through
       known-installed alternatives. resvg picks whatever's available;
       all have natural curved bowls. Centered, no wordmark. -->
  <text x="${SIZE / 2}" y="${SIZE * 0.72}"
        fill="${GREEN}"
        font-size="${SIZE * 0.85}"
        font-weight="900"
        letter-spacing="-20"
        text-anchor="middle"
        font-family="'DM Sans', 'Outfit', 'Helvetica Neue Black', 'Arial Black', 'Segoe UI Black', sans-serif">P</text>

  <!-- Stairstep inside the bowl area. Rounded line joins + caps make
       the chart softer than the brutalist butt-cap version. The bowl
       of a heavy P glyph sits roughly x=440-680, y=250-460 in this
       canvas — stairs fit comfortably inside with margin. -->
  <path d="
    M 470,440
    L 470,420 L 510,420
    L 510,395 L 555,395
    L 555,365 L 600,365
    L 600,335 L 645,335
    L 645,305
  "
    stroke="${GREEN}"
    stroke-width="14"
    stroke-linecap="round"
    stroke-linejoin="round"
    fill="none"/>
</svg>`;
}

function editorialDiagonalVariant(): string {
  // Single straight diagonal going up-right inside the bowl. Pure
  // minimalism — one mark, one direction, one statement: "up and to
  // the right." Most-restrained possible interpretation of "increasing."
  // The line is thick enough to read at small sizes but doesn't overpower
  // the P.
  return editorialBase(`
    <line x1="340" y1="425" x2="580" y2="315"
      stroke="${EDITORIAL_FG}"
      stroke-width="20"
      stroke-linecap="butt"/>
  `);
}

function editorialTickVariant(): string {
  // Tick marks down the stem — converts the vertical stroke into a ruler /
  // measurement instrument. Says "data / measurement" without any chart or
  // graph cliché. The ticks are CUT OUT of the stem (matching the bowl
  // hole's near-black color) so they read as deliberate negative space
  // rather than added decoration.
  //
  // Five evenly-spaced horizontal marks along the right edge of the stem,
  // from just-below the bowl to just-above the bottom of the stem.
  const tickLeft = 320; // inset from stem's right edge (380)
  const tickRight = 380; // right edge of stem
  const tickStartY = 620;
  const tickGap = 50;
  const tickHeight = 8;
  const ticks: string[] = [];
  for (let i = 0; i < 5; i++) {
    const y = tickStartY + i * tickGap;
    ticks.push(
      `<rect x="${tickLeft}" y="${y}" width="${tickRight - tickLeft}" height="${tickHeight}" fill="${EDITORIAL_BG}"/>`,
    );
  }
  return editorialBase(ticks.join(""));
}

function editorialBase(innerDetail: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <rect width="${SIZE}" height="${SIZE}" fill="${EDITORIAL_BG}"/>
  <path
    d="M 180,180 H 720 V 560 H 380 V 900 H 180 Z M 320,300 H 600 V 440 H 320 Z"
    fill="${EDITORIAL_FG}"
    fill-rule="evenodd"/>
  ${innerDetail}
  <text x="180" y="990"
        fill="${EDITORIAL_FG}"
        font-size="68"
        font-weight="700"
        letter-spacing="12"
        font-family="'JetBrains Mono', 'Berkeley Mono', 'IBM Plex Mono', Consolas, 'SF Mono', Menlo, monospace">HOOP SNIPER<tspan fill="${EDITORIAL_FG}" font-weight="900">.</tspan></text>
</svg>`;
}

function editorialVariant(): string {
  // Geometry: all in 1080×1080 viewbox.
  // The P occupies the left-weighted area, leaving negative space on the
  // right. The wordmark sits below the P, aligned to the stem's left edge
  // (NOT centered — asymmetry is the move).
  //
  // P shape via two subpaths + even-odd fill:
  //   outer: top bar + bowl right + bowl floor + stem
  //   inner: rectangular hole inside the bowl (where the wedge sits)
  //
  // The wedge is a separate filled triangle aligned inside the bowl hole.
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <!-- Pure flat background. Zero corner radius — sharp square. -->
  <rect width="${SIZE}" height="${SIZE}" fill="${EDITORIAL_BG}"/>

  <!-- The P, geometric brutalist. Even-odd fill cuts the bowl hole. -->
  <path
    d="M 180,180
       H 720
       V 560
       H 380
       V 900
       H 180
       Z
       M 320,300
       H 600
       V 440
       H 320
       Z"
    fill="${EDITORIAL_FG}"
    fill-rule="evenodd"/>

  <!-- The wedge inside the bowl — single triangular accent, pointing right.
       Sized to sit comfortably inside the 280×140 inner hole with margin. -->
  <path
    d="M 380,330 L 480,370 L 380,410 Z"
    fill="${EDITORIAL_FG}"/>

  <!-- Wordmark — monospace, all caps, aligned LEFT to the P's stem.
       The trailing period is the editorial confidence detail. Font chain
       deliberately prefers a real monospace; Consolas / SF Mono are the
       universal fallbacks that ALWAYS render in mono (unlike "Courier" which
       can vary). letter-spacing widens the caps for editorial breathing room. -->
  <text x="180" y="990"
        fill="${EDITORIAL_FG}"
        font-size="68"
        font-weight="700"
        letter-spacing="12"
        font-family="'JetBrains Mono', 'Berkeley Mono', 'IBM Plex Mono', Consolas, 'SF Mono', Menlo, monospace">HOOP SNIPER<tspan fill="${EDITORIAL_FG}" font-weight="900">.</tspan></text>
</svg>`;
}

async function renderAndSave(
  svg: string,
  filename: string,
  width: number = SIZE,
): Promise<void> {
  const { Resvg } = await import("@resvg/resvg-js");
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    // No bg color — the SVG controls its own background. This lets
    // the transparent variant actually be transparent.
    font: { loadSystemFonts: true },
  });
  const png = resvg.render().asPng();
  const filepath = path.join(OUT_DIR, filename);
  await fs.writeFile(filepath, png);
  console.log(`   ${filepath} (${(png.length / 1024).toFixed(1)} KB)`);
}

async function main(): Promise<void> {
  await fs.mkdir(OUT_DIR, { recursive: true });
  console.log("Generating Hoop Sniper logo variants...");
  console.log("");
  // EDITORIAL — the frontend-design skill's committed direction
  await renderAndSave(editorialVariant(), "hoopsniper-logo-editorial.png");
  // Editorial alternates (different inner-bowl treatments)
  await renderAndSave(editorialEmptyVariant(), "hoopsniper-logo-editorial-empty.png");
  await renderAndSave(editorialDotVariant(), "hoopsniper-logo-editorial-dot.png");
  await renderAndSave(editorialBarVariant(), "hoopsniper-logo-editorial-bar.png");
  // Stats-related (math symbols + measurement)
  await renderAndSave(editorialDeltaVariant(), "hoopsniper-logo-editorial-delta.png");
  await renderAndSave(editorialSigmaVariant(), "hoopsniper-logo-editorial-sigma.png");
  await renderAndSave(editorialTickVariant(), "hoopsniper-logo-editorial-tick.png");
  // Increasing-line variants (user request: "graph line that keeps increasing")
  await renderAndSave(editorialStairVariant(), "hoopsniper-logo-editorial-stair.png");
  await renderAndSave(editorialDiagonalVariant(), "hoopsniper-logo-editorial-diagonal.png");
  // Softened green variant — less rigid + no wordmark + green
  await renderAndSave(softGreenStairVariant(), "hoopsniper-logo-soft-green.png");
  // Bars-only variant — bars in top half, clean space below (user request)
  await renderAndSave(barsTopHalfVariant(), "hoopsniper-logo-bars-top.png");
  // Bars-only ICON — bars fill canvas, no wordmark. Primary brand mark
  // for any context that already shows "Hoop Sniper" text alongside it
  // (favicon, app icon, social profile pic, og:image).
  await renderAndSave(barsIconVariant(), "hoopsniper-logo-bars-icon.png");

  // ANTI-SLOP family (run first so they appear at top of dir listing)
  await renderAndSave(forwardEdgeVariant(), "hoopsniper-logo-forward-edge.png");
  await renderAndSave(monoTerminalVariant(), "hoopsniper-logo-mono-terminal.png");
  await renderAndSave(cutEdgeVariant(), "hoopsniper-logo-cut-edge.png");

  // Family v2 — primary brand mark + 6 derivatives in the same DNA
  await renderAndSave(appIconVariant(), "hoopsniper-logo-app-icon.png");
  await renderAndSave(circleVariant(), "hoopsniper-logo-circle.png");
  await renderAndSave(hexVariant(), "hoopsniper-logo-hex.png");
  await renderAndSave(lightVariant(), "hoopsniper-logo-light.png");
  await renderAndSave(invertedVariant(), "hoopsniper-logo-inverted.png");
  await renderAndSave(courtVariant(), "hoopsniper-logo-court.png");
  // Lockup is wide aspect (1080×432) for banners
  await renderAndSave(lockupVariant(), "hoopsniper-logo-lockup.png", 1080);

  // Legacy PE/wordmark variants kept for completeness
  await renderAndSave(markVariant(), "hoopsniper-logo-pe-mark.png");
  await renderAndSave(cyanVariant(), "hoopsniper-logo-pe-cyan.png");
  await renderAndSave(fullWordmarkVariant(), "hoopsniper-logo-wordmark.png");
  console.log("");
  console.log(`✓ Done. Open the folder: ${OUT_DIR}`);
  console.log("");
  console.log("Primary family (gradient P + chart):");
  console.log("  app-icon   — iOS-style rounded square (current default)");
  console.log("  circle     — round badge (for Discord, round-mask avatars)");
  console.log("  hex        — hexagon (sportier feel)");
  console.log("  light      — white background (emails, press kits)");
  console.log("  inverted   — solid cyan bg, white P (favicons, tiny sizes)");
  console.log("  court      — basketball-court lines in bg (NBA-themed)");
  console.log("  lockup     — wide aspect P + HOOP SNIPER wordmark (banners)");
  console.log("Legacy (PE monogram + full wordmark):");
  console.log("  pe-mark    — dark bg, cyan PE with bar chart");
  console.log("  pe-cyan    — cyan bg, white PE");
  console.log("  wordmark   — full HOOP SNIPER wordmark");
}

main().catch((err) => {
  console.error("FAILED:", err);
  process.exit(1);
});
