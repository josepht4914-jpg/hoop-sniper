// Single source of truth for the user-facing site URL referenced by
// social posts, video frames, email footers, and Reddit drafts. Change
// here when the canonical domain switches (e.g. when a custom domain
// is wired to the Vercel frontend).
//
// Override via PUBLIC_SITE_URL env var so deploy environments can ship
// different builds without code edits. SITE_HOST is the host-only form
// for rendering inside graphics where the protocol would be noise.
//
// The URL is VALIDATED AT BOOT (not lazily): if the env override is
// malformed or uses a non-https scheme, we fail loudly here rather than
// shipping a `javascript:` or `data:` URL into a tweet body or onto a
// slide PNG. Catching this at boot is much better than catching it in
// production after Twitter has already posted the bad string.

const DEFAULT_SITE_URL = "https://hoopsniper-frontend.vercel.app";

function resolveSiteUrl(): string {
  const raw = process.env.PUBLIC_SITE_URL?.trim();
  if (!raw) return DEFAULT_SITE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `PUBLIC_SITE_URL is not a valid URL: "${raw}". Expected an https:// URL.`,
    );
  }
  // Only https. http leaks impressions through mixed-content blockers;
  // any other scheme (javascript:, data:, file:) is a content-injection
  // hazard when this string lands in a tweet or SVG.
  if (parsed.protocol !== "https:") {
    throw new Error(
      `PUBLIC_SITE_URL must use https:// (got "${parsed.protocol}"). Refusing to boot with a non-https public URL.`,
    );
  }
  return raw.replace(/\/+$/, "");
}

export const SITE_URL = resolveSiteUrl();
export const SITE_HOST = SITE_URL.replace(/^https?:\/\//, "");
export const BEST_BETS_PATH = "/best-bets";
export const SITE_BEST_BETS_URL = `${SITE_URL}${BEST_BETS_PATH}`;
export const SITE_BEST_BETS_HOST_PATH = `${SITE_HOST}${BEST_BETS_PATH}`;
