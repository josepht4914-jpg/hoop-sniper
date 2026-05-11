// Generates PropEdge profile-picture variants (1080×1080 PNG, the
// universal social-profile size that works for Instagram, Twitter/X,
// Bluesky, Reddit, YouTube, Threads, Discord, etc.).
//
// Outputs 3 variants to a known directory so you can pick the one
// you like best:
//   - propedge-logo-mark.png    — dark bg, cyan "PE" monogram (matches the app)
//   - propedge-logo-cyan.png    — cyan bg, white "PE" (highest contrast at small sizes)
//   - propedge-logo-full.png    — dark bg, full "PROPEDGE" wordmark + chart accent
//
// Run: `cd packages/backend && npx tsx src/scripts/generateLogo.ts`

import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const SIZE = 1080;
const OUT_DIR = path.join(tmpdir(), "propedge-logos");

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
    PROPEDGE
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
    PROPEDGE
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

// Variant 3: Full "PROPEDGE" wordmark in cyan on dark, with chart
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
    PROPEDGE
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

async function renderAndSave(svg: string, filename: string): Promise<void> {
  const { Resvg } = await import("@resvg/resvg-js");
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: SIZE },
    background: BG,
    font: { loadSystemFonts: true },
  });
  const png = resvg.render().asPng();
  const filepath = path.join(OUT_DIR, filename);
  await fs.writeFile(filepath, png);
  console.log(`   ${filepath} (${(png.length / 1024).toFixed(1)} KB)`);
}

async function main(): Promise<void> {
  await fs.mkdir(OUT_DIR, { recursive: true });
  console.log("Generating PropEdge logo variants...");
  console.log("");
  await renderAndSave(appIconVariant(), "propedge-logo-app-icon.png");
  await renderAndSave(markVariant(), "propedge-logo-mark.png");
  await renderAndSave(cyanVariant(), "propedge-logo-cyan.png");
  await renderAndSave(fullWordmarkVariant(), "propedge-logo-full.png");
  console.log("");
  console.log(`✓ Done. Open the folder: ${OUT_DIR}`);
  console.log("");
  console.log("Variants:");
  console.log("  app-icon — iOS-style rounded square, gradient P + wavy chart (matches reference)");
  console.log("  mark     — dark bg, cyan PE monogram with bar-chart accent");
  console.log("  cyan     — cyan bg, white PE (best for tiny avatars/favicons)");
  console.log("  full     — dark bg, full PROPEDGE wordmark (best for headers/banners)");
}

main().catch((err) => {
  console.error("FAILED:", err);
  process.exit(1);
});
