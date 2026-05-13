// Renders the X post image: a 1200×700 PNG card with player headshot,
// big OVER/UNDER call-out, last-10 bar chart with the prop line drawn over
// it, and 2-3 compressed factor chips on the right side.
//
// Layout is divided into clean horizontal bands so nothing overlaps:
//   Y 0-6:    top accent bar
//   Y 30-65:  header (brand left, matchup+tip right)
//   Y 110-340: player section (headshot circle + name + team + pick callout)
//   Y 360-410: model projection summary (single line, full width)
//   Y 440-660: bottom row — chart bars on the LEFT (760w),
//              factor chips on the RIGHT (380w)
//   Y 670-695: footer (URL + line source)
//
// Implementation: hand-built SVG → rasterized to PNG via @resvg/resvg-js.
//
// Note: @resvg/resvg-js loads platform-specific native bindings at
// require time. If the runtime platform's binding isn't installed,
// just `import`-ing this module crashes the whole process at boot
// (every transitive importer up the chain dies before serving any
// traffic). We use a lazy dynamic import inside the render function
// so the failure is scoped to the actual social-card render path.
// If a Linux deploy ever ships without `@resvg/resvg-js-linux-x64-gnu`,
// the rest of the API stays online and only social-card generation
// returns a 500 — much better than a full server crash.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { SelectedPick } from "./pickSelector";
import { SITE_HOST } from "./brand";
import { RESVG_FONT_CONFIG } from "./fontConfig";

const WIDTH = 1200;
// Bumped from 700 to 760 so the wider/taller WHY THE EDGE chips can render
// their full 2-line detail wrap without spilling into the footer band.
// X's recommended tweet image dimensions are 1200×675 (16:9) but the
// platform accepts up to 1600 width — taller is fine.
const HEIGHT = 760;

// Brand palette — pulled from the site's CSS vars so the card feels on-brand.
const BG = "#0b0e16";
const BG_GRADIENT_END = "#161b29";
const ACCENT = "#7c5cff";
const ACCENT_SOFT = "#9580ff";
const TEXT = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const TEXT_VERY_DIM = "#6c7691";
const BORDER = "#2a2f44";
const OVER_GREEN = "#36c896";
const UNDER_RED = "#ff6b6b";

// Brand logo — the canonical app-icon style (bar chart inside a navy
// rounded square). Read from disk once at module load, base64-encoded,
// embedded inline as a data URL so the SVG render is self-contained and
// doesn't depend on the renderer reaching out for assets at run time.
// Previously this header rendered a hand-drawn SVG chevron-piercing-a-
// line mark that didn't match the actual brand identity (the bars).
// May 2026: switched to the real PNG so social cards match the favicon,
// landing page, and store badges.
const LOGO_DATA_URL: string = (() => {
  try {
    const buf = readFileSync(path.join(__dirname, "assets", "hoopsniper-logo.png"));
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch (err) {
    // Don't crash module load if the asset's missing — fall back to an
    // empty string and the SVG will render a placeholder rect in its
    // place. Logged so the missing-asset case is visible in deploys.
    // eslint-disable-next-line no-console
    console.warn("[cardRenderer] hoopsniper-logo.png missing:", (err as Error).message);
    return "";
  }
})();

export async function renderPickCard(pick: SelectedPick): Promise<Buffer> {
  // Lazy import — see comment at top of file. Loading the native
  // binding at function call time (rather than module load time)
  // keeps a missing platform binary from crashing the whole server.
  const { Resvg } = await import("@resvg/resvg-js");
  const headshotDataUrl = pick.player.headshotUrl
    ? await fetchHeadshotDataUrl(pick.player.headshotUrl)
    : null;
  const svg = buildSvg(pick, headshotDataUrl);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG,
    font: RESVG_FONT_CONFIG,
  });
  return Buffer.from(resvg.render().asPng());
}

