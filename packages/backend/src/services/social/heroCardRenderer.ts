// Hero-poster pick card renderer. 1080x1350 portrait. PropKitchen-style.
//
// Visual brief (locked May 2026): single pick rendered like a movie poster
// or fight-card promo. Player name in distressed silver as the dominant
// element, pick line in big team-accent green/red, a LARGE headshot that
// fills the lower-right canvas (not a small circular avatar), dramatic
// lightning streaks layered behind, team-color radial spotlight, slim
// bottom stat strip, Hoop Sniper wordmark footer. Analysis lives in the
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
    const buf = readFileSync(path.join(__dirname, "assets", "hoopsniper-wordmark.png"));
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[heroCardRenderer] hoopsniper-wordmark.png missing:", (err as Error).message);
    return "";
  }
})();

const LOGO_DATA_URL: string = (() => {
  try {
    const buf = readFileSync(path.join(__dirname, "assets", "hoopsniper-logo.png"));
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
  // v8: matches PropKitchen LeBron reference. Player on RIGHT, typography
  // on LEFT, stat panel bottom-left, mascot bottom-right. Pick size 130
  // so it fits inside the 480px left column without overflowing into the
  // player image area on the right.
  const pickFontSize = 130;
  const pickLineHeight = pickFontSize * 0.85;

  // Recent log average (used in slim bottom strip — model vs line vs recent).
  const recentAvg = pick.recentGames.length > 0
    ? pick.recentGames.reduce((s, g) => s + g.value, 0) / pick.recentGames.length
    : pick.modelMid;

  // v8 layout — PropKitchen LeBron reference, literal:
  //   Player image: RIGHT half (full canvas height, bleeds bottom).
  //   Typography:   LEFT half top — first name, then HUGE last name,
  //                 then HUGE pick line, then "POINTS".
  //   Team logo:    LEFT center (circular badge, just below pick text).
  //   Stat panel:   BOTTOM-LEFT corner (~470x460 — avatar header +
  //                 LINE/ODDS/AVG row + bar chart + active filters).
  //   Mascot:       BOTTOM-RIGHT corner (Hoop Sniper logo + wordmark).
  //   Lightning:    BEHIND the player's head/shoulders on the right.
  const HEAD_BOX_X = 540;
  const HEAD_BOX_Y = 0;
  const HEAD_BOX_W = 540;
  const HEAD_BOX_H = HEIGHT;
  const HEAD_CENTER_X = HEAD_BOX_X + HEAD_BOX_W / 2;
  const HEAD_CENTER_Y = HEAD_BOX_Y + HEAD_BOX_H / 2;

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

  // Left-column typography. Auto-scaled so long names fit inside the
  // LEFT half (~480px wide) without crashing into the player image.
  // 18-char "GILGEOUS-ALEXANDER" must fit — that drives the min font.
  const LEFT_LAST_NAME_FS = lastName
    ? Math.max(44, Math.min(110, Math.floor(800 / Math.max(lastName.length, 6))))
    : 110;
  const FIRST_NAME_FS = Math.max(32, Math.min(48, Math.floor(LEFT_LAST_NAME_FS * 0.4)));
  // Explicit baseline Y positions to prevent typography overlap. Each
  // text element's BASELINE (where SVG positions text by default) is
  // separated by enough margin to fit the font size plus descent.
  const FIRST_NAME_Y = 100;
  const LAST_NAME_Y = FIRST_NAME_Y + 90;
  const PICK1_Y = LAST_NAME_Y + 200;
  const PICK2_Y = PICK1_Y + 130;

  // Stat panel — BOTTOM-LEFT corner per reference.
  const PANEL_X = 50;
  const PANEL_Y = 850;
  const PANEL_W = 470;
  const PANEL_H = 460;
  const CHART_GAMES = pick.recentGames.slice(0, 7).reverse(); // oldest → newest
  const CHART_X = PANEL_X + 24;
  const CHART_Y = PANEL_Y + 200;
  const CHART_W = PANEL_W - 48;
  const CHART_H = 220;
  const chartSvg = buildLastNChart(CHART_GAMES, pick.bookLine, pick.side, sideColor, CHART_X, CHART_Y, CHART_W, CHART_H, team);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT_FAMILY}">
  <defs>
    <!-- Background gradient: deep navy with a SUBTLE team-color wash
         behind the player area only. v7 design-review feedback:
         previous 0.55 opacity primary at the gradient center was
         making the right column background muddy. Now caps at 0.30
         and is anchored center-LEFT (35%) so it sits behind the
         player photo, not under the right column. -->
    <radialGradient id="teamGlow" cx="35%" cy="50%" r="70%">
      <stop offset="0%" stop-color="${team.primary}" stop-opacity="0.30"/>
      <stop offset="50%" stop-color="${team.primary}" stop-opacity="0.08"/>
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
    <!-- Horizontal fade for the LEFT edge of the player image (the
         seam where the photo meets the typography area). Goes from
         OPAQUE dark at x=0 to TRANSPARENT at x=1, so when overlaid
         on the player image's left strip, the photo dissolves into
         the dark canvas instead of cutting hard. -->
    <linearGradient id="playerLeftFade" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${BG_DARK}" stop-opacity="1"/>
      <stop offset="60%" stop-color="${BG_DARK}" stop-opacity="0.55"/>
      <stop offset="100%" stop-color="${BG_DARK}" stop-opacity="0"/>
    </linearGradient>

    <!-- Distress filter for poster typography. v6: scale lowered from
         3.5 to 1.8 so the silver letters get a TASTEFUL silkscreen
         edge instead of looking like they're vibrating. Subtler = more
         premium, like the PropKitchen reference. -->
    <filter id="distress" x="-2%" y="-2%" width="104%" height="104%">
      <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="9" result="noise"/>
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="1.8"/>
    </filter>

    <!-- Chrome silver gradient — v8.2: softer middle-band so letters
         remain readable. Previous version had near-black at 50-55%
         which broke "G" → "C" visual at distance. -->
    <linearGradient id="chromeSilver" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="35%" stop-color="#e2e5ec"/>
      <stop offset="50%" stop-color="#8a8e98"/>
      <stop offset="55%" stop-color="#6a6e78"/>
      <stop offset="62%" stop-color="#a5a9b3"/>
      <stop offset="85%" stop-color="#f0f2f7"/>
      <stop offset="100%" stop-color="#c4c8d1"/>
    </linearGradient>

    <!-- Chrome green gradient — same dramatic 7-stop curve as silver -->
    <linearGradient id="chromeGreenOver" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#d4ffe6"/>
      <stop offset="25%" stop-color="#5cf5a8"/>
      <stop offset="50%" stop-color="#066a32"/>
      <stop offset="55%" stop-color="#033d1d"/>
      <stop offset="62%" stop-color="#28d684"/>
      <stop offset="85%" stop-color="#a5ffce"/>
      <stop offset="100%" stop-color="#0f6b3a"/>
    </linearGradient>

    <!-- Chrome red gradient — same 7-stop curve for UNDER picks -->
    <linearGradient id="chromeRedUnder" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffd4d4"/>
      <stop offset="25%" stop-color="#ff7a7a"/>
      <stop offset="50%" stop-color="#5a0a0a"/>
      <stop offset="55%" stop-color="#3a0505"/>
      <stop offset="62%" stop-color="#ff4848"/>
      <stop offset="85%" stop-color="#ffb0b0"/>
      <stop offset="100%" stop-color="#7a1818"/>
    </linearGradient>

    <!-- Inner shadow filter for the chrome typography. Creates the
         "carved" 3D effect — letters look like polished metal sitting
         on the canvas rather than flat colored text. -->
    <filter id="chromeShadow" x="-5%" y="-5%" width="110%" height="115%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="3" result="blur"/>
      <feOffset in="blur" dx="0" dy="6" result="off"/>
      <feComponentTransfer in="off" result="shadow"><feFuncA type="linear" slope="0.7"/></feComponentTransfer>
      <feMerge>
        <feMergeNode in="shadow"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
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

  <!-- DRAMATIC lightning — strictly RIGHT half (x > 540), so it sits
       behind/around the player image and never crosses into the left
       typography. The body of the player occludes the bolts where
       they overlap; what bleeds out in the top corners and around the
       shoulders is the "energy" the reference has. -->
  <g filter="url(#boltGlow)">
    <polyline points="1060,20 1000,140 1060,260 990,380 1050,500" fill="none" stroke="${TEXT_WHITE}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.9"/>
    <polyline points="880,-10 920,140 870,260 940,360 880,500" fill="none" stroke="${team.secondary}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" opacity="0.85"/>
    <polyline points="720,40 760,180 700,320 780,440 720,580" fill="none" stroke="${TEXT_WHITE}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity="0.8"/>
    <polyline points="980,80 1020,240 960,380 1010,520" fill="none" stroke="${team.secondary}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity="0.7"/>
    <polyline points="800,200 840,340 790,480 850,620" fill="none" stroke="${TEXT_WHITE}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" opacity="0.6"/>
  </g>

  <!-- Arena spotlight cones from above, like stage lights pointing
       down toward the player. -->
  <g opacity="0.45">
    <ellipse cx="780" cy="0" rx="240" ry="260" fill="${TEXT_WHITE}" filter="url(#rimGlow)"/>
    <ellipse cx="980" cy="0" rx="180" ry="200" fill="${TEXT_WHITE}" filter="url(#rimGlow)"/>
  </g>

  <!-- Player image fills the RIGHT half (x>=540), full canvas height.
       Bleeds past the bottom for the poster effect. -->
  ${headshotEl}

  <!-- LEFT EDGE FADE — covers the seam where the player image meets
       the typography area. 220px wide overlay, opaque dark at x=540
       blending to transparent at x=760. Lets the photo dissolve into
       the dark canvas instead of cutting hard at the x=540 boundary. -->
  <rect x="${HEAD_BOX_X}" y="0" width="220" height="${HEIGHT}" fill="url(#playerLeftFade)"/>

  <!-- BOTTOM FADE on the lower portion of the player image — softens
       where the body bleeds past the canvas bottom so the mascot
       wordmark area has clean contrast. -->
  <rect x="${HEAD_BOX_X}" y="${HEIGHT - 280}" width="${HEAD_BOX_W}" height="280" fill="url(#bottomFade)"/>

  <!-- LEFT COLUMN TYPOGRAPHY — PropKitchen reference style:
       Player FIRST NAME small at top, then HUGE chrome-silver LAST NAME,
       then HUGE chrome-colored "OVER 21.5" pick line, then "POINTS". -->

  <!-- First name (small, dim, top-left) -->
  <text x="50" y="${FIRST_NAME_Y + FIRST_NAME_FS - 10}" font-size="${FIRST_NAME_FS}" font-weight="800" fill="${TEXT_DIM}" letter-spacing="4" filter="url(#distress)">${esc(firstName)}</text>

  <!-- LAST NAME — chrome silver gradient, dimensional, the dominant
       silver-foil element from the reference. -->
  ${lastName
    ? `<text x="50" y="${LAST_NAME_Y + LEFT_LAST_NAME_FS}" font-size="${LEFT_LAST_NAME_FS}" font-weight="900" fill="url(#chromeSilver)" stroke="#3a3d45" stroke-width="2" letter-spacing="-3" filter="url(#distress)">${esc(lastName)}</text>`
    : ""}

  <!-- Pick line 1 ("OVER 24.5") — chrome green/red gradient, HUGE -->
  <text x="50" y="${PICK1_Y}" font-size="${pickFontSize}" font-weight="900" fill="url(#${pick.side === "over" ? "chromeGreenOver" : "chromeRedUnder"})" stroke="${pick.side === "over" ? "#0a4d2a" : "#5a0a0a"}" stroke-width="2" letter-spacing="-4" filter="url(#distress)">${esc(pickLine1)}</text>

  <!-- Pick line 2 ("POINTS") — same gradient, smaller -->
  <text x="50" y="${PICK2_Y}" font-size="${Math.floor(pickFontSize * 0.55)}" font-weight="900" fill="url(#${pick.side === "over" ? "chromeGreenOver" : "chromeRedUnder"})" stroke="${pick.side === "over" ? "#0a4d2a" : "#5a0a0a"}" stroke-width="1.5" letter-spacing="2" filter="url(#distress)">${esc(pickLine2)}</text>

  <!-- Team logo CIRCULAR badge sitting between pick line and stat panel
       (mid-left), matching the Lakers logo placement in the reference. -->
  ${teamLogoDataUrl ? `
    <g transform="translate(380, 760)">
      <circle cx="0" cy="0" r="80" fill="#04060c" stroke="${team.primary}" stroke-width="4"/>
      <image href="${esc(teamLogoDataUrl)}" x="-65" y="-65" width="130" height="130" preserveAspectRatio="xMidYMid meet"/>
    </g>
  ` : ""}

  <!-- BOTTOM-LEFT STAT PANEL — PropKitchen reference style:
       black with team-color thin border, contains avatar + name +
       LINE/ODDS/AVG row + bar chart + active filters. -->
  <g>
    <rect x="${PANEL_X}" y="${PANEL_Y}" width="${PANEL_W}" height="${PANEL_H}" rx="18" fill="#04060c" stroke="${pick.side === "over" ? "#22e08a" : "#ff4d4d"}" stroke-width="2" opacity="0.97"/>

    <!-- LINE / ODDS / AVG row (top of panel) -->
    <text x="${PANEL_X + 28}" y="${PANEL_Y + 34}" font-size="13" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">LINE</text>
    <text x="${PANEL_X + 28}" y="${PANEL_Y + 68}" font-size="22" font-weight="900" fill="${sideColor}">○ ${pick.bookLine.toFixed(1)} ${pick.statLabel}</text>

    <text x="${PANEL_X + 240}" y="${PANEL_Y + 34}" font-size="13" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">MODEL</text>
    <text x="${PANEL_X + 240}" y="${PANEL_Y + 68}" font-size="22" font-weight="900" fill="${TEXT_WHITE}">${pick.modelMid.toFixed(1)}</text>

    <text x="${PANEL_X + 350}" y="${PANEL_Y + 34}" font-size="13" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">AVG</text>
    <text x="${PANEL_X + 350}" y="${PANEL_Y + 68}" font-size="22" font-weight="900" fill="${TEXT_WHITE}">${recentAvg.toFixed(1)}</text>

    <!-- Divider above chart -->
    <line x1="${PANEL_X + 24}" y1="${PANEL_Y + 95}" x2="${PANEL_X + PANEL_W - 24}" y2="${PANEL_Y + 95}" stroke="#1f2330" stroke-width="1"/>

    <!-- Active Filters row at the bottom of the panel -->
    <text x="${PANEL_X + 28}" y="${PANEL_Y + PANEL_H - 18}" font-size="12" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="2">${esc(pick.matchup.toUpperCase())} · ${esc(formatTipTime(pick.gameDate))}</text>
  </g>

  <!-- Last-N bar chart inside the stat panel. -->
  ${chartSvg}

  <!-- BOTTOM-RIGHT MASCOT/BRANDING — Hoop Sniper analogue to PK chef hat:
       circular badge with the bar-chart logo, "HOOP SNIPER" text below.
       Mirrors PropKitchen's bottom-right corner treatment. -->
  <g transform="translate(900, 1150)">
    <!-- Outer ring with team-color accent -->
    <circle cx="0" cy="0" r="90" fill="#04060c" stroke="${team.primary}" stroke-width="3"/>
    ${LOGO_DATA_URL ? `<image href="${esc(LOGO_DATA_URL)}" x="-70" y="-70" width="140" height="140" preserveAspectRatio="xMidYMid meet"/>` : ""}
    <!-- Wordmark below the circle -->
    <text x="0" y="125" font-size="20" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="3" text-anchor="middle">HOOP SNIPER</text>
  </g>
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
      <!-- Chart header: LAST 7 on left, "LINE 24.5" callout on right.
           Keeps numbers OFF the bars so the chart reads at a glance. -->
      <text x="${x}" y="${y - 4}" font-size="11" font-weight="700" fill="#aab1c5" letter-spacing="3">LAST ${games.length}</text>
      <text x="${x + w}" y="${y - 4}" font-size="11" font-weight="700" fill="${sideColor}" letter-spacing="3" text-anchor="end">LINE ${bookLine.toFixed(1)}</text>
      <!-- Book line, dashed, full chart width. No inline number — the
           value is in the header callout above so it can't crowd a bar. -->
      <line x1="${x + padL}" y1="${lineY.toFixed(1)}" x2="${x + w - padR}" y2="${lineY.toFixed(1)}" stroke="${sideColor}" stroke-width="2" stroke-dasharray="6 5" opacity="0.9"/>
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
