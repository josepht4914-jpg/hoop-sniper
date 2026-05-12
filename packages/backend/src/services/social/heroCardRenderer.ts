// Hero-poster pick card renderer. 1080×1350 portrait. PropKitchen-style.
//
// Visual brief (locked May 2026 — see propedge_hero_card_replaces_dashboard
// memory): single pick hugely featured, like a movie poster or fight-card
// promo. Player name in distressed silver, pick line in distressed green,
// huge headshot on the right, lightning-feel background, compact stat panel
// at the bottom, PropEdge wordmark footer. NO analysis text in the image —
// the tweet body / longFormAnalysis carries the receipts.
//
// Why replace cardRenderer.ts dashboard tile: the user explicitly called the
// existing card "bland and boring" and pointed to @PropKitchen's LeBron
// "OVER 21.5 POINTS" graphic as the target. The dashboard tile crammed
// factor chips + projection band + tier pill + footer into one image; the
// hero card strips that to (player + line + chart) and pushes analysis to
// the tweet text where it belongs.
//
// Implementation notes:
//   - Inter font is bundled via fontConfig.ts so Alpine Linux containers
//     have what they need (no text-glyph-dropping issue).
//   - Distressed/chrome typography uses an SVG <filter> with feTurbulence
//     + feDisplacementMap. Scale=2-3 gives a tasteful roughened edge; >5
//     gets cartoon-y, so the values here are intentionally light.
//   - Lightning background is a layered radial glow + noise filter +
//     scattered diagonal "bolts" rendered as thin stroked paths. V1 keeps
//     it impressionistic; V3 could replace with hand-authored lightning
//     PNGs overlaid at multiply-blend.
//   - Headshot uses NBA CDN's 1040×760 size (vs the 260×190 the rest of
//     the app uses) so the hero player image has actual presence.
//   - Team logo uses ESPN CDN (https://a.espncdn.com/i/teamlogos/nba/500/
//     scoreboard/{teamAbbr}.png) for stable, no-license-required logos.
//   - The cardRenderer.ts dashboard tile is now an orphan; left in place
//     for potential admin-preview use but no longer wired into the
//     dailyDigest pipeline.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { SelectedPick } from "./pickSelector";
import { RESVG_FONT_CONFIG, FONT_FAMILY } from "./fontConfig";
import { fetchWithTimeout } from "./httpUtils";

const WIDTH = 1080;
const HEIGHT = 1350;

// Brand palette
const BG_DARK = "#06080f";
const BG_MID = "#0f1426";
const BG_GLOW = "#1a1238";
const ACCENT_CYAN = "#22d3ee";
const ACCENT_VIOLET = "#7c5cff";
const ACCENT_GREEN = "#22e08a"; // brighter than the dashboard's #36c896
const ACCENT_RED = "#ff5050";
const TEXT_WHITE = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const TEXT_VERY_DIM = "#6c7691";
const PANEL_BG = "rgba(11, 14, 28, 0.85)";
const PANEL_BORDER = "#22d3ee";