function buildSvg(pick: SelectedPick, headshotDataUrl: string | null): string {
  const sideLabel = pick.side === "over" ? "OVER" : "UNDER";
  const sideColor = pick.side === "over" ? OVER_GREEN : UNDER_RED;
  const tierColor =
    pick.strengthTier === "strong" ? "#7c5cff" :
    pick.strengthTier === "moderate" ? "#5a8dff" :
    "#aab1c5";
  const tierLabel = pick.strengthTier.toUpperCase();

  const factors = (pick.factors ?? [])
    .filter((f) => f.label && Number.isFinite(f.delta))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 3);

  const chartSvg = buildBarChartSvg(pick);
  const factorChipsSvg = buildFactorChips(factors);

  // Headshot — circle clipped, with accent ring. Falls back to initials when
  // we don't have a URL (custom-added players).
  const headshotEl = headshotDataUrl
    ? `<image href="${escapeAttr(headshotDataUrl)}" x="60" y="120" width="220" height="220" preserveAspectRatio="xMidYMid slice" clip-path="url(#headshotClip)"/>`
    : `<rect x="60" y="120" width="220" height="220" rx="110" fill="${BORDER}"/><text x="170" y="245" font-family="Inter, Arial, sans-serif" font-size="36" fill="${TEXT_DIM}" text-anchor="middle">${escapeText(initials(pick.player.name))}</text>`;

  // Edge string — short and unambiguous so it fits on one line cleanly.
  const edgeText = `${pick.edge >= 0 ? "+" : ""}${pick.edge.toFixed(1)}`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRADIENT_END}"/>
    </linearGradient>
    <linearGradient id="accentGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${ACCENT}"/>
      <stop offset="100%" stop-color="${ACCENT_SOFT}"/>
    </linearGradient>
    <clipPath id="headshotClip">
      <circle cx="170" cy="230" r="110"/>
    </clipPath>
  </defs>

  <!-- Background -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bgGrad)"/>

  <!-- Top accent bar -->
  <rect x="0" y="0" width="${WIDTH}" height="6" fill="url(#accentGrad)"/>

  <!-- Header band: Hoop Sniper logo (real PNG app-icon, bar-chart in navy
       badge) + wordmark on the left, matchup + tip-time on the right.
       Logo is inlined via base64 so the render is self-contained. The
       previous hand-drawn chevron-piercing-line mark didn't match the
       brand identity. -->
  ${LOGO_DATA_URL
    ? `<image href="${LOGO_DATA_URL}" x="60" y="32" width="48" height="48" preserveAspectRatio="xMidYMid meet"/>`
    : `<rect x="60" y="32" width="48" height="48" rx="10" fill="${BORDER}"/>`}
  <text x="120" y="62" font-family="Inter, Arial, sans-serif" font-size="24" font-weight="800" fill="${TEXT}" letter-spacing="1">HOOP SNIPER</text>
  <text x="${WIDTH - 60}" y="62" font-family="Inter, Arial, sans-serif" font-size="20" font-weight="500" fill="${TEXT_DIM}" text-anchor="end">${escapeText(pick.matchup)} · ${escapeText(formatTipTime(pick.gameDate))}</text>

  <!-- Player headshot ring -->
  <circle cx="170" cy="230" r="113" fill="none" stroke="${ACCENT}" stroke-width="3"/>
  ${headshotEl}

  <!-- Player name + team (right of headshot) -->
  <text x="320" y="180" font-family="Inter, Arial, sans-serif" font-size="44" font-weight="800" fill="${TEXT}">${escapeText(pick.player.name)}</text>
  <text x="320" y="215" font-family="Inter, Arial, sans-serif" font-size="20" font-weight="500" fill="${TEXT_DIM}">${escapeText(pick.player.teamAbbr)}</text>

  <!-- Big OVER/UNDER call-out (rectangle to the right of headshot) -->
  <rect x="320" y="240" width="510" height="92" rx="12" fill="${BG}" stroke="${BORDER}" stroke-width="1"/>
  <text x="345" y="298" font-family="Inter, Arial, sans-serif" font-size="48" font-weight="900" fill="${sideColor}">${sideLabel}</text>
  <text x="${pick.side === "over" ? 510 : 540}" y="298" font-family="Inter, Arial, sans-serif" font-size="48" font-weight="700" fill="${TEXT}">${pick.bookLine.toFixed(1)}</text>
  <text x="${pick.side === "over" ? 620 : 650}" y="298" font-family="Inter, Arial, sans-serif" font-size="32" font-weight="600" fill="${TEXT_DIM}">${escapeText(pick.statLabel)}</text>

  <!-- Strength tier pill (right of callout) -->
  <rect x="860" y="252" width="170" height="50" rx="25" fill="${tierColor}"/>
  <text x="945" y="285" font-family="Inter, Arial, sans-serif" font-size="22" font-weight="800" fill="#0b0e16" text-anchor="middle" letter-spacing="2">${tierLabel}</text>

  <!-- Model projection band (Y 360-410) — its own row, no chart overlap -->
  <text x="60" y="385" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600" fill="${TEXT_DIM}" letter-spacing="2">MODEL PROJECTION</text>
  <text x="280" y="385" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600" fill="${TEXT_DIM}" letter-spacing="2">RANGE</text>
  <text x="440" y="385" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600" fill="${TEXT_DIM}" letter-spacing="2">EDGE VS LINE</text>
  <text x="60" y="415" font-family="Inter, Arial, sans-serif" font-size="28" font-weight="800" fill="${TEXT}">${pick.modelMid.toFixed(1)}</text>
  <text x="280" y="415" font-family="Inter, Arial, sans-serif" font-size="22" font-weight="600" fill="${TEXT}">${pick.modelLow.toFixed(1)} – ${pick.modelHigh.toFixed(1)}</text>
  <text x="440" y="415" font-family="Inter, Arial, sans-serif" font-size="28" font-weight="800" fill="${pick.edge >= 0 ? OVER_GREEN : UNDER_RED}">${escapeText(edgeText)}</text>

  <!-- Bottom row: chart on the left, factor chips on the right -->
  ${chartSvg}
  ${factorChipsSvg}

  <!-- Footer -->
  <text x="60" y="${HEIGHT - 20}" font-family="Inter, Arial, sans-serif" font-size="14" fill="${TEXT_VERY_DIM}">${SITE_HOST} · NBA prop projections</text>
  <text x="${WIDTH - 60}" y="${HEIGHT - 20}" font-family="Inter, Arial, sans-serif" font-size="14" fill="${TEXT_VERY_DIM}" text-anchor="end">Line: ${escapeText(pick.bookSource)}</text>
