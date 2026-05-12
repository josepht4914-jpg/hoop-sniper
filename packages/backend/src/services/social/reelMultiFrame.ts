// Multi-scene reel frame renderer. Produces one PNG per Scene from
// the storyboard. The IG carousel uses the same PNGs in a 1080×1080
// square crop (computed at SVG level so re-export is cheap).
//
// May 2026 redesign — same diagnoses + same fixes as reelRenderer.ts:
//   - Root SVG declares `font-family="Inter, Arial, sans-serif"` so text
//     renders on Azure App Service Linux (previous version had no
//     font-family attribute; resvg's fallback failed and frames came out
//     as pure radial-glow backgrounds — the "blank purple screen").
//   - Hero player scenes load the headshot from ESPN CDN (data: URL).
//   - Basketball court silhouette in the lower-third for NBA visual
//     reference — safer than NBA video clips (which would trigger DMCA
//     takedowns on Reels/Shorts within hours).
//   - Intro / outro scenes get bigger numbers + kinetic typography
//     ("3 EDGES TONIGHT" instead of "MODEL PICKS").
//
// Each scene is hand-built SVG → resvg PNG. Resvg is already a project
// dep (used by cardRenderer + reelRenderer) so no new native install.

import type { Scene } from "./reelStoryboard";
import { RESVG_FONT_CONFIG } from "./fontConfig";

const W = 1080;
const H = 1920;

const BG = "#0b0e16";
const BG_GRAD_END = "#1a2138";
const ACCENT = "#22d3ee";
const ACCENT_SOFT = "#7c5cff";
const COURT_LINE = "#2a3658";
const TEXT = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const TEXT_VERY_DIM = "#6c7691";
const OVER_GREEN = "#36c896";
const UNDER_RED = "#ff6b6b";

// Cascaded font stack — Inter where available, Arial as the near-universal
// Linux fallback, sans-serif as last resort.
const FONT_FAMILY = "Inter, 'Helvetica Neue', Arial, sans-serif";

const STAT_UNIT: Record<string, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

const STAT_VERB: Record<string, string> = {
  points: "points",
  rebounds: "rebounds",
  assists: "assists",
  threes: "threes made",
  pra: "PRA",
};

export async function renderScene(scene: Scene): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  // Hero-player scenes get the headshot inlined; everything else
  // renders without a network call.
  const headshotDataUrl =
    scene.kind === "hero-player" && scene.pick.headshotUrl
      ? await fetchHeadshotDataUrl(scene.pick.headshotUrl)
      : null;
  const svg = sceneToSvg(scene, { headshotDataUrl });
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: W },
    background: BG,
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

// Square (1080×1080) variant for IG carousel slides.
export async function renderSceneSquare(scene: Scene): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const headshotDataUrl =
    scene.kind === "hero-player" && scene.pick.headshotUrl
      ? await fetchHeadshotDataUrl(scene.pick.headshotUrl)
      : null;
  const svg = sceneToSvg(scene, { square: true, headshotDataUrl });
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1080 },
    background: BG,
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

interface RenderOpts {
  square?: boolean;
  headshotDataUrl?: string | null;
}

function sceneToSvg(scene: Scene, opts: RenderOpts = {}): string {
  const height = opts.square ? 1080 : H;
  switch (scene.kind) {
    case "intro":
      return introSvg(scene, height);
    case "hero-player":
      return heroPlayerSvg(scene, height, opts.headshotDataUrl ?? null);
    case "hero-game":
      return heroGameSvg(scene, height);
    case "outro":
      return outroSvg(scene, height);
  }
}

// --- Court silhouette (shared across scenes) -------------------------

