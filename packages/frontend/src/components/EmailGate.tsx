import { ReactNode, useEffect, useState } from "react";
import { identifySubscriber, postSubscriber } from "../api";
import { Logo } from "./Logo";

const STORAGE_KEY = "lfg-subscriber-email";

// Email-gate wrapper. Anyone hitting the site has to drop an email before
// they get to the rest of the app. Once captured, the email lives in
// localStorage so returning visitors skip the form. We still ping the
// server with `identify` on every reload so the operator's retention
// dashboard sees fresh `lastSeenAt` timestamps.
export function EmailGate({ children }: { children: ReactNode }) {
  // null = still figuring out, "" = need email, otherwise the captured email
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(saved)) {
        setEmail(saved);
        // Background ping so we update lastSeenAt / visits. Failing here is
        // fine — the user is already past the gate, no point blocking on a
        // network blip.
        identifySubscriber(saved).catch(() => undefined);
        return;
      }
    } catch {
      // localStorage unavailable (private mode etc.) — fall through to gate.
    }
    if (!cancelled) setEmail("");
    return () => {
      cancelled = true;
    };
  }, []);

  // First render: we haven't decided yet. Render nothing for one tick rather
  // than flashing the gate to subscribers who already passed.
  if (email === null) return null;
  if (email === "") {
    return <GateForm onAccept={(e) => setEmail(e)} />;
  }
  return <>{children}</>;
}

function GateForm({ onAccept }: { onAccept: (email: string) => void }) {
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    const cleaned = input.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
      setError("That doesn't look like a valid email — try again.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await postSubscriber(cleaned, document.referrer || "direct");
      try {
        localStorage.setItem(STORAGE_KEY, res.data.email);
      } catch {
        // best-effort; user can re-enter on next visit
      }
      onAccept(res.data.email);
    } catch (err) {
      setError((err as Error).message ?? "Couldn't save your email — try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 460,
          background: "var(--bg-elevated)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 18,
          padding: "28px 28px 24px",
          backdropFilter: "blur(20px)",
          WebkitBackdropFilter: "blur(20px)",
          boxShadow: "var(--shadow-lift)",
          position: "relative",
          overflow: "hidden",
        }}
      >
        {/* Accent glow blob — same visual language as the rest of the app. */}
        <span
          aria-hidden
          style={{
            position: "absolute",
            top: -80,
            right: -80,
            width: 240,
            height: 240,
            background:
              "radial-gradient(circle, color-mix(in srgb, var(--accent) 22%, transparent) 0%, transparent 65%)",
            pointerEvents: "none",
          }}
        />
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: 2,
            textTransform: "uppercase",
            color: "var(--accent)",
            marginBottom: 14,
            position: "relative",
          }}
        >
          <Logo size={22} style={{ filter: "drop-shadow(0 0 14px var(--accent-glow))" }} />
          Hoop Sniper · NBA Props
        </div>
        <h1
          style={{
            margin: 0,
            fontSize: "1.6rem",
            fontWeight: 800,
            letterSpacing: "-0.02em",
            lineHeight: 1.1,
            color: "var(--text-primary)",
            position: "relative",
          }}
        >
          Drop an email to get inside.
        </h1>
        <p
          style={{
            margin: "10px 0 18px",
            fontSize: 14,
            lineHeight: 1.55,
            color: "var(--text-secondary)",
            position: "relative",
          }}
        >
          Live matchup analysis, player-prop projections, and ATS grading —
          all behind a quick email. We use it to send the occasional product
          update, nothing more.
        </p>
        <form onSubmit={submit} style={{ position: "relative", display: "flex", flexDirection: "column", gap: 10 }}>
          <label
            htmlFor="lfg-gate-email"
            style={{
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: 1.4,
              textTransform: "uppercase",
              color: "var(--text-muted)",
            }}
          >
            Email address
          </label>
          <input
            id="lfg-gate-email"
            type="email"
            autoComplete="email"
            autoFocus
            required
            disabled={submitting}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="you@example.com"
            style={{
              width: "100%",
              background: "color-mix(in srgb, var(--text-primary) 6%, transparent)",
              border: "1px solid var(--border-strong)",
              borderRadius: 10,
              padding: "12px 14px",
              fontSize: 15,
              color: "var(--text-primary)",
              fontFamily: "inherit",
              outline: "none",
              transition: "border-color 150ms ease, box-shadow 150ms ease",
            }}
            onFocus={(e) => {
              e.currentTarget.style.borderColor = "var(--accent)";
              e.currentTarget.style.boxShadow = "0 0 0 3px var(--accent-glow)";
            }}
            onBlur={(e) => {
              e.currentTarget.style.borderColor = "var(--border-strong)";
              e.currentTarget.style.boxShadow = "none";
            }}
          />
          <div
            id="lfg-gate-error"
            role="alert"
            aria-live="polite"
            style={{
              minHeight: 18,
              fontSize: 12.5,
              color: "var(--danger)",
              marginTop: -2,
            }}
          >
            {error ?? ""}
          </div>
          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            aria-describedby={error ? "lfg-gate-error" : undefined}
            style={{
              marginTop: 4,
              border: "none",
              borderRadius: 10,
              padding: "12px 16px",
              fontSize: 14,
              fontWeight: 700,
              letterSpacing: 0.3,
              cursor: submitting ? "not-allowed" : "pointer",
              color: "var(--bg-base)",
              background:
                "linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 60%, var(--accent-soft)))",
              boxShadow: "0 0 18px var(--accent-glow)",
              fontFamily: "inherit",
              transition: "transform 150ms ease, box-shadow 150ms ease",
              opacity: submitting ? 0.6 : 1,
            }}
            onMouseEnter={(e) => {
              if (!submitting) e.currentTarget.style.transform = "translateY(-1px)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = "";
            }}
          >
            {submitting ? "Saving…" : "Continue →"}
          </button>
        </form>
        <p
          style={{
            margin: "16px 0 0 0",
            fontSize: 11,
            color: "var(--text-muted)",
            position: "relative",
            lineHeight: 1.6,
          }}
        >
          By entering your email you agree to receive occasional updates from
          Hoop Sniper. You can unsubscribe any time. We never sell or share your
          address.
        </p>
      </div>
    </div>
  );
}
