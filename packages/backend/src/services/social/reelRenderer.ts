// 9:16 vertical card renderer for Reels / Shorts / TikTok-style
// posts. Hand-built SVG → PNG via @resvg/resvg-js (same engine as
// cardRenderer.ts, just different aspect ratio + layout).
//
// Why 1080×1920? It's the canonical short-form-video target — IG
// Reels, YouTube Shorts, TikTok, and Threads video posts all accept
// or prefer this dimension. Anything else gets letterboxed.
//
// Output: PNG buffer. Caller (reelGenerator.ts) is responsible for
// turning it into mp4. We render only ONE keyframe — the video step
// adds motion (Ken Burns zoom) so the still becomes a 6-second
// short with movement. Single-frame source keeps the asset tiny
// and the rendering deterministic.

import type { BestBet, BestGameBet } from "../bestBets/computeBestBets";

const WIDTH = 1080;
const HEIGHT = 1920;

const BG = "#0b0e16";
const BG_GRAD_END = "#1a2138";
const ACCENT = "#22d3ee";
const ACCENT_SOFT = "#7c5cff";
const TEXT = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const OVER_GREEN = "#36c896";
const UNDER_RED = "#ff6b6b";

const STAT_UNIT: Record<string, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

export interface ReelInput {
  // The hero pick — biggest and centered.
  hero: BestBet;
  // Optional supporting picks — stacked smaller below the hero.
  // Pass at most 2 for the 1080×1920 layout to stay uncluttered.
  supporting?: BestBet[];
  // Header date label (e.g. "MON · MAY 10").
  dateLabel: string;
}