// Returns a low-opacity NBA half-court line drawing positioned at the
// bottom of the frame. Adds "this is a basketball product" visual
// signal without using any copyrighted NBA imagery / footage.
function courtSilhouette(height: number): string {
  const cy = height - 160;
  return `
    <g transform="translate(${W / 2} ${cy})" opacity="0.18" stroke="${COURT_LINE}" stroke-width="3" fill="none">
      <line x1="-540" y1="0" x2="540" y2="0"/>
      <rect x="-160" y="-200" width="320" height="200"/>
      <circle cx="0" cy="-200" r="120"/>
      <path d="M -440,0 L -440,-90 A 350,350 0 0 1 440,-90 L 440,0"/>
      <circle cx="0" cy="-50" r="14"/>
      <line x1="-50" y1="-40" x2="50" y2="-40" stroke-width="4"/>
    </g>
  `;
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
    ${courtSilhouette(height)}
    <rect x="0" y="0" width="${W}" height="6" fill="${ACCENT}"/>
    <radialGradient id="g">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.22"/>
      <stop offset="55%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
    <circle cx="${W / 2}" cy="${cy - 80}" r="${W * 0.55}" fill="url(#g)"/>

    <text x="${W / 2}" y="${cy - 220}" fill="${TEXT_DIM}" font-size="32" font-weight="700" letter-spacing="8" text-anchor="middle">
      ${esc(scene.dateLabel)}
    </text>
    <text x="${W / 2}" y="${cy - 80}" fill="${ACCENT}" font-size="140" font-weight="900" letter-spacing="6" text-anchor="middle">
      ${esc(scene.brand)}
    </text>
    <text x="${W / 2}" y="${cy + 30}" fill="${TEXT}" font-size="56" font-weight="900" text-anchor="middle">
      TONIGHT'S MODEL EDGES
    </text>
    <text x="${W / 2}" y="${cy + 130}" fill="${TEXT_DIM}" font-size="28" font-weight="600" letter-spacing="2" text-anchor="middle">
      Edge · sharp · expert consensus
    </text>
    <text x="${W / 2}" y="${cy + 175}" fill="${TEXT_DIM}" font-size="24" font-weight="500" text-anchor="middle">
      Calibrated against actual stats. We post wins AND losses.
    </text>
    `,
  );
}

function heroPlayerSvg(
  scene: Extract<Scene, { kind: "hero-player" }>,
  height: number,
  headshotDataUrl: string | null,
): string {
  const p = scene.pick;
  const unit = STAT_UNIT[p.stat] ?? p.stat.toUpperCase();
  const statVerb = STAT_VERB[p.stat] ?? p.stat;
  const sideColor = p.side === "over" ? OVER_GREEN : UNDER_RED;
  const tierColor =
    p.strengthTier === "strong"
      ? ACCENT
      : p.strengthTier === "moderate"
        ? ACCENT_SOFT
        : TEXT_DIM;
  const edgeText = `${p.edge >= 0 ? "+" : ""}${p.edge.toFixed(1)}`;

  // Vertical layout offset — square crop pulls the hero block up.
  const isSquare = height === 1080;
  const heroY = isSquare ? 120 : 220;
  const tileY = heroY + 320;
  const modelY = tileY + 320;

  // Headshot — circle clipped, top-right of the hero band, tier-colored
  // ring. Falls back to initials when ESPN can't be reached.
  const headshotEl = headshotDataUrl
    ? `
      <defs>
        <clipPath id="hpClip">
          <circle cx="900" cy="${heroY + 100}" r="100"/>
        </clipPath>
      </defs>
      <circle cx="900" cy="${heroY + 100}" r="108" fill="${tierColor}" opacity="0.85"/>
      <image href="${esc(headshotDataUrl)}" x="800" y="${heroY}" width="200" height="200" preserveAspectRatio="xMidYMid slice" clip-path="url(#hpClip)"/>
    `
    : `
      <circle cx="900" cy="${heroY + 100}" r="100" fill="#1a2138" stroke="${tierColor}" stroke-width="5"/>
      <text x="900" y="${heroY + 130}" font-size="72" font-weight="900" fill="${TEXT_DIM}" text-anchor="middle">${esc(initials(p.playerName))}</text>
    `;

  return wrapSvg(
    height,
    `
    ${courtSilhouette(height)}
    <rect x="0" y="0" width="${W}" height="6" fill="${tierColor}"/>

    <text x="60" y="90" fill="${tierColor}" font-size="32" font-weight="900" letter-spacing="6">
      PICK ${scene.rank}
    </text>
    <text x="${W - 60}" y="90" fill="${tierColor}" font-size="26" font-weight="800" letter-spacing="3" text-anchor="end">
      ${p.strengthTier.toUpperCase()} EDGE
    </text>

    ${headshotEl}

    <g transform="translate(60 ${heroY + 20})">
      <text x="0" y="0" fill="${TEXT_DIM}" font-size="28" font-weight="700" letter-spacing="4">${esc(p.teamAbbr)} · ${esc(p.gameLabel)}</text>
      <text x="0" y="80" fill="${TEXT}" font-size="76" font-weight="900" letter-spacing="-2">${esc(p.playerName)}</text>
    </g>

    <g transform="translate(60 ${tileY})">
      <rect x="0" y="0" width="960" height="280" rx="24" fill="#0c1424" stroke="${sideColor}" stroke-width="4"/>
      <text x="40" y="120" fill="${sideColor}" font-size="100" font-weight="900" letter-spacing="-3">${p.side.toUpperCase()} ${p.bookLine.toFixed(1)}</text>
      <text x="40" y="195" fill="${TEXT}" font-size="44" font-weight="700">${esc(unit)} · ${esc(statVerb)}</text>
      <text x="40" y="245" fill="${TEXT_DIM}" font-size="24" font-weight="600" letter-spacing="2">LINE FROM ${esc(p.bookSource.toUpperCase())}</text>
    </g>

    <g transform="translate(60 ${modelY})">
      <text x="0" y="40" fill="${TEXT_DIM}" font-size="26" font-weight="800" letter-spacing="4">MODEL PROJECTS</text>
      <text x="0" y="120" fill="${TEXT}" font-size="80" font-weight="900" letter-spacing="-2">${p.modelMid.toFixed(1)}</text>
      <text x="0" y="165" fill="${TEXT_DIM}" font-size="24" font-weight="500">range ${p.modelLow.toFixed(1)}–${p.modelHigh.toFixed(1)}</text>

      <text x="960" y="40" fill="${TEXT_DIM}" font-size="26" font-weight="800" letter-spacing="4" text-anchor="end">EDGE</text>
      <text x="960" y="125" fill="${sideColor}" font-size="92" font-weight="900" letter-spacing="-2" text-anchor="end">${edgeText}</text>
      <text x="960" y="165" fill="${tierColor}" font-size="22" font-weight="700" letter-spacing="2" text-anchor="end">${p.strengthTier.toUpperCase()}</text>
    </g>

    <text x="${W / 2}" y="${height - 60}" fill="${TEXT_DIM}" font-size="24" font-weight="600" text-anchor="middle">${esc(p.bookSource.toUpperCase())} · MODEL CONFIRMED</text>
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
    ${courtSilhouette(height)}
    <rect x="0" y="0" width="${W}" height="6" fill="${ACCENT}"/>

    <text x="60" y="90" fill="${ACCENT}" font-size="32" font-weight="900" letter-spacing="6">PICK ${scene.rank}</text>
    <text x="${W - 60}" y="90" fill="${ACCENT}" font-size="26" font-weight="800" letter-spacing="3" text-anchor="end">GAME LINE</text>

    <g transform="translate(60 ${height * 0.22})">
      <text x="0" y="0" fill="${TEXT_DIM}" font-size="32" font-weight="700" letter-spacing="4">${g.market.toUpperCase()}</text>
      <text x="0" y="120" fill="${TEXT}" font-size="96" font-weight="900" letter-spacing="-2">${esc(g.gameLabel)}</text>

      <rect x="0" y="220" width="960" height="280" rx="24" fill="#0c1424" stroke="${sideColor}" stroke-width="4"/>
      <text x="480" y="370" fill="${sideColor}" font-size="120" font-weight="900" letter-spacing="-2" text-anchor="middle">${g.side.toUpperCase()}</text>
      <text x="480" y="445" fill="${TEXT}" font-size="60" font-weight="800" text-anchor="middle">${g.bookLine.toFixed(1)}</text>

      <g transform="translate(0 560)">
        <text x="0" y="40" fill="${TEXT_DIM}" font-size="26" font-weight="800" letter-spacing="4">MODEL</text>
        <text x="0" y="120" fill="${TEXT}" font-size="80" font-weight="900">${g.modelValue.toFixed(1)}</text>

        <text x="960" y="40" fill="${TEXT_DIM}" font-size="26" font-weight="800" letter-spacing="4" text-anchor="end">EDGE</text>
        <text x="960" y="130" fill="${sideColor}" font-size="92" font-weight="900" text-anchor="end">${edgeText}</text>
      </g>
    </g>

    <text x="${W / 2}" y="${height - 60}" fill="${TEXT_DIM}" font-size="24" font-weight="600" text-anchor="middle">${esc(g.bookSource.toUpperCase())} · MODEL CONFIRMED</text>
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
    ${courtSilhouette(height)}
    <rect x="0" y="0" width="${W}" height="6" fill="${ACCENT}"/>
    <radialGradient id="g2">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.28"/>
      <stop offset="55%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
    <circle cx="${W / 2}" cy="${cy - 100}" r="${W * 0.6}" fill="url(#g2)"/>

    <text x="${W / 2}" y="${cy - 200}" fill="${TEXT_DIM}" font-size="28" font-weight="800" letter-spacing="5" text-anchor="middle">
      WANT THE FULL READ?
    </text>
    <text x="${W / 2}" y="${cy - 80}" fill="${ACCENT}" font-size="80" font-weight="900" letter-spacing="2" text-anchor="middle">
      FULL BREAKDOWN
    </text>
    <text x="${W / 2}" y="${cy + 20}" fill="${TEXT}" font-size="56" font-weight="900" text-anchor="middle">
      ${esc(scene.brandUrl)}
    </text>
    <g transform="translate(${W / 2} ${cy + 120})">
      <rect x="-280" y="0" width="560" height="92" rx="46" fill="${ACCENT}"/>
      <text x="0" y="60" fill="${BG}" font-size="32" font-weight="900" letter-spacing="2" text-anchor="middle">START 7-DAY FREE TRIAL</text>
    </g>
    <text x="${W / 2}" y="${cy + 250}" fill="${TEXT_DIM}" font-size="22" font-weight="600" text-anchor="middle">
      $14.99/mo after. Cancel anytime in one click.
    </text>
    `,
  );
}

// Common SVG wrapper — gradient background, font-family cascade, viewBox.
// The font-family on the root <svg> makes every nested <text> inherit it
// unless overridden, which is why the previous version of this file
// rendered as a blank dark-purple frame on Azure (no font-family meant
// resvg's no-font fallback dropped all text silently).
function wrapSvg(height: number, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" font-family="${FONT_FAMILY}">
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

// Fetch a remote image and return it as a data: URL so resvg can inline
// it. Same pattern as cardRenderer.ts. 5s timeout — ESPN's CDN is fast
// and we don't want the cron to hang waiting on a slow upstream.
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
