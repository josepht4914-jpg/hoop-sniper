// Generates Hoop Sniper logo variants. Target / sniper-scope visual:
// concentric rings + crosshair extending past the outer ring, "HOOP /
// SNIPER" stacked inside the bullseye. Reads as "precision picks" — a
// natural fit for the data-driven brand positioning.
//
// Outputs (written to packages/frontend/public/ so the frontend picks
// them up directly):
//   - hoopsniper-logo.png       1024×1024   PRIMARY (target + stacked text)
//   - hoopsniper-logo-512.png   512×512     half-size
//   - hoopsniper-logo-192.png   192×192     PWA icon
//   - hoopsniper-icon.png       512×512     ICON ONLY (no text — for tiny
//                                            surfaces like favicons where
//                                            text becomes illegible mush)
//   - hoopsniper-favicon.png    64×64       favicon
//   - hoopsniper-wordmark.png   1200×400    horizontal lockup (target +
//                                            "HOOP SNIPER" alongside)
//   - hoopsniper-og.png         1200×630    social preview card
//
// Run: `cd packages/backend && npx tsx src/scripts/generateHoopSniperLogo.ts`

import { promises as fs } from "node:fs";
import path from "node:path";

// Brand palette. Orange is the existing accent (carries over from
// Hoop Sniper) so the rebrand doesn't feel like a totally different
// product — sniper red+orange also reads as "tactical / precision"
// instead of cute "basketball app."
const BG = "#0b0e16";
const BG_GRAD_END = "#1a2138";
const ORANGE = "#ff7a3d";
const ORANGE_HOT = "#ff5e1a";
const ORANGE_DEEP = "#c2410c";
const CREAM = "#f4f6fb";
const SLATE_MID = "#2a3658";
const SLATE_DARK = "#0b1230";

// Font stack — Arial first since not every dev box has Inter installed
// for resvg's loadSystemFonts to pick up. The previous Hoop Sniper logo
// went blank on Azure App Service Linux because of this exact issue.
const FONT = "Inter, 'Helvetica Neue', Arial, sans-serif";

// ──────────────────────────────────────────────────────────────────────
// SHARED TARGET DRAWING
// ──────────────────────────────────────────────────────────────────────

// Renders the target + crosshair, centered at (cx, cy), scaled to
// fit roughly a `radius` outer ring. Returns SVG element string.
// `withCrosshair = false` for very small surfaces (favicon at 32-64px)
// where the crosshair tick marks become noise.
function targetSvg(
  cx: number,
  cy: number,
  radius: number,
  opts: {
    withCrosshair?: boolean;
    bullseyeFill?: string;
    showBullseyeDot?: boolean;
  } = {},
): string {
  const withCrosshair = opts.withCrosshair ?? true;
  const bullseyeFill = opts.bullseyeFill ?? CREAM;
  const showBullseyeDot = opts.showBullseyeDot ?? false;

  // Ring proportions tuned to leave room for text inside the bullseye.
  // Outer ring at 100% radius, middle at 80%, inner (bullseye border)
  // at 62%. The bullseye interior is the inner ring's inside — 60% of
  // the outer radius.
  const outerR = radius;
  const middleR = radius * 0.8;
  const innerR = radius * 0.62;
  const strokeMain = radius * 0.045;
  const strokeBullseye = radius * 0.035;

  // Crosshair: 4 ticks extending past the outer ring. Length = ~15%
  // of radius. Sits ~5% outside the ring so it reads as "scope hairs
  // overlaying the target," not "lines cutting through it."
  const tickLen = radius * 0.16;
  const tickGap = radius * 0.06;
  const tickWidth = radius * 0.04;
  const crosshair = withCrosshair
    ? `
    <g stroke="${ORANGE}" stroke-width="${tickWidth}" stroke-linecap="round">
      <!-- left tick -->
      <line x1="${cx - outerR - tickGap - tickLen}" y1="${cy}" x2="${cx - outerR - tickGap}" y2="${cy}"/>
      <!-- right tick -->
      <line x1="${cx + outerR + tickGap}" y1="${cy}" x2="${cx + outerR + tickGap + tickLen}" y2="${cy}"/>
      <!-- top tick -->
      <line x1="${cx}" y1="${cy - outerR - tickGap - tickLen}" x2="${cx}" y2="${cy - outerR - tickGap}"/>
      <!-- bottom tick -->
      <line x1="${cx}" y1="${cy + outerR + tickGap}" x2="${cx}" y2="${cy + outerR + tickGap + tickLen}"/>
    </g>
  `
    : "";

  const bullseyeDot = showBullseyeDot
    ? `<circle cx="${cx}" cy="${cy}" r="${radius * 0.08}" fill="${ORANGE_HOT}"/>`
    : "";

  return `
    ${crosshair}
    <!-- Outer ring (cream — reads as the target's edge against dark bg) -->
    <circle cx="${cx}" cy="${cy}" r="${outerR}" stroke="${CREAM}" stroke-width="${strokeMain}" fill="none"/>
    <!-- Middle ring (slate — depth, like a scope reticle) -->
    <circle cx="${cx}" cy="${cy}" r="${middleR}" stroke="${SLATE_MID}" stroke-width="${strokeMain}" fill="none"/>
    <!-- Inner ring + bullseye fill (orange border, cream interior) -->
    <circle cx="${cx}" cy="${cy}" r="${innerR}" stroke="${ORANGE}" stroke-width="${strokeBullseye}" fill="${bullseyeFill}"/>
    ${bullseyeDot}
  `;
}

