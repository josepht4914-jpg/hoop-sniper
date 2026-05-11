// Multi-scene reel frame renderer. Produces one PNG per Scene from
// the storyboard. Replaces the prior single-frame renderer for the
// reel video output. The IG carousel uses the same PNGs but in a
// 1080×1080 square crop (computed at SVG level so re-export is cheap).
//
// Each scene is hand-built SVG → resvg PNG. Resvg is already a
// project dep (used by cardRenderer + the original single-frame
// reel) so no new native install.

import type { BestBet, BestGameBet } from "../bestBets/computeBestBets";
import type { Scene } from "./reelStoryboard";

const W = 1080;
const H = 1920;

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

export async function renderScene(scene: Scene): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const svg = sceneToSvg(scene);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: W },
    background: BG,
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

// Square (1080×1080) variant for IG carousel slides. Same content
// rescaled into a square frame — the same headline + numbers, just
// without the top/bottom letterbox of the 9:16 vertical.
export async function renderSceneSquare(scene: Scene): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const svg = sceneToSvg(scene, { square: true });
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1080 },
    background: BG,
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

function sceneToSvg(scene: Scene, opts: { square?: boolean } = {}): string {
  const height = opts.square ? 1080 : H;
  switch (scene.kind) {
    case "intro":
      return introSvg(scene, height);
    case "hero-player":
      return heroPlayerSvg(scene, height);
    case "hero-game":
      return heroGameSvg(scene, height);
    case "outro":
      return outroSvg(scene, height);
  }
}

// --- Scene templates --------------------------------------------------

function introSvg(
  scene: Extract<Scene, { kind: "intro" }>,
  height: number,
): string {
  const cy = height / 2;
  return wrapSvg(
    height,
    `
    <rect x="0" y="0" width="${W}" height="6" fill="${ACCENT}"/>
    <radialGradient id="g">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.18"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
    <circle cx="${W / 2}" cy="${cy}" r="${W * 0.55}" fill="url(#g)"/>

    <text x="${W / 2}" y="${cy - 80}" fill="${TEXT_DIM}" font-size="32" font-weight="700" letter-spacing="8" text-anchor="middle">
      ${esc(scene.dateLabel)}
    </text>
    <text x="${W / 2}" y="${cy + 40}" fill="${ACCENT}" font-size="120" font-weight="900" letter-spacing="8" text-anchor="middle">
      ${esc(scene.brand)}
    </text>
    <text x="${W / 2}" y="${cy + 130}" fill="${TEXT}" font-size="48" font-weight="700" text-anchor="middle">
      MODEL PICKS
    </text>
    <text x="${W / 2}" y="${cy + 200}" fill="${TEXT_DIM}" font-size="28" text-anchor="middle">
      Edge + sharp + expert consensus
    </text>
    `,
  );
}

function heroPlayerSvg(
  scene: Extract<Scene, { kind: "hero-player" }>,
  height: number,
): string {
  const p = scene.pick;
  const unit = STAT_UNIT[p.stat] ?? p.stat.toUpperCase();
  const sideColor = p.side === "over" ? OVER_GREEN : UNDER_RED;
  const tierColor =
    p.strengthTier === "strong"
      ? ACCENT
      : p.strengthTier === "moderate"
        ? ACCENT_SOFT
        : TEXT_DIM;
  const edgeText = `${p.edge >= 0 ? "+" : ""}${p.edge.toFixed(1)}`;

  return wrapSvg(
    height,
    `
    <rect x="0" y="0" width="${W}" height="6" fill="${tierColor}"/>

    <text x="60" y="100" fill="${tierColor}" font-size="32" font-weight="800" letter-spacing="6">
      PICK ${scene.rank}
    </text>
    <text x="${W - 60}" y="100" fill="${tierColor}" font-size="28" font-weight="700" letter-spacing="3" text-anchor="end">
      ${p.strengthTier.toUpperCase()}
    </text>

    <g transform="translate(60 ${height * 0.18})">
      <text x="0" y="0" fill="${TEXT_DIM}" font-size="32" font-weight="600">${esc(p.gameLabel)} · ${esc(p.teamAbbr)}</text>
      <text x="0" y="100" fill="${TEXT}" font-size="92" font-weight="900" letter-spacing="-2">${esc(p.playerName)}</text>

      <rect x="0" y="180" width="960" height="260" rx="22" fill="#0c1424" stroke="${sideColor}" stroke-width="4"/>
      <text x="40" y="290" fill="${sideColor}" font-size="130" font-weight="900" letter-spacing="-3">${p.side.toUpperCase()}</text>
      <text x="40" y="400" fill="${TEXT}" font-size="110" font-weight="900" letter-spacing="-3">${p.bookLine.toFixed(1)} ${esc(unit)}</text>

      <g transform="translate(0 490)">
        <text x="0" y="40" fill="${TEXT_DIM}" font-size="30" font-weight="700" letter-spacing="4">MODEL</text>
        <text x="0" y="120" fill="${TEXT}" font-size="76" font-weight="900">${p.modelMid.toFixed(1)}</text>
        <text x="0" y="170" fill="${TEXT_DIM}" font-size="28">range ${p.modelLow.toFixed(1)}–${p.modelHigh.toFixed(1)}</text>

        <text x="960" y="40" fill="${TEXT_DIM}" font-size="30" font-weight="700" letter-spacing="4" text-anchor="end">EDGE</text>
        <text x="960" y="130" fill="${sideColor}" font-size="100" font-weight="900" text-anchor="end">${edgeText}</text>
      </g>
    </g>

    <text x="${W / 2}" y="${height - 60}" fill="${TEXT_DIM}" font-size="26" font-weight="600" text-anchor="middle">${esc(p.bookSource.toUpperCase())} · MODEL CONFIRMED</text>
    `,
  );
}

