import { useState, useEffect, useRef } from "react";

// One-click share affordance. Tries the native Web Share API first
// (iOS / Android / modern Chromium desktop) — that's the one-tap
// "share sheet" users actually use. Falls back to a dropdown of
// platform-intent URLs when navigator.share isn't available
// (notably: Firefox desktop, older Edge, and Safari < 16 in some
// configs).
//
// Why this matters for marketing: every share by a real user goes
// to their followers — distribution we can't buy or fake. The page
// is already SEO-tagged with OpenGraph (handled by DocumentHead),
// so the rendered share card on the receiving end shows the player
// headshot + summary automatically.

interface ShareButtonProps {
  // Short text the share dialog pre-fills (tweet body, message body, etc.).
  // Keep under 240 chars — Twitter's intent URL truncates around there.
  text: string;
  // Canonical URL to share. Required so the receiving platform can build
  // an OpenGraph preview. Pass the full https://hoopsniper.app/... URL.
  url: string;
  // Optional title for the native Web Share dialog. Defaults to the
  // text. Ignored by the fallback intent URLs (they only use text + url).
  title?: string;
  // Optional aria-label / tooltip override. Defaults to "Share".
  label?: string;
  // Optional accent color. Defaults to var(--accent). Used as the
  // button's idle border tint on hover.
  tColor?: string;
}

export function ShareButton({ text, url, title, label, tColor }: ShareButtonProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Close the fallback dropdown on outside click / Escape so it
  // doesn't sit open forever after a user changes their mind.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onClick);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const accent = tColor ?? "var(--accent)";

  const handleClick = async () => {
    // Prefer the native share sheet. The Web Share API requires a
    // user gesture (the button click counts) and HTTPS — both are
    // satisfied here.
    if (typeof navigator !== "undefined" && "share" in navigator) {
      try {
        await (navigator as Navigator & {
          share: (data: { title?: string; text: string; url: string }) => Promise<void>;
        }).share({ title: title ?? text, text, url });
        return;
      } catch {
        // User cancelled or platform rejected — fall through to the
        // dropdown so they still have a way to share.
      }
    }
    setOpen((v) => !v);
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setManualCopy(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setManualCopy(true);
    }
  };

  // Intent URL builders — these are the platforms' documented
  // "compose new post" deep links. None require an API key or app
  // approval; the platform handles auth in the user's browser.
  const intents = {
    x: `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`,
    bluesky: `https://bsky.app/intent/compose?text=${encodeURIComponent(`${text} ${url}`)}`,
    threads: `https://threads.net/intent/post?text=${encodeURIComponent(`${text} ${url}`)}`,
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`,
    reddit: `https://www.reddit.com/submit?url=${encodeURIComponent(url)}&title=${encodeURIComponent(text)}`,
    sms: `sms:?&body=${encodeURIComponent(`${text} ${url}`)}`,
  };

  return (
    <div ref={ref} style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        onClick={handleClick}
        aria-label={label ?? "Share"}
        title={label ?? "Share"}
        style={{
          appearance: "none",
          background: "transparent",
          border: `1px solid var(--surface-border)`,
          color: "var(--text-secondary)",
          fontSize: "0.78rem",
          fontWeight: 600,
          padding: "6px 12px",
          borderRadius: 8,
          cursor: "pointer",
          fontFamily: "inherit",
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          transition: "border-color 120ms ease, color 120ms ease, background 120ms ease",
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.borderColor = accent;
          e.currentTarget.style.color = "var(--text-primary)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.borderColor = "var(--surface-border)";
          e.currentTarget.style.color = "var(--text-secondary)";
        }}
      >
        <span aria-hidden style={{ fontSize: "0.95rem", lineHeight: 1 }}>↗</span>
        <span>Share</span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Share to"
          style={{
            position: "absolute",
            top: "calc(100% + 6px)",
            right: 0,
            zIndex: 50,
            minWidth: 180,
            background: "var(--surface)",
            border: "1px solid var(--surface-border)",
            borderRadius: 10,
            boxShadow: "var(--shadow-lift)",
            padding: 4,
            display: "flex",
            flexDirection: "column",
            gap: 1,
          }}
        >
          {/* Glyphs use double-struck Unicode letters (𝕏 𝔹 𝕣) where the platform has a
              one-letter brand, with restrained mono symbols for the rest. Kept consistent
              so the share menu reads as a system, not a sticker pack. */}
          <ShareItem href={intents.x} label="X (Twitter)" emoji="𝕏" />
          <ShareItem href={intents.bluesky} label="Bluesky" emoji="𝔹" />
          <ShareItem href={intents.threads} label="Threads" emoji="◎" />
          <ShareItem href={intents.facebook} label="Facebook" emoji="f" />
          <ShareItem href={intents.reddit} label="Reddit" emoji="𝕣" />
          <ShareItem href={intents.sms} label="Text message" emoji="✉" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void copyLink();
            }}
            style={{
              appearance: "none",
              background: "transparent",
              border: "none",
              color: "var(--text-primary)",
              fontSize: "0.82rem",
              fontWeight: 500,
              padding: "8px 10px",
              borderRadius: 6,
              cursor: "pointer",
              fontFamily: "inherit",
              display: "flex",
              alignItems: "center",
              gap: 8,
              textAlign: "left",
              width: "100%",
              transition: "background 120ms ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "var(--surface-alt)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
            }}
          >
            <span aria-hidden style={{ width: 16, textAlign: "center" }}>
              {copied ? "✓" : "🔗"}
            </span>
            <span>{copied ? "Copied!" : "Copy link"}</span>
          </button>
          {manualCopy && <label style={{ padding: 8, fontSize: "0.8rem" }}>
            Select and copy this link
            <input readOnly autoFocus value={url} onFocus={e => e.currentTarget.select()}
              style={{ width: "100%", boxSizing: "border-box" }} />
          </label>}
        </div>
      )}
    </div>
  );
}

function ShareItem({ href, label, emoji }: { href: string; label: string; emoji: string }) {
  // Open in a new tab for web intents so the user doesn't lose the
  // Hoop Sniper page they're sharing from. `sms:` URLs are still handled
  // safely — browsers route them to the system handler regardless of
  // target.
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      role="menuitem"
      style={{
        color: "var(--text-primary)",
        fontSize: "0.82rem",
        fontWeight: 500,
        padding: "8px 10px",
        borderRadius: 6,
        textDecoration: "none",
        display: "flex",
        alignItems: "center",
        gap: 8,
        transition: "background 120ms ease",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--surface-alt)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
      }}
    >
      <span aria-hidden style={{ width: 16, textAlign: "center" }}>{emoji}</span>
      <span>{label}</span>
    </a>
  );
}