// ──────────────────────────────────────────────────────────────────────
// VARIANT BUILDERS
// ──────────────────────────────────────────────────────────────────────

// Primary logo: square, dark bg, target with "HOOP / SNIPER" stacked
// text centered in the bullseye. The text is the brand wordmark
// integrated INTO the mark, not adjacent. Per user spec: "target with
// the name hoop sniper within it."
function primarySvg(size: number, opts: { transparent?: boolean } = {}): string {
  const cx = size / 2;
  const cy = size / 2;
  // Outer ring sized so crosshair ticks have room. ~38% of canvas
  // width fits the rings + ticks + a little air around the edge.
  const radius = size * 0.38;
  // Two text lines stacked. Slight vertical offset above/below center
  // so the cap-height of "HOOP" and "SNIPER" feel optically centered.
  const textY1 = cy - size * 0.035;
  const textY2 = cy + size * 0.085;
  const fontSize = size * 0.115;

  const bg = opts.transparent
    ? ""
    : `
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${BG}"/>
        <stop offset="100%" stop-color="${BG_GRAD_END}"/>
      </linearGradient>
      <radialGradient id="glow" cx="50%" cy="50%" r="55%">
        <stop offset="0%" stop-color="${ORANGE}" stop-opacity="0.15"/>
        <stop offset="60%" stop-color="${ORANGE}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="${size}" height="${size}" rx="${size * 0.12}" fill="url(#bg)"/>
    <rect width="${size}" height="${size}" rx="${size * 0.12}" fill="url(#glow)"/>
  `;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" font-family="${FONT}">
  ${bg}
  ${targetSvg(cx, cy, radius, { withCrosshair: true })}
  <text x="${cx}" y="${textY1}" font-size="${fontSize}" font-weight="900" letter-spacing="${size * -0.001}" fill="${SLATE_DARK}" text-anchor="middle">HOOP</text>
  <text x="${cx}" y="${textY2}" font-size="${fontSize}" font-weight="900" letter-spacing="${size * -0.001}" fill="${ORANGE_HOT}" text-anchor="middle">SNIPER</text>
</svg>`;
}

// Icon-only variant. No text — pure target. For favicons + small
// surfaces where text becomes pixel mush. Bigger crosshair ticks
// so the silhouette still reads as "scope target" at 32px.
function iconSvg(size: number, opts: { transparent?: boolean } = {}): string {
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.34;

  const bg = opts.transparent
    ? ""
    : `<rect width="${size}" height="${size}" rx="${size * 0.18}" fill="${BG}"/>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  ${bg}
  ${targetSvg(cx, cy, radius, { withCrosshair: true, showBullseyeDot: true })}
</svg>`;
}

// Horizontal wordmark — target on left, "HOOP SNIPER" text on right.
// For places where the square logo doesn't fit (email header banners,
// horizontal site navigation if expanded layout is needed).
function wordmarkSvg(width: number, height: number): string {
  const padding = height * 0.15;
  const targetRadius = (height - padding * 2) / 2;
  const targetCx = padding + targetRadius + height * 0.12; // extra room for crosshair ticks
  const targetCy = height / 2;
  const textX = targetCx + targetRadius + height * 0.42;
  const textY = height / 2 + height * 0.12;
  const fontSize = height * 0.42;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="${height * 0.1}" fill="url(#bg)"/>
  ${targetSvg(targetCx, targetCy, targetRadius, { withCrosshair: true, showBullseyeDot: true })}
  <text x="${textX}" y="${textY}" font-size="${fontSize}" font-weight="900" letter-spacing="${height * -0.01}" fill="${CREAM}">
    HOOP <tspan fill="${ORANGE_HOT}">SNIPER</tspan>
  </text>
</svg>`;
}

