// 9:16 vertical card renderer for Reels / Shorts / TikTok-style posts.
// Hand-built SVG → PNG via @resvg/resvg-js (same engine as cardRenderer.ts,
// different aspect ratio + layout).
//
// May 2026 redesign:
//   - Root SVG now declares `font-family="Inter, Arial, sans-serif"` so text
//     renders on Azure App Service Linux (the previous version omitted this,
//     resvg's no-font fallback silently dropped every <text>, and the
//     resulting frame was a blank dark-purple radial-glow — the "blank
//     purple screen" the admin saw in the preview email).
//   - Player headshot now loads from ESPN CDN (fetched + inlined as a
//     data: URL, same trick as cardRenderer's fetchHeadshotDataUrl). Hero
//     pick gets a real face on screen, not just text.
//   - Basketball court line silhouette in the lower-third gives an NBA
//     visual reference WITHOUT touching any copyrighted NBA video clips
//     (DMCA-safe; clips would risk a takedown on YouTube Shorts/IG Reels
//     within hours of going live).
//   - Headline copy is punchier: "TONIGHT'S MODEL EDGE" → big player name
//     → giant OVER/UNDER tile → why-the-edge one-liner. Reads as a
//     highlight-package title card, not a corporate dashboard.
//
// Why 1080×1920? Canonical short-form-video target — IG Reels, YouTube
// Shorts, TikTok, Threads video posts all accept or prefer this dimension.
//
// Output: PNG buffer. Caller (reelEncoder.ts) turns it into mp4 with the
// Ken-Burns zoom for the "video" effect. Single-frame source keeps the
// asset small and rendering deterministic.

import type { BestBet, BestGameBet } from "../bestBets/computeBestBets";
import { SITE_BEST_BETS_HOST_PATH } from "./brand";
import { RESVG_FONT_CONFIG } from "./fontConfig";

const WIDTH = 1080;
const HEIGHT = 1920;

const BG = "#0b0e16";
const BG_GRAD_END = "#1a2138";
const ACCENT = "#22d3ee";          // cyan — STRONG tier + brand pop
const ACCENT_SOFT = "#7c5cff";     // purple — MODERATE tier
const COURT_LINE = "#2a3658";      // dim slate — court silhouette
const TEXT = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const TEXT_VERY_DIM = "#6c7691";
const OVER_GREEN = "#36c896";
const UNDER_RED = "#ff6b6b";

// Cascaded font stack — Inter if it's installed (dev / our local box),
// Arial as a near-universal Linux fallback, sans-serif as the absolute
// last-resort generic. Resvg respects this just like a browser would.
const FONT_FAMILY = "Inter, 'Helvetica Neue', Arial, sans-serif";

const STAT_UNIT: Record<string, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

// Display name for the stat below the OVER/UNDER tile.
const STAT_VERB: Record<string, string> = {
  points: "points",
  rebounds: "rebounds",
  assists: "assists",
  threes: "threes made",
  pra: "PRA",
};

export interface ReelInput {
  hero: BestBet;
  // Optional supporting picks — stacked smaller below the hero callout.
  // Pass at most 2 for the 1080×1920 layout to stay uncluttered.
  supporting?: BestBet[];
  // Header date label (e.g. "MON · MAY 10").
  dateLabel: string;
}

export async function renderReelFrame(input: ReelInput): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  // Fetch the hero's headshot up front so the SVG can inline it as a
  // data: URL. Resvg can't fetch remote images mid-render — they have
  // to be embedded. Falls back to initials if the network fetch fails
  // (rare, but ESPN's CDN can 404 on retired players).
  const headshotDataUrl = input.hero.headshotUrl
    ? await fetchHeadshotDataUrl(input.hero.headshotUrl)
    : null;
  const svg = buildSvg(input, headshotDataUrl);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG,
    font: RESVG_FONT_CONFIG,
  });
  return resvg.render().asPng();
}

