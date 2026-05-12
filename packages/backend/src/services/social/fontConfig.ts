// Shared Resvg font configuration. Bundling Inter TTFs directly so
// we don't depend on whatever fonts Alpine Linux ships (it ships
// approximately none, which previously made every <text> element in
// the rendered SVGs drop its glyphs and produce "empty-looking" cards).
//
// Inter is SIL OFL licensed — free to bundle and ship.
//
// Resolution: the build script (npm run build) copies src/services/
// social/assets to dist/services/social/assets after tsc, so the same
// __dirname-based path works in dev (tsx running from src/) and prod
// (node running from dist/). If the asset is missing for any reason we
// fall back to `loadSystemFonts: true` so a misconfigured deploy still
// renders something rather than crashing the renderer.

import { existsSync } from "node:fs";
import path from "node:path";

const FONT_DIR = path.join(__dirname, "assets", "fonts");
const FONT_PATHS = [
  path.join(FONT_DIR, "Inter-Regular.ttf"),
  path.join(FONT_DIR, "Inter-Bold.ttf"),
  path.join(FONT_DIR, "Inter-Black.ttf"),
];

const fontFiles = FONT_PATHS.filter((p) => {
  if (existsSync(p)) return true;
  // eslint-disable-next-line no-console
  console.warn(`[fontConfig] Missing font file: ${p}`);
  return false;
});

// Re-usable font block for `new Resvg(svg, { font: FONT_CONFIG })`.
// loadSystemFonts is true so any non-Latin glyphs (emoji) still fall
// back to OS fonts if the bundled Inter doesn't cover the codepoint.
export const RESVG_FONT_CONFIG = {
  fontFiles,
  loadSystemFonts: true,
  defaultFontFamily: "Inter",
};

// CSS font-family value to put on SVG <text> elements. Uses only
// single-word font names because SVG attribute values can't contain
// the inner double quotes that multi-word names ("Helvetica Neue",
// "Segoe UI") would need. Inter is bundled, Arial covers most
// fallback cases, sans-serif is the universal last resort.
export const FONT_FAMILY = "Inter, Arial, sans-serif";
