// Hero-poster pick card renderer. 1080x1350 portrait. PropKitchen-style.
//
// Visual brief (locked May 2026): single pick rendered like a movie poster
// or fight-card promo. Player name in distressed silver as the dominant
// element, pick line in big team-accent green/red, a LARGE headshot that
// fills the lower-right canvas (not a small circular avatar), dramatic
// lightning streaks layered behind, team-color radial spotlight, slim
// bottom stat strip, PropEdge wordmark footer. Analysis lives in the
// tweet text, not in the image.
//
// History: V1 of this renderer was rejected as "still a dashboard tile" —
// it had a 420px stat panel with mini headshot + bar chart + line/avg/edge
// row that recreated the cardRenderer.ts look. V2 (this file) deletes the
// stat panel entirely, drops the bar chart from the image, treats the
// headshot dramatically (large, with shadow + glow, image becomes the
// focal element), and lets the typography do the heavy lifting.
//
// Implementation notes:
//   - Inter is bundled via fontConfig.ts so Alpine containers render text.
//   - Font-family attribute uses only single-word names (Inter, Arial,
//     sans-serif) — multi-word "Helvetica Neue"-style names need inner
//     double quotes that break SVG attribute parsing in resvg.
//   - Distress is applied via SVG <filter> with feTurbulence +
//     feDisplacementMap. Scale=3.5 gives a roughened edge readable at
//     1080w; higher gets cartoonish.
//   - Lightning bolts are hand-authored polyline paths drawn with a
//     bright stroke + Gaussian-blur glow filter, layered over a radial
//     team-color spotlight. Five large bolts + scattered small sparks
//     is enough — more makes the bg busy.
//   - Headshot is the NBA CDN 1040x760 size. We render it at native
//     aspect inside a 720x520 box anchored to the lower-right; the
//     player's body breaks past the canvas right edge for the poster
//     effect. A drop-shadow filter gives depth.
//   - Team color is pulled from a hand-maintained NBA team-color map.
//     Missing teams fall back to the brand cyan/violet gradient.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { SelectedPick } from "./pickSelector";
import { RESVG_FONT_CONFIG, FONT_FAMILY } from "./fontConfig";
import { fetchWithTimeout } from "./httpUtils";

const WIDTH = 1080;
const HEIGHT = 1350;

// Brand / base palette
const BG_DARK = "#04060c";
const BG_DEEP = "#0a0e1c";
const TEXT_WHITE = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const TEXT_VERY_DIM = "#6c7691";
const ACCENT_GREEN = "#1eea7a";
const ACCENT_RED = "#ff4d4d";
const ACCENT_CYAN = "#22d3ee";
const ACCENT_VIOLET = "#7c5cff";

// NBA team primary colors. Used for the radial spotlight glow + team
// logo accent ring + pick-line tint nudge. Sources: official team brand
// guides (Pantone primaries simplified to web-safe hex). Falls back to
// brand cyan/violet if abbreviation is unknown.
const TEAM_COLORS: Record<string, { primary: string; secondary: string }> = {
  ATL: { primary: "#e03a3e", secondary: "#26282a" },
  BOS: { primary: "#007a33", secondary: "#ba9653" },
  BKN: { primary: "#1a1a1a", secondary: "#ffffff" },
  CHA: { primary: "#1d1160", secondary: "#00788c" },
  CHI: { primary: "#ce1141", secondary: "#1a1a1a" },
  CLE: { primary: "#860038", secondary: "#fdbb30" },
  DAL: { primary: "#00538c", secondary: "#002b5e" },
  DEN: { primary: "#0e2240", secondary: "#fec524" },
  DET: { primary: "#c8102e", secondary: "#1d42ba" },
  GSW: { primary: "#1d428a", secondary: "#ffc72c" },
  HOU: { primary: "#ce1141", secondary: "#1a1a1a" },
  IND: { primary: "#fdbb30", secondary: "#002d62" },
  LAC: { primary: "#c8102e", secondary: "#1d428a" },
  LAL: { primary: "#552583", secondary: "#fdb927" },
  MEM: { primary: "#5d76a9", secondary: "#12173f" },
  MIA: { primary: "#98002e", secondary: "#f9a01b" },
  MIL: { primary: "#00471b", secondary: "#eee1c6" },
  MIN: { primary: "#0c2340", secondary: "#236192" },
  NOP: { primary: "#0c2340", secondary: "#c8102e" },
  NYK: { primary: "#006bb6", secondary: "#f58426" },
  OKC: { primary: "#007ac1", secondary: "#ef3b24" },
  ORL: { primary: "#0077c0", secondary: "#c4ced4" },
  PHI: { primary: "#006bb6", secondary: "#ed174c" },
  PHX: { primary: "#1d1160", secondary: "#e56020" },
  POR: { primary: "#e03a3e", secondary: "#1a1a1a" },
  SAC: { primary: "#5a2d81", secondary: "#63727a" },
  SAS: { primary: "#c4ced4", secondary: "#1a1a1a" },
  TOR: { primary: "#ce1141", secondary: "#1a1a1a" },
  UTA: { primary: "#002b5c", secondary: "#f9a01b" },
  WAS: { primary: "#002b5c", secondary: "#e31837" },
};

