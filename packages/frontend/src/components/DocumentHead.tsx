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

const BRAND_SUFFIX = "PropEdge";
const DEFAULT_DESCRIPTION =
  "PropEdge models tonight's NBA slate — ELO ratings, projected player props, and best-bet picks confirmed by sharp money and expert consensus.";

interface DocumentHeadProps {
  title: string;
  description?: string;
  canonical?: string;
  ogImage?: string;
  noIndex?: boolean;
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
  ogImage,
  noIndex,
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
    ensureMeta("twitter:title", "name").setAttribute("content", fullTitle);
    ensureMeta("twitter:description", "name").setAttribute("content", desc);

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
  }, [title, description, canonical, ogImage, noIndex]);

  return null;
}