</svg>`;
}

function buildBarChartSvg(pick: SelectedPick): string {
  // Chart frame: lives in the bottom-LEFT of the card. The right column is
  // reserved for the factor chips so we make the chart 740px wide.
  const chartX = 60;
  const chartTitleY = 460;
  const chartY = 480;
  const chartW = 700; // leaves room for the prop-line label + a gap before the WHY THE EDGE chips
  const chartH = 180;
  const games = pick.recentGames.slice(0, 10).reverse(); // oldest left, newest right

  if (games.length === 0) {
    return `
      <text x="${chartX}" y="${chartTitleY}" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600" fill="${TEXT_DIM}" letter-spacing="1.5">RECENT FORM</text>
      <text x="${chartX}" y="${chartY + 30}" font-family="Inter, Arial, sans-serif" font-size="16" fill="${TEXT_DIM}">No recent game logs available.</text>
    `;
  }

  // Compute Y range. We give the bars 25% headroom over both the line AND
  // the max value so the prop-line label has room to breathe at the top.
  const maxBar = Math.max(...games.map((g) => g.value));
  const yMax = Math.max(1, Math.max(pick.bookLine, maxBar) * 1.3);
  const labelTopPad = 22; // reserve space above bars for the value labels
  const innerH = chartH - labelTopPad - 6;
  const slotW = (chartW - 20) / games.length;
  const barW = slotW - 10;

  // Draw bars first, then the prop line on top.
  let bars = "";
  for (let i = 0; i < games.length; i++) {
    const g = games[i];
    const h = (g.value / yMax) * innerH;
    const x = chartX + 10 + i * slotW;
    const y = chartY + chartH - h;
    const color = g.value >= pick.bookLine ? OVER_GREEN : UNDER_RED;
    bars += `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="3" fill="${color}" opacity="0.9"/>`;
    bars += `<text x="${x + barW / 2}" y="${y - 6}" font-family="Inter, Arial, sans-serif" font-size="13" font-weight="600" fill="${TEXT}" text-anchor="middle">${formatBarLabel(g.value)}</text>`;
  }

  // Prop line — horizontal dashed line at the bookLine. The label sits in
  // the LEFT margin (outside the bars) so it doesn't obscure any data.
  const lineY = chartY + chartH - (pick.bookLine / yMax) * innerH;
  const propLine = `
    <line x1="${chartX}" y1="${lineY}" x2="${chartX + chartW}" y2="${lineY}" stroke="${ACCENT}" stroke-width="2" stroke-dasharray="6,4"/>
  `;
  // Right-side label with line value — placed OUTSIDE the chart frame.
  const lineLabel = `
    <rect x="${chartX + chartW + 6}" y="${lineY - 14}" width="86" height="28" rx="6" fill="${ACCENT}"/>
    <text x="${chartX + chartW + 49}" y="${lineY + 5}" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="700" fill="#0b0e16" text-anchor="middle">${pick.bookLine.toFixed(1)} ${escapeText(pick.statLabel)}</text>
  `;

  // Title — sits clearly above the chart with full breathing room.
  const title = `
    <text x="${chartX}" y="${chartTitleY}" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600" fill="${TEXT_DIM}" letter-spacing="1.5">LAST ${games.length} GAMES · ${escapeText(pick.statLabel)}</text>
  `;

  return `${title}${bars}${propLine}${lineLabel}`;
}

function buildFactorChips(factors: Array<{ label: string; delta: number; detail: string }>): string {
  if (factors.length === 0) return "";
  const startX = 870;
  const titleY = 460;
  const startY = 478;
  // Wider chip (was 280) + taller (was 62) so the detail row can wrap to a
  // second line when it doesn't fit on one. This handles the long capper-
  // style details ("Vs OKC: 28.3 PPG over 4 games (season 22.2, +6.1).")
  // that were getting cut at "(seaso..." in the prior single-line layout.
  const chipW = 310;
  const chipH = 78;
  const deltaColW = 60;
  const labelMaxChars = Math.floor((chipW - 30 - deltaColW - 8) / 7.5); // ~28 chars
  const detailLineMaxChars = Math.floor((chipW - 30 - 12) / 6.0); // ~44 chars per line
  let out = `<text x="${startX}" y="${titleY}" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600" fill="${TEXT_DIM}" letter-spacing="1.5">WHY THE EDGE</text>`;
  for (let i = 0; i < factors.length; i++) {
    const f = factors[i];
    const y = startY + i * (chipH + 10);
    const sign = f.delta >= 0 ? "+" : "";
    const color = f.delta >= 0 ? OVER_GREEN : UNDER_RED;
    const detailLines = wrapText(f.detail, detailLineMaxChars, 2);
    const detailTspans = detailLines
      .map((line, idx) =>
        `<tspan x="${startX + 30}" dy="${idx === 0 ? 0 : 16}">${escapeText(line)}</tspan>`,
      )
      .join("");
    out += `
      <rect x="${startX}" y="${y}" width="${chipW}" height="${chipH}" rx="8" fill="${BG}" stroke="${BORDER}" stroke-width="1"/>
      <circle cx="${startX + 16}" cy="${y + 22}" r="5" fill="${color}"/>
      <text x="${startX + 30}" y="${y + 26}" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="700" fill="${TEXT}">${escapeText(truncate(f.label, labelMaxChars))}</text>
      <text x="${startX + chipW - 12}" y="${y + 26}" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="800" fill="${color}" text-anchor="end">${sign}${f.delta.toFixed(1)}</text>
      <text y="${y + 46}" font-family="Inter, Arial, sans-serif" font-size="12" font-weight="500" fill="${TEXT_DIM}">${detailTspans}</text>
    `;
  }
  return out;
}

// Word-wrap a string to N lines of maxChars each, adding ellipsis on the
// last line if there's overflow. Splits on spaces; long unbreakable runs
// fall back to mid-word truncation. Designed for chip detail rows.
function wrapText(s: string, maxChars: number, maxLines: number): string[] {
  if (s.length <= maxChars) return [s];
  const words = s.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    const next = current ? `${current} ${w}` : w;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    // Current line is full. Push it and start a new one with this word.
    if (current) lines.push(current);
    current = w;
    if (lines.length === maxLines - 1) {
      // We're on the last allowed line — include as much of the remaining
      // text as fits, then ellipsis.
      const remainingStart = words.indexOf(w);
      const remaining = words.slice(remainingStart).join(" ");
      lines.push(
        remaining.length <= maxChars
          ? remaining
          : remaining.slice(0, maxChars - 1) + "…",
      );
      return lines;
    }
  }
  if (current) lines.push(current);
  return lines;
}

async function fetchHeadshotDataUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") ?? "image/png";
    return `data:${contentType};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

function formatBarLabel(v: number): string {
  return v % 1 === 0 ? v.toFixed(0) : v.toFixed(1);
}

function formatTipTime(date: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Chicago",
    hour12: true,
  }).format(date) + " CT";
}