// Wordmark + logo loaded at module load. Self-contained data URLs so
// the SVG render doesn't need filesystem access at render time.
const WORDMARK_DATA_URL: string = (() => {
  try {
    const buf = readFileSync(path.join(__dirname, "assets", "propedge-wordmark.png"));
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[heroCardRenderer] propedge-wordmark.png missing:", (err as Error).message);
    return "";
  }
})();

const LOGO_DATA_URL: string = (() => {
  try {
    const buf = readFileSync(path.join(__dirname, "assets", "propedge-logo.png"));
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch {
    return "";
  }
})();

export async function renderHeroPickCard(pick: SelectedPick): Promise<Buffer> {
  // Lazy import for @resvg/resvg-js — its platform-specific native
  // binding can crash at import time on platforms whose binary isn't
  // installed. Deferring keeps the failure scoped to this render path.
  const { Resvg } = await import("@resvg/resvg-js");

  // NBA CDN serves multiple sizes from the same path; the rest of the
  // app uses 260x190 but for the hero we upgrade to 1040x760 so the
  // image has the resolution to fill ~720px on canvas without blurring.
  const headshotUrl = pick.player.headshotUrl?.replace(/260x190/, "1040x760") ?? null;
  const [headshotDataUrl, teamLogoDataUrl] = await Promise.all([
    headshotUrl ? fetchHeadshotDataUrl(headshotUrl) : Promise.resolve(null),
    fetchTeamLogoDataUrl(pick.player.teamAbbr),
  ]);

  const svg = buildHeroSvg(pick, headshotDataUrl, teamLogoDataUrl);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG_DARK,
    font: RESVG_FONT_CONFIG,
  });
  return Buffer.from(resvg.render().asPng());
}

