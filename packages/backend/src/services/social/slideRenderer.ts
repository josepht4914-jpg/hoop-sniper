// 1080×1920 educational slide renderer. SVG → PNG via @resvg/resvg-js.
// One slide per call. The orchestrator (dailySlideshow.ts) loops it for
// the 6-8 slides in a slideshow.
//
// Visual language matches reelRenderer.ts:
//   - Navy gradient background with low-opacity court silhouette
//   - Inter Display headings with tight tracking
//   - Cyan accent + orange highlight for emphasis
//   - Hoop Sniper wordmark top-left, slot indicator top-right
//
// Each slide has up to four bands:
//   y 0-140    : header (wordmark + slot indicator)
//   y 200-720  : title (CAPS, large)
//   y 760-1040 : body (smaller, 2-4 lines)
//   y 1080-1500: viz (stat-callout / comparison / blank when "none")
//   y 1700-1920: footer (site host)
//
// The CTA slide gets a different layout — bigger URL block, tagline,
// no slot indicator — handled inside renderSlide().
//
// Why one big SVG per slide instead of compositing layers? Resvg renders
// in one pass; building the whole frame as SVG keeps the rasterization
// path simple and deterministic. The cardRenderer.ts / reelRenderer.ts
// both do the same.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { SlideContent, VizSpec } from "./educationalSlideshow";
import { SITE_HOST } from "./brand";
import { RESVG_FONT_CONFIG } from "./fontConfig";

const WIDTH = 1080;
const HEIGHT = 1920;

// Brand logo PNG — read once at module load, base64-encoded, inlined as
// a data URL in the SVG header. The canonical mark is the bar-chart
// app-icon (cyan-purple gradient on navy badge). Don't reach for the
// previously-used hand-drawn SVG markings — they don't match the brand.
const LOGO_DATA_URL: string = (() => {
  try {
    const buf = readFileSync(path.join(__dirname, "assets", "hoopsniper-logo.png"));
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[slideRenderer] hoopsniper-logo.png missing:", (err as Error).message);
    return "";
  }
})();

// Brand wordmark PNG (bars + HOOP SNIPER wordmark + NBA MODEL PICKS
// tagline) — used as the centered hero on the CTA slide instead of
// rendering the text manually. Larger / fuller visual treatment that
// matches the landing-page lockup.
const WORDMARK_DATA_URL: string = (() => {
  try {
    const buf = readFileSync(path.join(__dirname, "assets", "hoopsniper-wordmark.png"));
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[slideRenderer] hoopsniper-wordmark.png missing:", (err as Error).message);
    return "";
  }
})();

const BG = "#0b0e16";
const BG_GRAD_END = "#1a2138";
const ACCENT = "#22d3ee"; // cyan — matches reelRenderer accent
const ACCENT_HOT = "#ff7a3d"; // sport orange — used for CTA + emphasis
const COURT_LINE = "#2a3658";
const TEXT = "#f4f6fb";
const TEXT_DIM = "#aab1c5";
const TEXT_VERY_DIM = "#6c7691";
const PANEL_BORDER = "#2a3658";
const PANEL_FILL = "#121829";

// Cascaded font stack — Inter when installed, Arial fallback for Linux
// boxes that don't have Inter, generic sans-serif as last resort. Same
// pattern as reelRenderer so renders are visually consistent.
const FONT_FAMILY = "Inter, 'Helvetica Neue', Arial, sans-serif";

export interface SlideRenderContext {
  slot: number; // 0-indexed position in the deck
  total: number;
  // Headline of the slideshow — shown on every slide as a small
  // top-bar label so the viewer always knows what topic they're in.
  topicLabel: string;
}

export async function renderSlide(
  slide: SlideContent,
  ctx: SlideRenderContext,
): Promise<Buffer> {
  // Lazy import — same reason as cardRenderer / reelRenderer. Resvg's
  // native binding can crash the process at import time if the platform
  // binary is missing; deferring keeps the failure scoped.
  const { Resvg } = await import("@resvg/resvg-js");
  const svg = slide.kind === "cta" ? buildCtaSvg(slide, ctx) : buildBodySvg(slide, ctx);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: WIDTH },
    background: BG,
    font: RESVG_FONT_CONFIG,
  });
  return Buffer.from(resvg.render().asPng());
}

