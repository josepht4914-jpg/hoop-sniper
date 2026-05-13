// Shared SVG / image / text utilities for every social renderer.
//
// History: cardRenderer, heroCardRenderer, reelRenderer, reelMultiFrame,
// and slideRenderer each had their own copies of three near-identical
// helpers (`esc`, `initials`, `fetchHeadshotDataUrl`). Consolidating
// here so a fix in one place propagates — previously a bug fix in
// reelRenderer's `esc` had to be mirrored to four other files manually.
//
// Anything else that ends up duplicated across renderers should land
// here too. Keep this file dependency-free (no Resvg, no Prisma) so
// it stays cheap to import.

/**
 * HTML entity escape for SVG `<text>` content and attributes. Matches
 * the most-permissive variant that was in use across renderers (all
 * five entities: &, <, >, ", '). Slightly over-escapes for body text
 * (where quotes don't need escaping) but staying consistent is worth
 * more than the 3 bytes saved.
 */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * First-name + last-name initials, uppercase. Falls back to first two
 * letters when the name is a single word. Used as the headshot fallback
 * when ESPN's CDN can't be reached or the player has no headshot URL.
 *
 * Examples:
 *   "Shai Gilgeous-Alexander" -> "SG"  (first letter of first + last token)
 *   "Aleksej Pokuševski" -> "AP"
 *   "T.J. McConnell" -> "TM"
 *   "Cade" -> "CA"
 */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * Fetch a remote image and return it as a `data:` URL so resvg can
 * inline it. Resvg can't make network requests during render —
 * anything outside the SVG source has to be embedded as base64.
 *
 * Returns null when the fetch fails (404, network blip, timeout). Caller
 * is expected to fall back to initials or a placeholder. We never throw
 * here because a missing headshot shouldn't fail an entire card render.
 *
 * Default 5s timeout: ESPN's CDN is fast under normal conditions; longer
 * than that means the cron is going to hang waiting on a slow upstream,
 * which then trips the 60s ffmpeg watchdog in reelEncoder.
 */
export async function fetchHeadshotDataUrl(
  url: string,
  options: { timeoutMs?: number } = {},
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