function buildHeroSvg(
  pick: SelectedPick,
  headshotDataUrl: string | null,
  teamLogoDataUrl: string | null,
): string {
  const team = TEAM_COLORS[pick.player.teamAbbr?.toUpperCase() ?? ""] ?? {
    primary: ACCENT_VIOLET,
    secondary: ACCENT_CYAN,
  };

  const sideLabel = pick.side === "over" ? "OVER" : "UNDER";
  const sideColor = pick.side === "over" ? ACCENT_GREEN : ACCENT_RED;

  // Split player name into first/last so the last name gets the giant
  // poster treatment. Single-word names render on one line at a larger
  // size. Uppercased for the distressed-poster look.
  const nameParts = pick.player.name.trim().split(/\s+/);
  const firstName = nameParts[0].toUpperCase();
  const lastName = nameParts.slice(1).join(" ").toUpperCase();
  // Auto-scale last name so long hyphenated names ("Gilgeous-Alexander",
  // 18 chars) fit inside the left two-thirds of the canvas without
  // crashing into the headshot. Tuned empirically against names from
  // 4 chars (DOSUNMU) to 18 chars (GILGEOUS-ALEXANDER): the divisor
  // 1320 keeps the longest names inside ~720px and the shortest names
  // capped at the 165 ceiling for visual impact.
  const lastNameFontSize = lastName
    ? Math.max(64, Math.min(165, Math.floor(1320 / Math.max(lastName.length, 6))))
    : 0;

  // Pick line — "OVER 24.5" on one line, "POINTS" on the next.
  const pickLine1 = `${sideLabel} ${pick.bookLine.toFixed(1)}`;
  const pickLine2 = pick.statLabel.toUpperCase();
  const pickFontSize = 110;
  const pickLineHeight = pickFontSize * 0.92;

  // Recent log average (used in slim bottom strip — model vs line vs recent).
  const recentAvg = pick.recentGames.length > 0
    ? pick.recentGames.reduce((s, g) => s + g.value, 0) / pick.recentGames.length
    : pick.modelMid;

  // Headshot placement — big box anchored to lower-right. NBA CDN
  // 1040x760 has the head roughly centered in the top portion, so we
  // anchor the image so the player's torso fills the lower-right band.
  const HEAD_BOX_X = 360;
  const HEAD_BOX_Y = 300;
  const HEAD_BOX_W = 760;
  const HEAD_BOX_H = 760;

  const headshotEl = headshotDataUrl
    ? `<image href="${esc(headshotDataUrl)}" x="${HEAD_BOX_X}" y="${HEAD_BOX_Y}" width="${HEAD_BOX_W}" height="${HEAD_BOX_H}" preserveAspectRatio="xMidYMin slice" filter="url(#headshotShadow)"/>`
    : `<g><circle cx="${HEAD_BOX_X + HEAD_BOX_W / 2}" cy="${HEAD_BOX_Y + 260}" r="200" fill="${BG_DEEP}" stroke="${team.primary}" stroke-width="4"/><text x="${HEAD_BOX_X + HEAD_BOX_W / 2}" y="${HEAD_BOX_Y + 290}" font-size="160" font-weight="900" fill="${TEXT_DIM}" text-anchor="middle">${esc(initials(pick.player.name))}</text></g>`;

  const teamLogoEl = teamLogoDataUrl
    ? `<image href="${esc(teamLogoDataUrl)}" x="60" y="60" width="80" height="80" preserveAspectRatio="xMidYMid meet" opacity="0.95"/>`
    : "";

  // Title block layout. Last name is the giant poster element; first
  // name is a smaller superscript over it. Y positions chosen so the
  // headshot can overlap the title's right edge.
  const FIRST_NAME_Y = 200;
  const LAST_NAME_Y = FIRST_NAME_Y + lastNameFontSize + 4;
  const PICK_Y = LAST_NAME_Y + 90;

  // Slim bottom stat strip Y. Above the wordmark, below the headshot.
  const STRIP_Y = 1210;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT_FAMILY}">
  <defs>
    <!-- Background gradient: deep navy at the edges, team-color glow
         in the center-right where the headshot sits. -->
    <radialGradient id="teamGlow" cx="70%" cy="40%" r="80%">
      <stop offset="0%" stop-color="${team.primary}" stop-opacity="0.55"/>
      <stop offset="35%" stop-color="${team.primary}" stop-opacity="0.18"/>
      <stop offset="75%" stop-color="${BG_DEEP}" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="${BG_DARK}" stop-opacity="1"/>
    </radialGradient>
    <linearGradient id="topBar" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${team.primary}"/>
      <stop offset="50%" stop-color="${team.secondary}"/>
      <stop offset="100%" stop-color="${team.primary}"/>
    </linearGradient>
    <linearGradient id="bottomFade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG_DARK}" stop-opacity="0"/>
      <stop offset="100%" stop-color="${BG_DARK}" stop-opacity="0.95"/>
    </linearGradient>

    <!-- Distress filter for poster typography. Low-frequency noise +
         displacement gives a sandblasted/silkscreen edge. Scale 3.5 is
         tuned for the 130-170 font sizes used by the player name. -->
    <filter id="distress" x="-2%" y="-2%" width="104%" height="104%">
      <feTurbulence type="fractalNoise" baseFrequency="0.7" numOctaves="2" seed="9" result="noise"/>
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="3.5"/>
    </filter>

    <!-- Lightning glow: soft outer bloom for the bolt strokes. Three
         merged blur passes give a brighter halo than a single pass,
         which is needed for the white-core strokes to read against
         the team-color radial spotlight. -->
    <filter id="boltGlow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="6" result="blur1"/>
      <feGaussianBlur stdDeviation="2" result="blur2"/>
      <feMerge>
        <feMergeNode in="blur1"/>
        <feMergeNode in="blur1"/>
        <feMergeNode in="blur2"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>

    <!-- Headshot drop-shadow: long soft shadow under the player so the
         cutout feels lifted off the canvas instead of pasted on. -->
    <filter id="headshotShadow" x="-10%" y="-10%" width="120%" height="120%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="12"/>
      <feOffset dx="0" dy="14"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.55"/></feComponentTransfer>
      <feMerge>
        <feMergeNode/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>

    <!-- Spotlight cone from above the headshot. Stadium-light vibe. -->
    <radialGradient id="spotlight" cx="60%" cy="0%" r="50%">
      <stop offset="0%" stop-color="${TEXT_WHITE}" stop-opacity="0.18"/>
      <stop offset="60%" stop-color="${TEXT_WHITE}" stop-opacity="0.04"/>
      <stop offset="100%" stop-color="${TEXT_WHITE}" stop-opacity="0"/>
    </radialGradient>

    <!-- Diagonal grunge stripes for the bottom strip background. -->
    <pattern id="grungeStripes" x="0" y="0" width="14" height="14" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect x="0" y="0" width="14" height="14" fill="${BG_DEEP}"/>
      <rect x="0" y="0" width="1" height="14" fill="${team.primary}" opacity="0.35"/>
    </pattern>
  </defs>

  <!-- Layer 1: deep base -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="${BG_DARK}"/>

  <!-- Layer 2: team-color radial glow -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#teamGlow)"/>

  <!-- Layer 3: stadium spotlight cone -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#spotlight)"/>

  <!-- Layer 4: lightning bolts. Hand-authored polyline strokes routed
       around the headshot area with a glow filter on the group. Strokes
       are intentionally jagged (sharp polyline kinks) rather than smooth
       curves so they read as electric, not as ribbons. White core +
       team-color outer-bloom (via boltGlow filter) keeps them visible
       against any team primary color, including dark navy. -->
  <g filter="url(#boltGlow)">
    <polyline points="700,0 740,140 700,200 770,300 720,380 800,520" fill="none" stroke="${TEXT_WHITE}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" opacity="0.95"/>
    <polyline points="920,40 880,180 940,260 900,360 970,460" fill="none" stroke="${TEXT_WHITE}" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.9"/>
    <polyline points="1040,180 1000,300 1060,400 1010,520" fill="none" stroke="${team.secondary}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" opacity="0.9"/>
    <polyline points="540,80 580,220 540,300 610,440" fill="none" stroke="${TEXT_WHITE}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" opacity="0.7"/>
    <polyline points="620,560 680,680 630,780 690,900" fill="none" stroke="${TEXT_WHITE}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.65"/>
  </g>

  <!-- Layer 5: scattered tiny sparks. Adds noise without busying the
       composition. Plain circles + low opacity. -->
  <g opacity="0.7">
    <circle cx="780" cy="90" r="2.5" fill="${TEXT_WHITE}"/>
    <circle cx="950" cy="220" r="2" fill="${team.secondary}"/>
    <circle cx="610" cy="350" r="2" fill="${TEXT_WHITE}"/>
    <circle cx="880" cy="450" r="2.5" fill="${team.primary}"/>
    <circle cx="1020" cy="580" r="2" fill="${TEXT_WHITE}"/>
  </g>

  <!-- Top accent bar (team-color gradient) -->
  <rect width="${WIDTH}" height="10" fill="url(#topBar)"/>

  <!-- Headshot — rendered BEHIND the title text z-order so the player
       name overlaps the player image for the poster-collision feel. -->
  ${headshotEl}

  <!-- Bottom fade gradient — darkens the lower portion of the headshot
       so the slim stat strip + wordmark are legible against the body. -->
  <rect x="0" y="900" width="${WIDTH}" height="450" fill="url(#bottomFade)"/>

  <!-- Team logo (top-left) -->
  ${teamLogoEl}

  <!-- Matchup label (top-right, opposite the team logo) -->
  <text x="${WIDTH - 60}" y="110" font-size="26" font-weight="700" fill="${TEXT_DIM}" letter-spacing="6" text-anchor="end">${esc(pick.matchup.toUpperCase())}</text>
  <text x="${WIDTH - 60}" y="138" font-size="18" font-weight="500" fill="${TEXT_VERY_DIM}" letter-spacing="3" text-anchor="end">${esc(formatTipTime(pick.gameDate))}</text>

  <!-- Player FIRST NAME — smaller, sits over the giant last name -->
  <text x="60" y="${FIRST_NAME_Y}" font-size="56" font-weight="700" fill="${TEXT_DIM}" letter-spacing="6" filter="url(#distress)">${esc(firstName)}</text>

  <!-- Player LAST NAME — distressed silver, dominant poster element -->
  ${lastName
    ? `<text x="60" y="${LAST_NAME_Y}" font-size="${lastNameFontSize}" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="-4" filter="url(#distress)">${esc(lastName)}</text>`
    : ""}

  <!-- Distressed underline accent under the name in team color -->
  <rect x="60" y="${LAST_NAME_Y + 18}" width="220" height="8" fill="${team.primary}" filter="url(#distress)"/>

  <!-- Pick line — "OVER 24.5" / "POINTS" in green or red -->
  <text x="60" y="${PICK_Y}" font-size="${pickFontSize}" font-weight="900" fill="${sideColor}" letter-spacing="-3" filter="url(#distress)">${esc(pickLine1)}</text>
  <text x="60" y="${PICK_Y + pickLineHeight}" font-size="${pickFontSize}" font-weight="900" fill="${sideColor}" letter-spacing="-3" filter="url(#distress)">${esc(pickLine2)}</text>

  <!-- Slim bottom stat strip. Diagonal-grunge bg, four big numbers:
       LINE / MODEL / L-N AVG / EDGE. No bar chart in the image, the data
       receipts live in the tweet text. -->
  <g transform="translate(60, ${STRIP_Y})">
    <rect x="0" y="0" width="960" height="92" fill="url(#grungeStripes)" rx="6"/>
    <rect x="0" y="0" width="960" height="92" fill="${BG_DEEP}" opacity="0.65" rx="6"/>
    <rect x="0" y="0" width="6" height="92" fill="${team.primary}"/>

    <text x="30" y="32" font-size="14" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">LINE</text>
    <text x="30" y="74" font-size="36" font-weight="900" fill="${TEXT_WHITE}">${pick.bookLine.toFixed(1)}</text>

    <text x="280" y="32" font-size="14" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">MODEL</text>
    <text x="280" y="74" font-size="36" font-weight="900" fill="${TEXT_WHITE}">${pick.modelMid.toFixed(1)}</text>

    <text x="500" y="32" font-size="14" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">L${pick.recentGames.length || 0} AVG</text>
    <text x="500" y="74" font-size="36" font-weight="900" fill="${TEXT_WHITE}">${recentAvg.toFixed(1)}</text>

    <text x="740" y="32" font-size="14" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">EDGE</text>
    <text x="740" y="74" font-size="36" font-weight="900" fill="${sideColor}">${pick.edge >= 0 ? "+" : ""}${pick.edge.toFixed(1)}</text>
  </g>

  <!-- Footer: PropEdge wordmark or fallback -->
  ${WORDMARK_DATA_URL
    ? `<image href="${esc(WORDMARK_DATA_URL)}" x="${WIDTH / 2 - 120}" y="1310" width="240" height="40" preserveAspectRatio="xMidYMid meet"/>`
    : LOGO_DATA_URL
      ? `<image href="${esc(LOGO_DATA_URL)}" x="${WIDTH / 2 - 30}" y="1300" width="60" height="40" preserveAspectRatio="xMidYMid meet"/>`
      : `<text x="${WIDTH / 2}" y="1335" font-size="28" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="6" text-anchor="middle">PROPEDGE</text>`}