// Standard slide (hook / teach / apply). Title + body + viz + footer.
function buildBodySvg(slide: SlideContent, ctx: SlideRenderContext): string {
  // Title — wrap at 18 chars/line for big CAPS, max 3 lines. Title
  // font scales with line count so a short title pops and a long one
  // still fits within the title band.
  const titleLines = wrapText(slide.title, 18, 3);
  const titleFontSize = titleLines.length <= 1 ? 130 : titleLines.length === 2 ? 110 : 92;
  const titleLineHeight = titleFontSize * 1.05;
  const titleStartY = 280;

  // Body — wrap at 38 chars/line, max 4 lines. Wraps tighter than title
  // so the smaller text doesn't run rivers across the width.
  const bodyLines = wrapText(slide.body, 38, 4);
  const bodyFontSize = 40;
  const bodyLineHeight = 56;
  const bodyStartY = 760;

  // letter-spacing="-1" (was -3): resvg's text width measurement plus
  // negative letter-spacing was occasionally swallowing trailing tokens
  // ("YOU'RE LEAVING 3%" rendered as "YOU'RE LEAVING") for certain
  // glyph combinations under font fallback. -1 keeps the title tight
  // without that side-effect.
  const titleSvg = titleLines
    .map(
      (line, i) =>
        `<text x="60" y="${titleStartY + (i + 1) * titleLineHeight - titleFontSize * 0.25}" font-size="${titleFontSize}" font-weight="900" fill="${TEXT}" letter-spacing="-1">${escText(line)}</text>`,
    )
    .join("\n  ");

  const bodySvg = bodyLines
    .map(
      (line, i) =>
        `<text x="60" y="${bodyStartY + (i + 1) * bodyLineHeight}" font-size="${bodyFontSize}" font-weight="500" fill="${TEXT_DIM}">${escText(line)}</text>`,
    )
    .join("\n  ");

  const vizSvg = buildVizSvg(slide.viz, slide.kind);

  return wrapFrame({
    slotLabel: `${ctx.slot + 1}/${ctx.total}`,
    topicLabel: ctx.topicLabel,
    inner: `
      ${titleSvg}
      ${bodySvg}
      ${vizSvg}
    `,
    footerKind: "site",
  });
}

// CTA slide — the download prompt. Bigger URL block, tagline, no slot
// indicator (the viewer is at the end, the slot count would be noise).
function buildCtaSvg(slide: SlideContent, ctx: SlideRenderContext): string {
  // CTA title gets the biggest treatment — typically "DOWNLOAD HOOP SNIPER 🔒"
  // which fits on 2 lines at 140pt.
  const titleLines = wrapText(slide.title, 14, 2);
  const titleFontSize = titleLines.length <= 1 ? 150 : 130;
  const titleLineHeight = titleFontSize * 1.05;
  const titleStartY = 240;

  // Body line — the value-prop sentence. One line if possible.
  const bodyLines = wrapText(slide.body, 32, 3);
  const bodyFontSize = 42;
  const bodyLineHeight = 60;
  const bodyStartY = 640;

  const titleSvg = titleLines
    .map(
      (line, i) =>
        `<text x="540" y="${titleStartY + (i + 1) * titleLineHeight - titleFontSize * 0.25}" font-size="${titleFontSize}" font-weight="900" fill="${TEXT}" text-anchor="middle" letter-spacing="-3">${escText(line)}</text>`,
    )
    .join("\n  ");

  const bodySvg = bodyLines
    .map(
      (line, i) =>
        `<text x="540" y="${bodyStartY + (i + 1) * bodyLineHeight}" font-size="${bodyFontSize}" font-weight="500" fill="${TEXT_DIM}" text-anchor="middle">${escText(line)}</text>`,
    )
    .join("\n  ");

  // The giant URL block — bordered panel with the host centered. This
  // is the entire point of the slide; it's sized so a phone screenshot
  // is still legible.
  const urlBlockY = 1020;
  const urlBlockH = 340;
  const urlBlock = `
    <rect x="60" y="${urlBlockY}" width="960" height="${urlBlockH}" rx="40"
      fill="${PANEL_FILL}" stroke="${ACCENT_HOT}" stroke-width="6"/>
    <text x="540" y="${urlBlockY + 130}" font-size="42" font-weight="700"
      fill="${ACCENT_HOT}" text-anchor="middle" letter-spacing="6">TAP THIS LINK</text>
    <text x="540" y="${urlBlockY + 240}" font-size="56" font-weight="900"
      fill="${TEXT}" text-anchor="middle" letter-spacing="-2">${escText(SITE_HOST)}</text>
  `;

  // Closer tagline below the URL.
  const tagline = `
    <text x="540" y="1480" font-size="32" font-weight="600" fill="${TEXT_DIM}"
      text-anchor="middle" font-style="italic">${escText("Plays you can defend at the bar.")}</text>
  `;

  return wrapFrame({
    slotLabel: null, // no slot label on the CTA
    topicLabel: ctx.topicLabel,
    inner: `
      ${titleSvg}
      ${bodySvg}
      ${urlBlock}
      ${tagline}
    `,
    footerKind: "cta",
  });
}

interface FrameOpts {
  slotLabel: string | null;
  topicLabel: string;
  inner: string;
  footerKind: "site" | "cta";
}