function buildSvg(input: ReelInput, headshotDataUrl: string | null): string {
  const { hero, supporting = [], dateLabel } = input;
  const sideColor = hero.side === "over" ? OVER_GREEN : UNDER_RED;
  const heroUnit = STAT_UNIT[hero.stat] ?? hero.stat.toUpperCase();
  const statVerb = STAT_VERB[hero.stat] ?? hero.stat;
  const edgeText = `${hero.edge >= 0 ? "+" : ""}${hero.edge.toFixed(1)}`;
  const tierColor =
    hero.strengthTier === "strong"
      ? ACCENT
      : hero.strengthTier === "moderate"
        ? ACCENT_SOFT
        : TEXT_DIM;

  // Headshot tile — top-right, circular crop with a tier-colored ring.
  // 220px diameter, positioned at x=780, y=200. Falls back to initials.
  const headshotEl = headshotDataUrl
    ? `
      <defs>
        <clipPath id="heroClip">
          <circle cx="890" cy="310" r="110"/>
        </clipPath>
      </defs>
      <circle cx="890" cy="310" r="118" fill="${tierColor}" opacity="0.85"/>
      <image href="${esc(headshotDataUrl)}" x="780" y="200" width="220" height="220" preserveAspectRatio="xMidYMid slice" clip-path="url(#heroClip)"/>
    `
    : `
      <circle cx="890" cy="310" r="110" fill="#1a2138" stroke="${tierColor}" stroke-width="6"/>
      <text x="890" y="340" font-size="80" font-weight="900" fill="${TEXT_DIM}" text-anchor="middle">${esc(initials(hero.playerName))}</text>
    `;

  // Supporting picks — small stacked rows. Capped at 2 to keep the
  // composition from getting busy. Each row is 110px tall, 960px wide.
  const supportSvg = supporting
    .slice(0, 2)
    .map((p, i) => {
      const y = 1420 + i * 130;
      const unit = STAT_UNIT[p.stat] ?? p.stat.toUpperCase();
      const sideColorSm = p.side === "over" ? OVER_GREEN : UNDER_RED;
      return `
      <g transform="translate(60 ${y})">
        <rect x="0" y="0" width="960" height="110" rx="14" fill="#141a2c" stroke="${tierColor}" stroke-opacity="0.3" stroke-width="1.5"/>
        <text x="32" y="48" font-size="34" font-weight="700" fill="${TEXT}">${esc(p.playerName)}</text>
        <text x="32" y="84" font-size="22" font-weight="500" fill="${TEXT_DIM}">${esc(p.teamAbbr)} · ${esc(p.gameLabel)}</text>
        <text x="928" y="50" font-size="32" font-weight="800" fill="${sideColorSm}" text-anchor="end">${p.side.toUpperCase()} ${p.bookLine.toFixed(1)} ${esc(unit)}</text>
        <text x="928" y="86" font-size="20" font-weight="500" fill="${TEXT_DIM}" text-anchor="end">model ${p.modelMid.toFixed(1)} · ${p.edge >= 0 ? "+" : ""}${p.edge.toFixed(1)} edge</text>
      </g>
    `;
    })
    .join("");

  // Court silhouette path — half-court free-throw line + 3-point arc
  // + paint rectangle. Sits in the lower third of the frame at very
  // low opacity so it reads as "we know basketball" without competing
  // with the foreground text. NBA court regulation dimensions scaled
  // to roughly fit the 1080px width.
  const courtSvg = `
    <g transform="translate(${WIDTH / 2} 1760)" opacity="0.18" stroke="${COURT_LINE}" stroke-width="3" fill="none">
      <!-- Court boundary (half) -->
      <line x1="-540" y1="0" x2="540" y2="0"/>
      <!-- Paint rectangle (16ft × 19ft) scaled -->
      <rect x="-160" y="-200" width="320" height="200"/>
      <!-- Free-throw circle -->
      <circle cx="0" cy="-200" r="120"/>
      <!-- 3-point arc — corners + curved top -->
      <path d="M -440,0 L -440,-90 A 350,350 0 0 1 440,-90 L 440,0"/>
      <!-- Hoop -->
      <circle cx="0" cy="-50" r="14"/>
      <!-- Backboard -->
      <line x1="-50" y1="-40" x2="50" y2="-40" stroke-width="4"/>
    </g>
  `;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT_FAMILY}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow" cx="60%" cy="35%" r="55%">
      <stop offset="0%" stop-color="${tierColor}" stop-opacity="0.18"/>
      <stop offset="55%" stop-color="${tierColor}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <!-- Background -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
  ${courtSvg}
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#glow)"/>

  <!-- Top brand bar + header -->
  <rect x="0" y="0" width="${WIDTH}" height="6" fill="${ACCENT}"/>
  <text x="60" y="90" font-size="38" font-weight="900" letter-spacing="6" fill="${ACCENT}">HOOP SNIPER</text>
  <text x="${WIDTH - 60}" y="90" font-size="26" font-weight="700" letter-spacing="3" fill="${TEXT_DIM}" text-anchor="end">${esc(dateLabel)}</text>

  <!-- Hero label + headshot -->
  ${headshotEl}
  <g transform="translate(60 280)">
    <text x="0" y="0" font-size="28" font-weight="800" letter-spacing="5" fill="${tierColor}">TONIGHT'S MODEL EDGE</text>
    <text x="0" y="78" font-size="68" font-weight="900" letter-spacing="-2" fill="${TEXT}">${esc(hero.playerName)}</text>
    <text x="0" y="128" font-size="30" font-weight="600" fill="${TEXT_DIM}">${esc(hero.teamAbbr)} · ${esc(hero.gameLabel)}</text>
  </g>

  <!-- Big OVER/UNDER tile — the moneymaker shot -->
  <g transform="translate(60 580)">
    <rect x="0" y="0" width="960" height="280" rx="24" fill="#0c1424" stroke="${sideColor}" stroke-width="4"/>
    <text x="40" y="120" font-size="100" font-weight="900" letter-spacing="-3" fill="${sideColor}">${hero.side.toUpperCase()} ${hero.bookLine.toFixed(1)}</text>
    <text x="40" y="195" font-size="44" font-weight="700" fill="${TEXT}">${esc(heroUnit)} · ${esc(statVerb)}</text>
    <text x="40" y="245" font-size="26" font-weight="600" letter-spacing="2" fill="${TEXT_DIM}">LINE FROM ${esc(hero.bookSource.toUpperCase())}</text>
  </g>

  <!-- Model + edge row -->
  <g transform="translate(60 920)">
    <text x="0" y="40" font-size="26" font-weight="800" letter-spacing="4" fill="${TEXT_DIM}">MODEL PROJECTS</text>
    <text x="0" y="120" font-size="80" font-weight="900" letter-spacing="-2" fill="${TEXT}">${hero.modelMid.toFixed(1)}</text>
    <text x="0" y="165" font-size="24" font-weight="500" fill="${TEXT_DIM}">range ${hero.modelLow.toFixed(1)}–${hero.modelHigh.toFixed(1)}</text>

    <text x="960" y="40" font-size="26" font-weight="800" letter-spacing="4" fill="${TEXT_DIM}" text-anchor="end">EDGE</text>
    <text x="960" y="125" font-size="92" font-weight="900" letter-spacing="-2" fill="${sideColor}" text-anchor="end">${edgeText}</text>
    <text x="960" y="165" font-size="22" font-weight="700" letter-spacing="2" fill="${tierColor}" text-anchor="end">${hero.strengthTier.toUpperCase()} EDGE</text>
  </g>

  <!-- Divider above supporting picks -->
  <line x1="60" y1="1360" x2="${WIDTH - 60}" y2="1360" stroke="${TEXT_VERY_DIM}" stroke-opacity="0.3" stroke-width="1"/>
  ${supporting.length > 0
    ? `<text x="60" y="1400" font-size="22" font-weight="800" letter-spacing="4" fill="${TEXT_DIM}">ALSO TONIGHT</text>`
    : ""}

  <!-- Supporting picks -->
  ${supportSvg}

  <!-- Footer CTA -->
  <text x="${WIDTH / 2}" y="${HEIGHT - 80}" font-size="32" font-weight="800" letter-spacing="2" fill="${ACCENT}" text-anchor="middle">${SITE_BEST_BETS_HOST_PATH}</text>
  <text x="${WIDTH / 2}" y="${HEIGHT - 40}" font-size="22" font-weight="500" fill="${TEXT_DIM}" text-anchor="middle">Full factor breakdown · 7-day free trial</text>