// Wordmark PNG inlined as data URL — used as the brand mark at the
// bottom of the hero card. Reads from disk at module load so the SVG
// render is self-contained.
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
  // Lazy-load resvg + assets at call time. Same rationale as cardRenderer:
  // platform-specific binding can crash at import time so deferring
  // localizes the failure surface.
  const { Resvg } = await import("@resvg/resvg-js");

  // Headshot — upgrade NBA CDN size from 260x190 to 1040x760 for hero
  // presence. The replace() only matches the existing pattern so we
  // gracefully degrade for any URL that isn't NBA CDN.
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
  const sideLabel = pick.side === "over" ? "OVER" : "UNDER";
  const sideColor = pick.side === "over" ? ACCENT_GREEN : ACCENT_RED;
  const [firstName, ...lastParts] = pick.player.name.split(" ");
  const lastName = lastParts.join(" ");

  // Title wrap: split first + last name onto two lines for max poster
  // impact. Falls back to single line for one-word names.
  const titleLines = lastName ? [firstName.toUpperCase(), lastName.toUpperCase()] : [firstName.toUpperCase()];
  const titleFontSize = lastName ? 130 : 160;
  const titleLineHeight = titleFontSize * 0.95;

  // Pick line — "OVER 21.5" on one line, "POINTS" on the next. Big
  // green statement, same distress treatment as the name.
  const pickLine1 = `${sideLabel} ${pick.bookLine.toFixed(1)}`;
  const pickLine2 = pick.statLabel.toUpperCase();
  const pickFontSize = 100;
  const pickLineHeight = pickFontSize * 0.95;

  // Bar chart data — last 7 games for the hero panel. Limit to 7 so
  // each bar is wide enough to read.
  const chartGames = pick.recentGames.slice(0, 7).reverse();
  const chartSvg = buildHeroChart(chartGames, pick.bookLine, pick.statLabel);

  // Average of last-N for the stat panel header. If no recent games,
  // fall back to the model's central projection.
  const recentAvg = pick.recentGames.length > 0
    ? pick.recentGames.reduce((s, g) => s + g.value, 0) / pick.recentGames.length
    : pick.modelMid;

  // Title block Y positions. Lay out from the top down with margins
  // matching the PropKitchen reference's breathing room.
  const titleStartY = 220;
  const pickStartY = titleStartY + titleLines.length * titleLineHeight + 30;

  // Headshot box on the right. 480×480 area, circular crop, slightly
  // overlapping the title text to push the hero feel.
  const HEAD_CX = 800;
  const HEAD_CY = 380;
  const HEAD_R = 270;

  const headshotEl = headshotDataUrl
    ? `
      <defs>
        <clipPath id="heroHeadClip"><circle cx="${HEAD_CX}" cy="${HEAD_CY}" r="${HEAD_R - 8}"/></clipPath>
        <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${ACCENT_CYAN}"/>
          <stop offset="100%" stop-color="${ACCENT_VIOLET}"/>
        </linearGradient>
      </defs>
      <circle cx="${HEAD_CX}" cy="${HEAD_CY}" r="${HEAD_R}" fill="url(#ringGrad)" opacity="0.9"/>
      <circle cx="${HEAD_CX}" cy="${HEAD_CY}" r="${HEAD_R - 8}" fill="${BG_DARK}"/>
      <image href="${esc(headshotDataUrl)}" x="${HEAD_CX - HEAD_R + 8}" y="${HEAD_CY - HEAD_R + 8}" width="${(HEAD_R - 8) * 2}" height="${(HEAD_R - 8) * 2}" preserveAspectRatio="xMidYMid slice" clip-path="url(#heroHeadClip)"/>
    `
    : `
      <circle cx="${HEAD_CX}" cy="${HEAD_CY}" r="${HEAD_R}" fill="${BG_MID}" stroke="${ACCENT_CYAN}" stroke-width="4"/>
      <text x="${HEAD_CX}" y="${HEAD_CY + 30}" font-size="120" font-weight="900" fill="${TEXT_DIM}" text-anchor="middle">${esc(initials(pick.player.name))}</text>
    `;

  const teamLogoEl = teamLogoDataUrl
    ? `<image href="${esc(teamLogoDataUrl)}" x="60" y="630" width="110" height="110" preserveAspectRatio="xMidYMid meet"/>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT_FAMILY}">
  <defs>
    <radialGradient id="bgGlow" cx="50%" cy="35%" r="65%">
      <stop offset="0%" stop-color="${BG_GLOW}" stop-opacity="0.95"/>
      <stop offset="60%" stop-color="${BG_MID}" stop-opacity="0.7"/>
      <stop offset="100%" stop-color="${BG_DARK}" stop-opacity="1"/>
    </radialGradient>
    <linearGradient id="accentBar" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${ACCENT_CYAN}"/>
      <stop offset="50%" stop-color="${ACCENT_VIOLET}"/>
      <stop offset="100%" stop-color="${ACCENT_CYAN}"/>
    </linearGradient>
    <!-- Distressed typography filter. Roughens text edges via low-
         frequency turbulence + small displacement. Scale stays modest
         so the type stays readable. -->
    <filter id="distress" x="-2%" y="-2%" width="104%" height="104%">
      <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="7" result="noise"/>
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.5"/>
    </filter>
    <!-- Lightning/electric-field background filter. High-frequency
         noise + sharp color matrix yields scattered electric-feel
         streaks. Layered with the radial glow + diagonal stroke paths
         below for the full PropKitchen-style bg. -->
    <filter id="electric" x="0%" y="0%" width="100%" height="100%">
      <feTurbulence type="fractalNoise" baseFrequency="0.012 0.42" numOctaves="2" seed="5" result="t"/>
      <feColorMatrix in="t" values="0 0 0 0 0.6  0 0 0 0 0.35  0 0 0 0 0.95  0 0 0 1.4 -0.3"/>
    </filter>
    <!-- Outer glow for the lightning streaks. -->
    <filter id="streakGlow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="3"/>
      <feMerge>
        <feMergeNode/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
  </defs>

  <!-- Layer 1: deep navy base -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="${BG_DARK}"/>

  <!-- Layer 2: radial glow (upper-center spotlight) -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bgGlow)"/>

  <!-- Layer 3: electric noise field, masked to mostly upper-right
       (where the headshot lives, simulating the arena lights/lightning) -->
  <g opacity="0.45">
    <rect x="380" y="20" width="700" height="780" filter="url(#electric)"/>
  </g>

  <!-- Layer 4: scattered diagonal "lightning bolt" strokes. Thin
       cyan-violet strokes at various angles, with a glow filter. Five
       hand-placed paths gives the impressionistic energy without trying
       to be photorealistic. -->
  <g filter="url(#streakGlow)" opacity="0.7">
    <path d="M 540 -20 L 620 240 L 590 320 L 690 580" stroke="${ACCENT_VIOLET}" stroke-width="3" fill="none" stroke-linecap="round"/>
    <path d="M 880 60 L 820 220 L 880 360 L 800 540" stroke="${ACCENT_CYAN}" stroke-width="2.5" fill="none" stroke-linecap="round" opacity="0.8"/>
    <path d="M 1020 100 L 940 240 L 1000 380" stroke="${ACCENT_VIOLET}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.6"/>
    <path d="M 720 60 L 750 200 L 700 340 L 760 480" stroke="#ff7a3d" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.5"/>
    <path d="M 940 -10 L 900 160" stroke="${ACCENT_CYAN}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.7"/>
  </g>

  <!-- Top accent bar -->
  <rect width="${WIDTH}" height="8" fill="url(#accentBar)"/>

  <!-- Player headshot (sits BELOW the headlines z-order-wise so the
       title text can overlap the headshot edge for the poster feel). -->
  ${headshotEl}

  <!-- Player name title — distressed silver -->
  ${titleLines
    .map(
      (line, i) =>
        `<text x="60" y="${titleStartY + i * titleLineHeight}" font-size="${titleFontSize}" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="-4" filter="url(#distress)">${esc(line)}</text>`,
    )
    .join("\n  ")}

  <!-- Pick line — distressed green -->
  <text x="60" y="${pickStartY}" font-size="${pickFontSize}" font-weight="900" fill="${sideColor}" letter-spacing="-3" filter="url(#distress)">${esc(pickLine1)}</text>
  <text x="60" y="${pickStartY + pickLineHeight}" font-size="${pickFontSize}" font-weight="900" fill="${sideColor}" letter-spacing="-3" filter="url(#distress)">${esc(pickLine2)}</text>

  <!-- Team logo + matchup label -->
  ${teamLogoEl}
  <text x="${teamLogoDataUrl ? 190 : 60}" y="700" font-size="32" font-weight="700" fill="${TEXT_DIM}" letter-spacing="4">${esc(pick.matchup.toUpperCase())}</text>

  <!-- Stat panel (full width with margin) -->
  <g transform="translate(60, 770)">
    <rect width="960" height="420" rx="24" fill="${PANEL_BG}" stroke="${PANEL_BORDER}" stroke-width="2"/>
    <!-- Header row: small avatar + name + position -->
    ${headshotDataUrl
      ? `
        <defs>
          <clipPath id="miniHeadClip"><circle cx="60" cy="60" r="40"/></clipPath>
        </defs>
        <circle cx="60" cy="60" r="42" fill="${ACCENT_CYAN}"/>
        <image href="${esc(headshotDataUrl)}" x="20" y="20" width="80" height="80" preserveAspectRatio="xMidYMid slice" clip-path="url(#miniHeadClip)"/>
      `
      : `<circle cx="60" cy="60" r="42" fill="${BG_MID}"/>`}
    <text x="125" y="60" font-size="34" font-weight="800" fill="${TEXT_WHITE}">${esc(pick.player.name)}</text>
    <text x="125" y="92" font-size="22" font-weight="500" fill="${TEXT_DIM}">${esc(pick.player.teamAbbr)} · ${esc(pick.statLabel)}</text>

    <!-- LINE / AVG / EDGE row -->
    <text x="40" y="160" font-size="20" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">LINE</text>
    <text x="320" y="160" font-size="20" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">AVG (L${pick.recentGames.length || 0})</text>
    <text x="640" y="160" font-size="20" font-weight="700" fill="${TEXT_VERY_DIM}" letter-spacing="3">MODEL EDGE</text>
    <text x="40" y="200" font-size="40" font-weight="900" fill="${TEXT_WHITE}">${pick.bookLine.toFixed(1)} ${esc(pick.statLabel)}</text>
    <text x="320" y="200" font-size="40" font-weight="900" fill="${TEXT_WHITE}">${recentAvg.toFixed(1)}</text>
    <text x="640" y="200" font-size="40" font-weight="900" fill="${sideColor}">${pick.edge >= 0 ? "+" : ""}${pick.edge.toFixed(1)}</text>

    <!-- Bar chart -->
    ${chartSvg}
  </g>

  <!-- Footer: PropEdge wordmark -->
  ${WORDMARK_DATA_URL
    ? `<image href="${esc(WORDMARK_DATA_URL)}" x="${WIDTH / 2 - 110}" y="1210" width="220" height="120" preserveAspectRatio="xMidYMid meet"/>`
    : LOGO_DATA_URL
      ? `<image href="${esc(LOGO_DATA_URL)}" x="${WIDTH / 2 - 32}" y="1230" width="64" height="64" preserveAspectRatio="xMidYMid meet"/><text x="${WIDTH / 2 + 44}" y="1278" font-size="36" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="3">PROPEDGE</text>`
      : `<text x="${WIDTH / 2}" y="1280" font-size="42" font-weight="900" fill="${TEXT_WHITE}" letter-spacing="4" text-anchor="middle">PROPEDGE</text>`}
</svg>`;
}