export async function renderReelFrame(input: ReelInput): Promise<Buffer> {
  // Lazy import — same rationale as cardRenderer.ts. Native binding
  // failures should be scoped to the actual render call, not crash
  // the whole server at boot.
  const { Resvg } = await import("@resvg/resvg-js");
  const svg = buildSvg(input);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG,
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

function buildSvg(input: ReelInput): string {
  const { hero, supporting = [], dateLabel } = input;
  const sideColor = hero.side === "over" ? OVER_GREEN : UNDER_RED;
  const heroUnit = STAT_UNIT[hero.stat] ?? hero.stat.toUpperCase();
  const edgeText = `${hero.edge >= 0 ? "+" : ""}${hero.edge.toFixed(1)}`;
  const tierColor =
    hero.strengthTier === "strong"
      ? ACCENT
      : hero.strengthTier === "moderate"
        ? ACCENT_SOFT
        : TEXT_DIM;

  // Supporting picks stack: two rows max, each 100px tall.
  const supportSvg = supporting.slice(0, 2).map((p, i) => {
    const y = 1400 + i * 130;
    const unit = STAT_UNIT[p.stat] ?? p.stat.toUpperCase();
    const sideColorSm = p.side === "over" ? OVER_GREEN : UNDER_RED;
    return `
      <g transform="translate(60 ${y})">
        <rect x="0" y="0" width="960" height="110" rx="14" fill="#1a2138" stroke="${tierColor}33" stroke-width="1"/>
        <text x="32" y="48" fill="${TEXT}" font-size="34" font-weight="700">${esc(p.playerName)}</text>
        <text x="32" y="84" fill="${TEXT_DIM}" font-size="22">${esc(p.teamAbbr)} · ${esc(p.gameLabel)}</text>
        <text x="928" y="50" fill="${sideColorSm}" font-size="32" font-weight="800" text-anchor="end">${p.side.toUpperCase()} ${p.bookLine.toFixed(1)}</text>
        <text x="928" y="86" fill="${TEXT_DIM}" font-size="20" text-anchor="end">model ${p.modelMid.toFixed(1)} · edge ${p.edge >= 0 ? "+" : ""}${p.edge.toFixed(1)}</text>
      </g>
    `;
  }).join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="40%" r="60%">
      <stop offset="0%" stop-color="${tierColor}" stop-opacity="0.22"/>
      <stop offset="60%" stop-color="${tierColor}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <!-- Background -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#glow)"/>

  <!-- Top brand bar -->
  <rect x="0" y="0" width="${WIDTH}" height="6" fill="${ACCENT}"/>
  <text x="60" y="100" fill="${ACCENT}" font-size="40" font-weight="800" letter-spacing="6">PROPEDGE</text>
  <text x="${WIDTH - 60}" y="100" fill="${TEXT_DIM}" font-size="28" font-weight="600" text-anchor="end">${esc(dateLabel)}</text>

  <!-- Hero callout -->
  <g transform="translate(60 240)">
    <text x="0" y="0" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="4">TONIGHT'S TOP PICK</text>
    <text x="0" y="120" fill="${TEXT}" font-size="84" font-weight="800" letter-spacing="-2">${esc(hero.playerName)}</text>
    <text x="0" y="180" fill="${TEXT_DIM}" font-size="36" font-weight="500">${esc(hero.teamAbbr)} · ${esc(hero.gameLabel)}</text>

    <!-- Big side+line callout -->
    <rect x="0" y="240" width="960" height="240" rx="20" fill="#0c1424" stroke="${sideColor}" stroke-width="3"/>
    <text x="40" y="338" fill="${sideColor}" font-size="120" font-weight="900" letter-spacing="-2">${hero.side.toUpperCase()}</text>
    <text x="40" y="436" fill="${TEXT}" font-size="100" font-weight="800" letter-spacing="-2">${hero.bookLine.toFixed(1)} ${esc(heroUnit)}</text>

    <!-- Model band -->
    <g transform="translate(0 520)">
      <text x="0" y="40" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="3">MODEL</text>
      <text x="0" y="100" fill="${TEXT}" font-size="60" font-weight="800">${hero.modelLow.toFixed(1)} – ${hero.modelHigh.toFixed(1)}</text>
      <text x="0" y="146" fill="${TEXT_DIM}" font-size="28">mid ${hero.modelMid.toFixed(1)}</text>

      <text x="960" y="40" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="3" text-anchor="end">EDGE</text>
      <text x="960" y="110" fill="${sideColor}" font-size="80" font-weight="900" text-anchor="end">${edgeText}</text>
      <text x="960" y="146" fill="${tierColor}" font-size="28" font-weight="700" text-anchor="end">${hero.strengthTier.toUpperCase()}</text>
    </g>
  </g>

  <!-- Supporting picks -->
  ${supportSvg}

  <!-- Footer -->
  <text x="${WIDTH / 2}" y="${HEIGHT - 80}" fill="${TEXT_DIM}" font-size="32" font-weight="600" text-anchor="middle">propedge.app/best-bets</text>
  <text x="${WIDTH / 2}" y="${HEIGHT - 40}" fill="${TEXT_DIM}" font-size="22" text-anchor="middle">Model picks · Independent confirmation required</text>
</svg>`;
}

// Game-line version for slates where the top edge is a total/spread
// rather than a player prop. Same 1080×1920 layout but the hero
// switches to the matchup + market.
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

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
  <rect x="0" y="0" width="${WIDTH}" height="6" fill="${ACCENT}"/>
  <text x="60" y="100" fill="${ACCENT}" font-size="40" font-weight="800" letter-spacing="6">PROPEDGE</text>
  <text x="${WIDTH - 60}" y="100" fill="${TEXT_DIM}" font-size="28" font-weight="600" text-anchor="end">${esc(dateLabel)}</text>

  <g transform="translate(60 320)">
    <text x="0" y="0" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="4">GAME LINE OF THE NIGHT</text>
    <text x="0" y="120" fill="${TEXT}" font-size="100" font-weight="800">${esc(hero.gameLabel)}</text>
    <text x="0" y="180" fill="${TEXT_DIM}" font-size="36">${hero.market.toUpperCase()}</text>

    <rect x="0" y="240" width="960" height="240" rx="20" fill="#0c1424" stroke="${sideColor}" stroke-width="3"/>
    <text x="480" y="380" fill="${sideColor}" font-size="120" font-weight="900" text-anchor="middle">${hero.side.toUpperCase()}</text>
    <text x="480" y="450" fill="${TEXT}" font-size="56" font-weight="700" text-anchor="middle">${hero.bookLine.toFixed(1)}</text>

    <g transform="translate(0 540)">
      <text x="0" y="40" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="3">MODEL</text>
      <text x="0" y="110" fill="${TEXT}" font-size="80" font-weight="800">${hero.modelValue.toFixed(1)}</text>

      <text x="960" y="40" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="3" text-anchor="end">EDGE</text>
      <text x="960" y="110" fill="${sideColor}" font-size="80" font-weight="900" text-anchor="end">${edgeText}</text>
    </g>
  </g>

  <text x="${WIDTH / 2}" y="${HEIGHT - 80}" fill="${TEXT_DIM}" font-size="32" font-weight="600" text-anchor="middle">propedge.app/best-bets</text>
  <text x="${WIDTH / 2}" y="${HEIGHT - 40}" fill="${TEXT_DIM}" font-size="22" text-anchor="middle">Model picks · Independent confirmation required</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG,
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
