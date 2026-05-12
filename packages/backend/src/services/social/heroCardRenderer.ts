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

  // Player image resolution chain:
  //   1. Hand-curated action photo at assets/players/{slug}.png
  //      (full-body, in-game; replaces the NBA-CDN headshot. Drop one
  //      in to upgrade a player's card from headshot to action shot.)
  //   2. NBA CDN headshot at 1040x760 (the rest of the app's default;
  //      head-and-chest only, not ideal but always available).
  const localPlayerImage = loadLocalPlayerImage(pick.player);
  const headshotUrl = pick.player.headshotUrl?.replace(/260x190/, "1040x760") ?? null;
  const [headshotDataUrl, teamLogoDataUrl] = await Promise.all([
    localPlayerImage
      ? Promise.resolve(localPlayerImage)
      : headshotUrl
        ? fetchHeadshotDataUrl(headshotUrl)
        : Promise.resolve(null),
    fetchTeamLogoDataUrl(pick.player.teamAbbr),
  ]);
  const playerImageIsAction = localPlayerImage !== null;

  const svg = buildHeroSvg(pick, headshotDataUrl, teamLogoDataUrl, playerImageIsAction);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG_DARK,
    font: RESVG_FONT_CONFIG,
  });
  return Buffer.from(resvg.render().asPng());
}

// Looks up a hand-curated action photo for this player at
// assets/players/{playerSlug}.png. Slug = first-name-last-name lowercased,
// non-alphanumerics → hyphens (so "Shai Gilgeous-Alexander" → "shai-gilgeous-alexander").
// Returns null when no asset exists — the caller falls through to the NBA CDN headshot.
// In-memory cache: re-render same player without re-reading disk.
const localPlayerImageCache = new Map<string, string | null>();
function loadLocalPlayerImage(player: { id: string; name: string }): string | null {
  const slug = playerSlug(player.name);
  if (localPlayerImageCache.has(slug)) return localPlayerImageCache.get(slug) ?? null;
  const candidates = [
    path.join(__dirname, "assets", "players", `${slug}.png`),
    path.join(__dirname, "assets", "players", `${slug}.jpg`),
    path.join(__dirname, "assets", "players", `${player.id}.png`),
    path.join(__dirname, "assets", "players", `${player.id}.jpg`),
  ];
  for (const p of candidates) {
    try {
      const buf = readFileSync(p);
      const ext = p.endsWith(".jpg") ? "jpeg" : "png";
      const dataUrl = `data:image/${ext};base64,${buf.toString("base64")}`;
      localPlayerImageCache.set(slug, dataUrl);
      return dataUrl;
    } catch {
      // try next candidate
    }
  }
  localPlayerImageCache.set(slug, null);
  return null;
}

function playerSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildHeroSvg(
  pick: SelectedPick,
  headshotDataUrl: string | null,
  teamLogoDataUrl: string | null,
  playerImageIsAction: boolean,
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

  // v5 layout (user feedback "image left big, chart right, logo bigger"):
  //
  //   Top:    BIG PropEdge wordmark banner (~140px tall, full width)
  //   Left:   player image fills ~620px wide × ~900px tall, anchored
  //           to the left edge. Body extends past the bottom canvas
  //           edge for the poster bleed effect when an action-photo
  //           asset is present.
  //   Right:  vertical info column — player name (top), pick line,
  //           and the stat panel + last-N chart stacked.
  //
  // When the player image is an action photo (from assets/players/),
  // we let it fill the box and don't apply the team-color overlay
  // (those photos are already in-game). Headshots get the dramatization.
  const HEAD_BOX_X = 0;
  const HEAD_BOX_Y = playerImageIsAction ? 160 : 200;
  const HEAD_BOX_W = playerImageIsAction ? 660 : 620;
  const HEAD_BOX_H = playerImageIsAction ? 1190 : 1000;
  const HEAD_CENTER_X = HEAD_BOX_X + HEAD_BOX_W / 2;
  const HEAD_CENTER_Y = HEAD_BOX_Y + HEAD_BOX_H / 2;
  // Right-column info layout. Everything name + pick line + chart lives
  // in this column.
  const COL_R_X = 680;
  const COL_R_W = WIDTH - COL_R_X - 40; // 360px wide

  // Image element. Action photos (assets/players/) get a softer
  // treatment — just a drop shadow — since they're already in-game and
  // dramatic. NBA-CDN headshots get the saturate+contrast crank +
  // team-color rim halo to lift them out of headshot territory.
  const headshotEl = headshotDataUrl
    ? playerImageIsAction
      ? `
        <!-- Subtle backing wash for image edges -->
        <rect x="${HEAD_BOX_X}" y="${HEAD_BOX_Y}" width="${HEAD_BOX_W}" height="${HEAD_BOX_H}" fill="${team.primary}" opacity="0.05"/>
        <!-- Full action photo, fills the box left-aligned, bleeds bottom -->
        <image href="${esc(headshotDataUrl)}" x="${HEAD_BOX_X}" y="${HEAD_BOX_Y}" width="${HEAD_BOX_W}" height="${HEAD_BOX_H}" preserveAspectRatio="xMidYMid slice"/>
        `
      : `
        <!-- Rim-light halo behind the headshot -->
        <ellipse cx="${HEAD_CENTER_X}" cy="${HEAD_BOX_Y + 320}" rx="320" ry="340" fill="${team.primary}" opacity="0.55" filter="url(#rimGlow)"/>
        <!-- Headshot with dramatization filter -->
        <image href="${esc(headshotDataUrl)}" x="${HEAD_BOX_X}" y="${HEAD_BOX_Y}" width="${HEAD_BOX_W}" height="${HEAD_BOX_H}" preserveAspectRatio="xMidYMin slice" filter="url(#headshotDramatize)"/>
        <!-- Team-color tint overlay -->
        <rect x="${HEAD_BOX_X}" y="${HEAD_BOX_Y}" width="${HEAD_BOX_W}" height="${HEAD_BOX_H}" fill="${team.primary}" opacity="0.10" style="mix-blend-mode:overlay"/>
        `
    : `<g><circle cx="${HEAD_CENTER_X}" cy="${HEAD_BOX_Y + 260}" r="220" fill="${BG_DEEP}" stroke="${team.primary}" stroke-width="6"/><text x="${HEAD_CENTER_X}" y="${HEAD_BOX_Y + 300}" font-size="180" font-weight="900" fill="${TEXT_DIM}" text-anchor="middle">${esc(initials(pick.player.name))}</text></g>`;

  const teamLogoEl = teamLogoDataUrl
    ? `<image href="${esc(teamLogoDataUrl)}" x="60" y="60" width="80" height="80" preserveAspectRatio="xMidYMid meet" opacity="0.95"/>`
    : "";

  // Player name + pick line live in the RIGHT column (image takes left).
  // Auto-shrink last name font to fit the 360px column WITHOUT distress
  // displacement pushing the rightmost glyph off-canvas. Conservative
  // divisor (640) so 18-char names like "GILGEOUS-ALEXANDER" land at
  // ~36px and stay within column bounds even with the displacement
  // filter adding 4px of jitter per edge.
  const RIGHT_LAST_NAME_FS = lastName
    ? Math.max(36, Math.min(88, Math.floor(640 / Math.max(lastName.length, 6))))
    : 88;
  const FIRST_NAME_Y = 220;
  const LAST_NAME_Y = FIRST_NAME_Y + 48;
  const RIGHT_PICK_Y = LAST_NAME_Y + RIGHT_LAST_NAME_FS + 60;
  const RIGHT_PICK_FS = 64;

  // Stat panel — sits in the RIGHT column below the pick line.
  // Contains LINE/MODEL/AVG/EDGE 2x2 grid + last-N chart underneath.
  const PANEL_X = COL_R_X;
  const PANEL_Y = 720;
  const PANEL_W = COL_R_W;
  const PANEL_H = 540;
  const CHART_GAMES = pick.recentGames.slice(0, 7).reverse(); // oldest → newest
  const CHART_X = PANEL_X + 18;
  const CHART_Y = PANEL_Y + 250;
  const CHART_W = PANEL_W - 36;
  const CHART_H = 270;
  const chartSvg = buildLastNChart(CHART_GAMES, pick.bookLine, pick.side, sideColor, CHART_X, CHART_Y, CHART_W, CHART_H, team);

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
    <!-- Horizontal fade from the right edge of the player image into
         the dark canvas, so the right column reads cleanly. -->
    <linearGradient id="leftEdgeFade" x1="0" y1="0" x2="1" y2="0">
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

    <!-- v3 headshot dramatization. Layered: saturation crank +
         contrast bump via color matrix, then a long soft drop shadow,
         then an inner rim-light pulled from the alpha. The cumulative
         effect lifts a flat NBA-CDN headshot into "movie poster lit"
         territory without needing a different image source. -->
    <filter id="headshotDramatize" x="-15%" y="-15%" width="130%" height="130%">
      <!-- Saturate + contrast bump so the jersey reads -->
      <feColorMatrix type="matrix" in="SourceGraphic" result="punched" values="
        1.15 0    0    0    -0.05
        0    1.15 0    0    -0.05
        0    0    1.15 0    -0.05
        0    0    0    1    0"/>
      <!-- Long soft drop shadow -->
      <feGaussianBlur in="SourceAlpha" stdDeviation="18" result="shadowBlur"/>
      <feOffset in="shadowBlur" dx="0" dy="22" result="shadowOffset"/>
      <feComponentTransfer in="shadowOffset" result="shadowFaded"><feFuncA type="linear" slope="0.6"/></feComponentTransfer>
      <feMerge>
        <feMergeNode in="shadowFaded"/>
        <feMergeNode in="punched"/>
      </feMerge>
    </filter>

    <!-- Rim-light halo: soft team-color glow that sits BEHIND the
         headshot. Big stdDev so the bloom is wide and feels like a
         stage spotlight rather than a hard ring. -->
    <filter id="rimGlow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="55"/>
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

  <!-- BIG PropEdge masthead across the TOP. User flagged the prior
       corner logo as "so small that no one is going to notice it" —
       this version is the brand banner: 160px tall black band, BIG
       typographic PROPEDGE rendered at 76px so it dominates regardless
       of which PNG asset is loaded. The logo PNG sits to the LEFT of
       the wordmark when available; the bar-chart icon makes the brand
       feel like an analytics product. -->
  <rect x="0" y="0" width="${WIDTH}" height="160" fill="#000000" opacity="0.78"/>
  <rect x="0" y="0" width="${WIDTH}" height="6" fill="${team.primary}"/>
  ${LOGO_DATA_URL
    ? `<image href="${esc(LOGO_DATA_URL)}" x="${WIDTH / 2 - 230}" y="32" width="96" height="96" preserveAspectRatio="xMidYMid meet"/>`
    : ""}
  <text x="${WIDTH / 2 + (LOGO_DATA_URL ? 40 : 0)}" y="108" font-size="76" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="6" text-anchor="middle">PROPEDGE</text>

  <!-- Team-color band under the masthead -->
  <rect x="0" y="160" width="${WIDTH}" height="4" fill="${team.primary}" opacity="0.9"/>

  <!-- Player image fills the LEFT side, full canvas height. Bleeds past
       bottom for the poster effect when an action photo asset is present. -->
  ${headshotEl}

  <!-- Soft right-edge fade on the image so the right column reads
       cleanly even when the player image bleeds wider than expected. -->
  <rect x="${HEAD_BOX_X + HEAD_BOX_W - 40}" y="${HEAD_BOX_Y}" width="80" height="${HEAD_BOX_H}" fill="url(#leftEdgeFade)"/>

  <!-- Team logo (top-left of image area, tucked above the photo) -->
  ${teamLogoDataUrl ? `<image href="${esc(teamLogoDataUrl)}" x="30" y="160" width="64" height="64" preserveAspectRatio="xMidYMid meet" opacity="0.9"/>` : ""}

  <!-- Matchup + tip time (right column header) -->
  <text x="${COL_R_X}" y="190" font-size="22" font-weight="700" fill="${TEXT_DIM}" letter-spacing="4">${esc(pick.matchup.toUpperCase())}</text>
  <text x="${COL_R_X}" y="216" font-size="14" font-weight="500" fill="${TEXT_VERY_DIM}" letter-spacing="3">${esc(formatTipTime(pick.gameDate))}</text>

  <!-- Player FIRST NAME (right column) -->
  <text x="${COL_R_X}" y="${FIRST_NAME_Y + 50}" font-size="32" font-weight="700" fill="${TEXT_DIM}" letter-spacing="5" filter="url(#distress)">${esc(firstName)}</text>

  <!-- Player LAST NAME — dominant element in the right column -->
  ${lastName
    ? `<text x="${COL_R_X}" y="${LAST_NAME_Y + RIGHT_LAST_NAME_FS}" font-size="${RIGHT_LAST_NAME_FS}" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="-2" filter="url(#distress)">${esc(lastName)}</text>`
    : ""}

  <!-- Team-color underline accent under the name -->
  <rect x="${COL_R_X}" y="${LAST_NAME_Y + RIGHT_LAST_NAME_FS + 14}" width="120" height="6" fill="${team.primary}"/>

  <!-- Pick line — "OVER 24.5 / PTS" in the right column, color-coded -->
  <text x="${COL_R_X}" y="${RIGHT_PICK_Y}" font-size="${RIGHT_PICK_FS}" font-weight="900" fill="${sideColor}" letter-spacing="-2" filter="url(#distress)">${esc(pickLine1)}</text>
  <text x="${COL_R_X}" y="${RIGHT_PICK_Y + RIGHT_PICK_FS * 0.92}" font-size="${RIGHT_PICK_FS * 0.7}" font-weight="900" fill="${sideColor}" letter-spacing="3">${esc(pickLine2)}</text>

  <!-- Stat panel (right column lower half) -->
  <g>
    <!-- Panel bg with team-color left stripe -->
    <rect x="${PANEL_X}" y="${PANEL_Y}" width="${PANEL_W}" height="${PANEL_H}" rx="14" fill="#04060c" opacity="0.92"/>
    <rect x="${PANEL_X}" y="${PANEL_Y}" width="8" height="${PANEL_H}" fill="${team.primary}"/>

    <!-- LINE / MODEL / AVG / EDGE — 2x2 grid (column is too narrow for one row) -->
    <text x="${PANEL_X + 24}" y="${PANEL_Y + 38}" font-size="11" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">LINE</text>
    <text x="${PANEL_X + 24}" y="${PANEL_Y + 78}" font-size="32" font-weight="900" fill="${TEXT_WHITE}">${pick.bookLine.toFixed(1)}</text>

    <text x="${PANEL_X + 200}" y="${PANEL_Y + 38}" font-size="11" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">MODEL</text>
    <text x="${PANEL_X + 200}" y="${PANEL_Y + 78}" font-size="32" font-weight="900" fill="${TEXT_WHITE}">${pick.modelMid.toFixed(1)}</text>

    <text x="${PANEL_X + 24}" y="${PANEL_Y + 130}" font-size="11" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">L${pick.recentGames.length || 0} AVG</text>
    <text x="${PANEL_X + 24}" y="${PANEL_Y + 170}" font-size="32" font-weight="900" fill="${TEXT_WHITE}">${recentAvg.toFixed(1)}</text>

    <text x="${PANEL_X + 200}" y="${PANEL_Y + 130}" font-size="11" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">EDGE</text>
    <text x="${PANEL_X + 200}" y="${PANEL_Y + 170}" font-size="32" font-weight="900" fill="${sideColor}">${pick.edge >= 0 ? "+" : ""}${pick.edge.toFixed(1)}</text>

    <!-- Divider above chart -->
    <line x1="${PANEL_X + 18}" y1="${PANEL_Y + 210}" x2="${PANEL_X + PANEL_W - 18}" y2="${PANEL_Y + 210}" stroke="${team.primary}" stroke-width="1" opacity="0.4"/>
  </g>

  <!-- Last-N bar chart inside the right panel. -->
  ${chartSvg}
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

// Last-N-games visual receipt. Renders bars for each recent game
// colored by whether the pick would have won (cleared the line in our
// direction). Dashed horizontal at the book line for direct visual
// comparison. Sits tight at the bottom of the card — small, doesn't
// pull focus from the headshot + typography.
function buildLastNChart(
  games: Array<{ value: number; label: string }>,
  bookLine: number,
  side: "over" | "under",
  sideColor: string,
  x: number,
  y: number,
  w: number,
  h: number,
  team: { primary: string; secondary: string },
): string {
  if (games.length === 0) {
    return `<text x="${x + w / 2}" y="${y + h / 2}" font-size="16" font-weight="600" fill="#6c7691" text-anchor="middle" letter-spacing="3">NO RECENT LOG DATA</text>`;
  }
  // Y scale: tallest bar = max(values, bookLine) * 1.18 so the highest
  // game and the line both have visual headroom.
  const maxVal = Math.max(...games.map((g) => g.value), bookLine) * 1.18;
  if (maxVal <= 0) return "";
  // Inner padding so the bars and the line don't kiss the edges.
  const padL = 20;
  const padR = 20;
  const padT = 6;
  const padB = 14;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const slotW = innerW / games.length;
  const barW = Math.max(20, slotW * 0.62);
  const lineY = y + padT + innerH - (bookLine / maxVal) * innerH;

  let bars = "";
  for (let i = 0; i < games.length; i++) {
    const g = games[i];
    const slotCenter = x + padL + slotW * (i + 0.5);
    const bx = slotCenter - barW / 2;
    const bh = Math.max(2, (g.value / maxVal) * innerH);
    const by = y + padT + innerH - bh;
    // Pick winner = (side=over AND value > line) OR (side=under AND value < line).
    const win = (side === "over" && g.value > bookLine) || (side === "under" && g.value < bookLine);
    const fill = win ? "#22e08a" : "#ff5050";
    bars += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${fill}" opacity="0.92"/>`;
    // Tiny value label above each bar so the chart reads as receipts
    // not just colored blocks.
    bars += `<text x="${slotCenter.toFixed(1)}" y="${(by - 4).toFixed(1)}" font-size="13" font-weight="700" fill="#f4f6fb" text-anchor="middle">${Math.round(g.value)}</text>`;
  }

  return `
    <g>
      <!-- No own bg panel — the parent stat panel provides it. -->
      <text x="${x}" y="${y - 4}" font-size="11" font-weight="700" fill="#aab1c5" letter-spacing="3">LAST ${games.length}</text>
      <!-- Book line, dashed, full chart width. Strongest visual receipt -->
      <line x1="${x + padL}" y1="${lineY.toFixed(1)}" x2="${x + w - padR - 24}" y2="${lineY.toFixed(1)}" stroke="${sideColor}" stroke-width="2" stroke-dasharray="7 5" opacity="0.95"/>
      <text x="${x + w - padR - 20}" y="${(lineY + 4).toFixed(1)}" font-size="12" font-weight="900" fill="${sideColor}">${bookLine.toFixed(1)}</text>
      ${bars}
    </g>`;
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