// Hero stat panel chart — last N games (max 7) as bars, with the prop
// line drawn across. Bars colored by over/under vs the line.
function buildHeroChart(
  games: Array<{ value: number; label: string }>,
  bookLine: number,
  statLabel: string,
): string {
  if (games.length === 0) {
    return `<text x="480" y="320" font-size="22" fill="${TEXT_DIM}" text-anchor="middle">No recent log data</text>`;
  }
  // Chart region inside the stat panel (panel is 960 wide; we leave
  // 40px padding L/R and use the lower portion).
  const x0 = 40;
  const y0 = 240;
  const w = 880;
  const h = 130;

  const maxVal = Math.max(...games.map((g) => g.value), bookLine);
  const yMax = maxVal * 1.25;
  const headRoom = 24; // top label space
  const innerH = h - headRoom - 18; // bottom space for date labels
  const slotW = w / games.length;
  const barW = slotW - 18;

  let out = "";
  for (let i = 0; i < games.length; i++) {
    const g = games[i];
    const bh = (g.value / yMax) * innerH;
    const x = x0 + i * slotW + 9;
    const yTop = y0 + headRoom + (innerH - bh);
    const color = g.value >= bookLine ? ACCENT_GREEN : ACCENT_RED;
    out += `<rect x="${x}" y="${yTop}" width="${barW}" height="${bh}" rx="6" fill="${color}" opacity="0.95"/>`;
    out += `<text x="${x + barW / 2}" y="${yTop - 6}" font-size="22" font-weight="800" fill="${TEXT_WHITE}" text-anchor="middle">${g.value}</text>`;
    // Date label below (shortened — last 5 chars typically MM/DD).
    out += `<text x="${x + barW / 2}" y="${y0 + headRoom + innerH + 22}" font-size="16" font-weight="500" fill="${TEXT_VERY_DIM}" text-anchor="middle">${esc(g.label.slice(-5))}</text>`;
  }
  // Prop line — dashed white horizontal at bookLine height
  const lineY = y0 + headRoom + (innerH - (bookLine / yMax) * innerH);
  out += `<line x1="${x0}" y1="${lineY}" x2="${x0 + w}" y2="${lineY}" stroke="${TEXT_WHITE}" stroke-width="2" stroke-dasharray="8,5" opacity="0.7"/>`;
  out += `<text x="${x0 + w + 10}" y="${lineY + 6}" font-size="18" font-weight="700" fill="${TEXT_WHITE}">${bookLine.toFixed(1)}</text>`;
  void statLabel;
  return out;
}

// Headshot fetcher — re-implemented locally to keep this renderer
// self-contained instead of pulling cardRenderer's private helper.
// Caches in-memory per URL so repeated renders for the same player
// (admin previews + scheduled fires) don't re-fetch.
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