// Open Graph / social preview card. 1200×630 — Facebook/Twitter/LinkedIn
// canonical share size. Target on the left, big brand + tagline on the
// right. Tagline is the existing "Math instead of vibes" positioning.
function ogSvg(): string {
  const W = 1200;
  const H = 630;
  const targetCx = 250;
  const targetCy = H / 2;
  const targetR = 180;
  const textX = 500;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow" cx="${(targetCx / W) * 100}%" cy="50%" r="40%">
      <stop offset="0%" stop-color="${ORANGE}" stop-opacity="0.22"/>
      <stop offset="60%" stop-color="${ORANGE}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <rect width="${W}" height="${H}" fill="url(#glow)"/>
  <!-- Top accent bar -->
  <rect x="0" y="0" width="${W}" height="6" fill="${ORANGE}"/>

  ${targetSvg(targetCx, targetCy, targetR, { withCrosshair: true, showBullseyeDot: true })}

  <text x="${textX}" y="270" font-size="92" font-weight="900" letter-spacing="-2" fill="${CREAM}">HOOP <tspan fill="${ORANGE_HOT}">SNIPER</tspan></text>
  <text x="${textX}" y="345" font-size="38" font-weight="700" fill="${CREAM}" letter-spacing="0">Math instead of vibes.</text>
  <text x="${textX}" y="395" font-size="26" font-weight="500" fill="#aab1c5">Calibrated NBA prop picks. We post wins AND losses.</text>
  <text x="${textX}" y="540" font-size="22" font-weight="700" letter-spacing="6" fill="${ORANGE}">HOOPSNIPER.APP</text>
</svg>`;
}

// ──────────────────────────────────────────────────────────────────────
// MAIN
// ──────────────────────────────────────────────────────────────────────

async function renderPng(svg: string, width: number): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    background: "rgba(0,0,0,0)", // transparent — the SVG itself handles bg
    font: { loadSystemFonts: true },
  });
  return Buffer.from(resvg.render().asPng());
}

async function main(): Promise<void> {
  const outDir = path.join(__dirname, "..", "..", "..", "frontend", "public");

  const tasks: Array<{ name: string; svg: string; width: number }> = [
    { name: "hoopsniper-logo.png", svg: primarySvg(1024), width: 1024 },
    { name: "hoopsniper-logo-512.png", svg: primarySvg(512), width: 512 },
    { name: "hoopsniper-logo-192.png", svg: primarySvg(192), width: 192 },
    { name: "hoopsniper-icon.png", svg: iconSvg(512), width: 512 },
    { name: "hoopsniper-favicon.png", svg: iconSvg(64), width: 64 },
    { name: "hoopsniper-wordmark.png", svg: wordmarkSvg(1200, 400), width: 1200 },
    { name: "hoopsniper-og.png", svg: ogSvg(), width: 1200 },
  ];

  for (const t of tasks) {
    const buf = await renderPng(t.svg, t.width);
    const dest = path.join(outDir, t.name);
    await fs.writeFile(dest, buf);
    // eslint-disable-next-line no-console
    console.log(`✓ ${t.name}  (${(buf.length / 1024).toFixed(1)} KB)`);
  }
  // eslint-disable-next-line no-console
  console.log(`\nWrote ${tasks.length} files to ${outDir}`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