// The shared frame chrome (background, court silhouette, glow, header,
// footer). Inner content is composed by the body / cta builders.
function wrapFrame(opts: FrameOpts): string {
  const slotEl = opts.slotLabel
    ? `<text x="1020" y="90" font-size="28" font-weight="700" fill="${TEXT_VERY_DIM}" text-anchor="end" letter-spacing="4">${escText(opts.slotLabel)}</text>`
    : "";

  const footerEl =
    opts.footerKind === "site"
      ? `
        <text x="540" y="${HEIGHT - 90}" font-size="28" font-weight="700"
          fill="${ACCENT_HOT}" text-anchor="middle" letter-spacing="4">${escText(SITE_HOST)}</text>
        <text x="540" y="${HEIGHT - 50}" font-size="22" font-weight="500"
          fill="${TEXT_VERY_DIM}" text-anchor="middle">NBA prop projections, every game day</text>
      `
      : `
        <text x="540" y="${HEIGHT - 50}" font-size="22" font-weight="500"
          fill="${TEXT_VERY_DIM}" text-anchor="middle">21+. Bet responsibly.</text>
      `;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"
  viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT_FAMILY}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${BG}"/>
      <stop offset="100%" stop-color="${BG_GRAD_END}"/>
    </linearGradient>
    <radialGradient id="glow" cx="70%" cy="20%" r="55%">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.16"/>
      <stop offset="55%" stop-color="${ACCENT}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>

  <!-- Court silhouette in the lower third (same as reelRenderer). -->
  <g transform="translate(${WIDTH / 2} 1660)" opacity="0.14"
    stroke="${COURT_LINE}" stroke-width="3" fill="none">
    <line x1="-540" y1="0" x2="540" y2="0"/>
    <rect x="-160" y="-200" width="320" height="200"/>
    <circle cx="0" cy="-200" r="120"/>
    <path d="M -440,0 L -440,-90 A 350,350 0 0 1 440,-90 L 440,0"/>
    <circle cx="0" cy="-50" r="14"/>
    <line x1="-50" y1="-40" x2="50" y2="-40" stroke-width="4"/>
  </g>

  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#glow)"/>

  <!-- Header strip: real Hoop Sniper logo PNG (bar-chart app-icon) +
       HOOP SNIPER wordmark text + topic label. Logo is inlined via base64
       so the render is self-contained. Falls back to a plain rect if
       the asset is missing. -->
  ${LOGO_DATA_URL
    ? `<image href="${LOGO_DATA_URL}" x="60" y="50" width="60" height="60" preserveAspectRatio="xMidYMid meet"/>`
    : `<rect x="60" y="50" width="60" height="60" rx="12" fill="${PANEL_BORDER}"/>`}
  <text x="135" y="92" font-size="32" font-weight="900" fill="${TEXT}"
    letter-spacing="4">HOOP SNIPER</text>
  <text x="135" y="125" font-size="18" font-weight="600"
    fill="${TEXT_VERY_DIM}" letter-spacing="3">${escText(opts.topicLabel.toUpperCase())}</text>
  ${slotEl}

  <!-- Divider under header -->
  <line x1="60" y1="170" x2="1020" y2="170"
    stroke="${PANEL_BORDER}" stroke-width="2"/>

  ${opts.inner}

  <!-- Footer -->
  ${footerEl}