</svg>`;
}

// Game-line variant for slates where the top edge is a total/spread/ML
// rather than a player prop. Same 1080×1920 layout, no headshot (no
// single player to feature), court silhouette stays for visual texture.
export interface GameReelInput {
  hero: BestGameBet;
  supporting?: BestGameBet[];
  dateLabel: string;
}

export async function renderGameReelFrame(input: GameReelInput): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const { hero, dateLabel } = input;
  const sideColor =
    hero.side === "over" || hero.side === "home" ? OVER_GREEN : UNDER_RED;
  const edgeText = `${hero.edge >= 0 ? "+" : ""}${hero.edge.toFixed(1)}`;

  // Same court silhouette as the player variant.
  const courtSvg = `
    <g transform="translate(${WIDTH / 2} 1760)" opacity="0.18" stroke="${COURT_LINE}" stroke-width="3" fill="none">
      <line x1="-540" y1="0" x2="540" y2="0"/>
      <rect x="-160" y="-200" width="320" height="200"/>
      <circle cx="0" cy="-200" r="120"/>
      <path d="M -440,0 L -440,-90 A 350,350 0 0 1 440,-90 L 440,0"/>
      <circle cx="0" cy="-50" r="14"/>
      <line x1="-50" y1="-40" x2="50" y2="-40" stroke-width="4"/>
    </g>
  `;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT_FAMILY}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="35%" r="55%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.16"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
  ${courtSvg}
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#glow)"/>

  <rect x="0" y="0" width="${WIDTH}" height="6" fill="${ACCENT}"/>
  <text x="60" y="90" font-size="38" font-weight="900" letter-spacing="6" fill="${ACCENT}">HOOP SNIPER</text>
  <text x="${WIDTH - 60}" y="90" font-size="26" font-weight="700" letter-spacing="3" fill="${TEXT_DIM}" text-anchor="end">${esc(dateLabel)}</text>

  <g transform="translate(60 360)">
    <text x="0" y="0" font-size="28" font-weight="800" letter-spacing="5" fill="${ACCENT}">GAME LINE OF THE NIGHT</text>
    <text x="0" y="120" font-size="92" font-weight="900" letter-spacing="-2" fill="${TEXT}">${esc(hero.gameLabel)}</text>
    <text x="0" y="170" font-size="32" font-weight="600" fill="${TEXT_DIM}">${esc(hero.market.toUpperCase())}</text>

    <rect x="0" y="240" width="960" height="280" rx="24" fill="#0c1424" stroke="${sideColor}" stroke-width="4"/>
    <text x="480" y="380" font-size="110" font-weight="900" letter-spacing="-3" fill="${sideColor}" text-anchor="middle">${hero.side.toUpperCase()}</text>
    <text x="480" y="465" font-size="64" font-weight="800" fill="${TEXT}" text-anchor="middle">${hero.bookLine.toFixed(1)}</text>

    <g transform="translate(0 580)">
      <text x="0" y="40" font-size="26" font-weight="800" letter-spacing="4" fill="${TEXT_DIM}">MODEL</text>
      <text x="0" y="120" font-size="80" font-weight="900" fill="${TEXT}">${hero.modelValue.toFixed(1)}</text>

      <text x="960" y="40" font-size="26" font-weight="800" letter-spacing="4" fill="${TEXT_DIM}" text-anchor="end">EDGE</text>
      <text x="960" y="125" font-size="92" font-weight="900" fill="${sideColor}" text-anchor="end">${edgeText}</text>
    </g>
  </g>

  <text x="${WIDTH / 2}" y="${HEIGHT - 80}" font-size="32" font-weight="800" letter-spacing="2" fill="${ACCENT}" text-anchor="middle">${SITE_BEST_BETS_HOST_PATH}</text>
  <text x="${WIDTH / 2}" y="${HEIGHT - 40}" font-size="22" font-weight="500" fill="${TEXT_DIM}" text-anchor="middle">Full factor breakdown · 7-day free trial</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG,
    font: RESVG_FONT_CONFIG,
  });
  return resvg.render().asPng();
}

// Fetch a remote image and return it as a data: URL so resvg can inline
// it. Resvg can't make network requests during render — anything outside
// the SVG source has to be embedded. 5s timeout because ESPN's CDN is
// fast and we don't want the cron to hang waiting for a slow CDN.
async function fetchHeadshotDataUrl(url: string): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = await fetch(url, { redirect: "follow", signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") ?? "image/png";
    return `data:${contentType};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