function heroGameSvg(
  scene: Extract<Scene, { kind: "hero-game" }>,
  height: number,
): string {
  const g = scene.pick;
  const sideColor =
    g.side === "over" || g.side === "home" ? OVER_GREEN : UNDER_RED;
  const edgeText = `${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}`;

  return wrapSvg(
    height,
    `
    <rect x="0" y="0" width="${W}" height="6" fill="${ACCENT}"/>

    <text x="60" y="100" fill="${ACCENT}" font-size="32" font-weight="800" letter-spacing="6">PICK ${scene.rank}</text>
    <text x="${W - 60}" y="100" fill="${ACCENT}" font-size="28" font-weight="700" letter-spacing="3" text-anchor="end">GAME LINE</text>

    <g transform="translate(60 ${height * 0.22})">
      <text x="0" y="0" fill="${TEXT_DIM}" font-size="36" font-weight="600">${g.market.toUpperCase()}</text>
      <text x="0" y="120" fill="${TEXT}" font-size="100" font-weight="900" letter-spacing="-2">${esc(g.gameLabel)}</text>

      <rect x="0" y="200" width="960" height="240" rx="22" fill="#0c1424" stroke="${sideColor}" stroke-width="4"/>
      <text x="480" y="340" fill="${sideColor}" font-size="120" font-weight="900" text-anchor="middle">${g.side.toUpperCase()}</text>
      <text x="480" y="410" fill="${TEXT}" font-size="60" font-weight="800" text-anchor="middle">${g.bookLine.toFixed(1)}</text>

      <g transform="translate(0 490)">
        <text x="0" y="40" fill="${TEXT_DIM}" font-size="30" font-weight="700" letter-spacing="4">MODEL</text>
        <text x="0" y="120" fill="${TEXT}" font-size="80" font-weight="900">${g.modelValue.toFixed(1)}</text>

        <text x="960" y="40" fill="${TEXT_DIM}" font-size="30" font-weight="700" letter-spacing="4" text-anchor="end">EDGE</text>
        <text x="960" y="130" fill="${sideColor}" font-size="100" font-weight="900" text-anchor="end">${edgeText}</text>
      </g>
    </g>

    <text x="${W / 2}" y="${height - 60}" fill="${TEXT_DIM}" font-size="26" font-weight="600" text-anchor="middle">${esc(g.bookSource.toUpperCase())} · MODEL CONFIRMED</text>
    `,
  );
}

function outroSvg(
  scene: Extract<Scene, { kind: "outro" }>,
  height: number,
): string {
  const cy = height / 2;
  return wrapSvg(
    height,
    `
    <rect x="0" y="0" width="${W}" height="6" fill="${ACCENT}"/>
    <radialGradient id="g2">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.25"/>
      <stop offset="60%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
    <circle cx="${W / 2}" cy="${cy}" r="${W * 0.6}" fill="url(#g2)"/>

    <text x="${W / 2}" y="${cy - 40}" fill="${ACCENT}" font-size="64" font-weight="900" letter-spacing="2" text-anchor="middle">
      FULL BREAKDOWN
    </text>
    <text x="${W / 2}" y="${cy + 60}" fill="${TEXT}" font-size="58" font-weight="800" text-anchor="middle">
      ${esc(scene.brandUrl)}
    </text>
    <text x="${W / 2}" y="${cy + 160}" fill="${TEXT_DIM}" font-size="28" font-weight="600" text-anchor="middle">
      Daily model picks · Edge + confirmation gated
    </text>
    `,
  );
}

// Common SVG wrapper — gradient background + viewBox setup.
function wrapSvg(height: number, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${height}" fill="url(#bg)"/>
  ${body}
</svg>`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