</svg>`;
}

// Viz renderer — type-dispatch on the VizSpec. Each type returns an SVG
// fragment positioned in the viz band (y 1080-1500).
function buildVizSvg(viz: VizSpec, slideKind: SlideContent["kind"]): string {
  if (viz.type === "none") return "";

  const bandTop = 1080;
  const bandHeight = 420;

  if (viz.type === "stat-callout") {
    // Big number + label. Value font scales with length so a single
    // digit reads massive while a 3-word phrase still fits.
    const valueFontSize = viz.value.length <= 4 ? 220 : viz.value.length <= 8 ? 170 : 120;
    const valueColor = slideKind === "hook" ? ACCENT_HOT : ACCENT;
    return `
      <rect x="60" y="${bandTop}" width="960" height="${bandHeight}" rx="32"
        fill="${PANEL_FILL}" stroke="${PANEL_BORDER}" stroke-width="3"/>
      <text x="540" y="${bandTop + bandHeight / 2 + 30}" font-size="${valueFontSize}"
        font-weight="900" fill="${valueColor}" text-anchor="middle" letter-spacing="-4">${escText(viz.value)}</text>
      <text x="540" y="${bandTop + bandHeight - 50}" font-size="34"
        font-weight="600" fill="${TEXT_DIM}" text-anchor="middle">${escText(viz.label)}</text>
    `;
  }

  if (viz.type === "comparison") {
    // Two side-by-side panels. Left side dim (the "wrong way" usually),
    // right side accent-colored (the "right way"). Color coding is
    // intentional — left/right == bad/good in betting psychology.
    const halfW = 460;
    const gap = 40;
    return `
      <rect x="60" y="${bandTop}" width="${halfW}" height="${bandHeight}" rx="32"
        fill="${PANEL_FILL}" stroke="${PANEL_BORDER}" stroke-width="3"/>
      <text x="${60 + halfW / 2}" y="${bandTop + 90}" font-size="32"
        font-weight="700" fill="${TEXT_VERY_DIM}" text-anchor="middle" letter-spacing="4">${escText(viz.left.label.toUpperCase())}</text>
      <text x="${60 + halfW / 2}" y="${bandTop + bandHeight / 2 + 60}" font-size="76"
        font-weight="900" fill="${TEXT_DIM}" text-anchor="middle" letter-spacing="-2">${escText(viz.left.value)}</text>

      <rect x="${60 + halfW + gap}" y="${bandTop}" width="${halfW}" height="${bandHeight}" rx="32"
        fill="${PANEL_FILL}" stroke="${ACCENT_HOT}" stroke-width="4"/>
      <text x="${60 + halfW + gap + halfW / 2}" y="${bandTop + 90}" font-size="32"
        font-weight="700" fill="${ACCENT_HOT}" text-anchor="middle" letter-spacing="4">${escText(viz.right.label.toUpperCase())}</text>
      <text x="${60 + halfW + gap + halfW / 2}" y="${bandTop + bandHeight / 2 + 60}" font-size="76"
        font-weight="900" fill="${TEXT}" text-anchor="middle" letter-spacing="-2">${escText(viz.right.value)}</text>
    `;
  }

  // Exhaustiveness check — TS will error if a new VizSpec type is added
  // without handling here.
  const _exhaustive: never = viz;
  return "";
}

// Greedy word-wrap with character-budgeted lines. Returns up to maxLines
// strings, each under maxChars. If the input doesn't fit, the LAST line
// gets an ellipsis appended (or replaces the tail of the last line when
// the budget is tight). Good enough for the headlines and body text we
// render here; no SVG textLength measurement needed.
//
// Token-aware: tracks wordsConsumed as we go (rather than re-splitting
// the joined output, which counts emoji + adjacent text as separate
// tokens and miscounts). A single token longer than maxChars is hard-
// broken across lines so a long URL or compound word doesn't silently
// overflow the band.
function wrapText(input: string, maxChars: number, maxLines: number): string[] {
  if (maxLines <= 0) return [];
  const words = input.trim().split(/\s+/).filter((w) => w.length > 0);
  const lines: string[] = [];
  let cur = "";
  let wordsConsumed = 0;

  const pushAndReset = (line: string) => {
    lines.push(line);
    cur = "";
  };

  for (let i = 0; i < words.length; i++) {
    if (lines.length >= maxLines) break;
    const w = words[i];

    // Single token longer than the line budget: hard-break across as many
    // lines as needed. Avoids the previous version's silent overflow.
    if (w.length > maxChars) {
      if (cur.length > 0) pushAndReset(cur);
      let remaining = w;
      while (remaining.length > 0 && lines.length < maxLines) {
        const chunk = remaining.slice(0, maxChars);
        remaining = remaining.slice(maxChars);
        if (remaining.length === 0) {
          cur = chunk;
        } else {
          pushAndReset(chunk);
        }
      }
      wordsConsumed = i + 1;
      continue;
    }

    if (cur.length === 0) {
      cur = w;
      wordsConsumed = i + 1;
      continue;
    }
    if (cur.length + 1 + w.length <= maxChars) {
      cur += " " + w;
      wordsConsumed = i + 1;
    } else {
      pushAndReset(cur);
      if (lines.length >= maxLines) break;
      cur = w;
      wordsConsumed = i + 1;
    }
  }
  if (cur.length > 0 && lines.length < maxLines) lines.push(cur);

  // If we ran out of lines with words remaining, append an ellipsis to
  // the last line, slicing only if needed to fit. Slice at the prior
  // word boundary when possible so the ellipsis follows a clean word.
  if (lines.length === maxLines && wordsConsumed < words.length) {
    const last = lines[lines.length - 1];
    if (last.length + 3 <= maxChars) {
      lines[lines.length - 1] = last + "...";
    } else {
      const slicePoint = maxChars - 3;
      // Walk back to the last space inside the budget so the ellipsis
      // attaches to a full word rather than a mid-word fragment.
      const lastSpace = last.lastIndexOf(" ", slicePoint);
      const cut = lastSpace > slicePoint - 12 ? lastSpace : slicePoint;
      lines[lines.length - 1] = last.slice(0, cut).trimEnd() + "...";
    }
  }
  return lines;
}

function escText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
