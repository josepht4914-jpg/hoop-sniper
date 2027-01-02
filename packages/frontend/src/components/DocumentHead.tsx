import { useEffect } from "react";

// Per-route SEO/document helper. No external dependency — we just write
// directly to document.head on mount and tear down on unmount so the
// previous page's tags don't linger.
//
// Usage:
//   <DocumentHead title="Today's Best Bets" description="..." canonical="/best-bets" />
//
// `title` is appended to the brand suffix; `canonical` is resolved
// against `window.location.origin`.

const BRAND_SUFFIX = "Hoop Sniper";
const DEFAULT_DESCRIPTION =
  "Explore NBA game schedules, player projections, box scores, matchup histories and team Elo ratings.";

interface DocumentHeadProps {
  title: string;
  description?: string;
  canonical?: string;
  ogImage?: string;
  noIndex?: boolean;
  // Optional JSON-LD structured-data block for programmatic SEO. Pass
  // a Schema.org-shaped object (Person, SportsEvent, etc.) and a
  // <script type="application/ld+json"> tag is injected. Keyed by
  // `jsonLdId` so re-mounting the same page replaces (not duplicates)
  // its block. Modern Googlebot reads JSON-LD off client-rendered
  // pages, so this works without SSR — the bot runs the JS, sees the
  // block, indexes it.
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>;
  jsonLdId?: string;
}

function ensureMeta(name: string, attr: "name" | "property"): HTMLMetaElement {
  let el = document.head.querySelector<HTMLMetaElement>(
    `meta[${attr}="${name}"]`,
  );
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, name);
    document.head.appendChild(el);
  }
  return el;
}

function ensureLink(rel: string): HTMLLinkElement {
  let el = document.head.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement("link");
    el.setAttribute("rel", rel);
    document.head.appendChild(el);
  }
  return el;
}

export function DocumentHead({
  title,
  description,
  canonical,
  ogImage = "https://hoopsniper.vercel.app/hoopsniper-logo.png",
  noIndex,
  jsonLd,
  jsonLdId,
}: DocumentHeadProps): null {
  useEffect(() => {
    const fullTitle = title ? `${title} — ${BRAND_SUFFIX}` : BRAND_SUFFIX;
    const desc = description ?? DEFAULT_DESCRIPTION;
    const url =
      canonical && typeof window !== "undefined"
        ? new URL(canonical, window.location.origin).toString()
        : typeof window !== "undefined"
          ? window.location.href
          : undefined;

    document.title = fullTitle;
    ensureMeta("description", "name").setAttribute("content", desc);
    ensureMeta("og:title", "property").setAttribute("content", fullTitle);
    ensureMeta("og:description", "property").setAttribute("content", desc);
    ensureMeta("og:type", "property").setAttribute("content", "website");
    ensureMeta("og:site_name", "property").setAttribute("content", "Hoop Sniper");
    ensureMeta("twitter:title", "name").setAttribute("content", fullTitle);
    ensureMeta("twitter:description", "name").setAttribute("content", desc);
    ensureMeta("twitter:card", "name").setAttribute("content", "summary_large_image");

    if (url) {
      ensureLink("canonical").setAttribute("href", url);
      ensureMeta("og:url", "property").setAttribute("content", url);
    }

    if (ogImage) {
      ensureMeta("og:image", "property").setAttribute("content", ogImage);
      ensureMeta("twitter:image", "name").setAttribute("content", ogImage);
    }

    const robots = ensureMeta("robots", "name");
    robots.setAttribute("content", noIndex ? "noindex, nofollow" : "index, follow");

    // JSON-LD structured-data injection (May 2026 SEO pass). Keyed by
    // jsonLdId so navigating between pages of the same type (Player A
    // → Player B) replaces the block rather than stacking duplicates.
    if (jsonLd && jsonLdId) {
      const id = `lfg-jsonld-${jsonLdId}`;
      let script = document.head.querySelector<HTMLScriptElement>(
        `script[data-id="${id}"]`,
      );
      if (!script) {
        script = document.createElement("script");
        script.type = "application/ld+json";
        script.setAttribute("data-id", id);
        document.head.appendChild(script);
      }
      script.textContent = JSON.stringify(jsonLd);
    }
    return () => {
      // On unmount, clean up our JSON-LD block so the next page's tag
      // doesn't silently inherit a stale schema. ID-scoped — doesn't
      // touch any other page's block.
      if (jsonLdId) {
        const id = `lfg-jsonld-${jsonLdId}`;
        const stale = document.head.querySelector<HTMLScriptElement>(
          `script[data-id="${id}"]`,
        );
        if (stale) stale.remove();
      }
    };
  }, [title, description, canonical, ogImage, noIndex, jsonLd, jsonLdId]);

  return null;
}