</svg>`;
}

// Headshot fetcher — re-implemented locally instead of importing
// cardRenderer's helper, so this renderer is self-contained. In-memory
// cache means repeated renders for the same player (admin preview +
// scheduled fire) don't re-fetch from NBA CDN.
const headshotCache = new Map<string, string>();
async function fetchHeadshotDataUrl(url: string): Promise<string | null> {
  const cached = headshotCache.get(url);
  if (cached) return cached;
  try {
    const res = await fetchWithTimeout(url, { method: "GET", timeoutMs: 6000 });
    if (!res.ok) return null;
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    const dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
    headshotCache.set(url, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

const teamLogoCache = new Map<string, string>();
async function fetchTeamLogoDataUrl(teamAbbr: string | undefined): Promise<string | null> {
  if (!teamAbbr) return null;
  const slug = teamAbbr.toLowerCase();
  const cached = teamLogoCache.get(slug);
  if (cached) return cached;
  const url = `https://a.espncdn.com/i/teamlogos/nba/500/scoreboard/${slug}.png`;
  try {
    const res = await fetchWithTimeout(url, { method: "GET", timeoutMs: 5000 });
    if (!res.ok) return null;
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    const dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
    teamLogoCache.set(slug, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function initials(name: string): string {
  const parts = name.split(" ").filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatTipTime(date: Date): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/Chicago",
      hour12: true,
    }).format(date) + " CT";
  } catch {
    return "";
  }
}
