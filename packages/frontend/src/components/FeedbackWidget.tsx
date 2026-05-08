// Floating feedback widget. Sits bottom-right on every authed page.
// Click → modal with a category picker, optional 1-5 rating, message
// box, and submit. Anonymous-friendly: if signed in we auto-attach
// the email; if not (e.g. landing-page visitor), we ask for one in
// the form.
//
// Why a custom widget rather than Intercom/Hotjar/etc:
//   - $0 vs ~$50/mo
//   - Data stays in our DB — no third-party PII handoff
//   - Matches the rest of the design system out of the box

import { useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/clerk-react";
import { track } from "../lib/analytics";

type Category = "love" | "bug" | "idea" | "confusion" | "other";

interface CategoryOption {
  id: Category;
  label: string;
  emoji: string;
  hint: string;
}

const CATEGORIES: CategoryOption[] = [
  { id: "love", label: "Love it", emoji: "♥", hint: "Tell us what's working" },
  { id: "bug", label: "Bug", emoji: "✕", hint: "Something's broken" },
  { id: "idea", label: "Idea", emoji: "✦", hint: "Feature request" },
  { id: "confusion", label: "Confused", emoji: "?", hint: "I don't get this" },
  { id: "other", label: "Other", emoji: "·", hint: "Anything else" },
];

export function FeedbackWidget() {
  const { isSignedIn, getToken } = useAuth();
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [category, setCategory] = useState<Category>("other");
  const [rating, setRating] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement | null>(null);

  // Focus the textarea when the modal opens. Reset state when it closes.
  useEffect(() => {
    if (open) {
      // Slight delay so the modal animation runs first.
      const t = setTimeout(() => textRef.current?.focus(), 100);
      return () => clearTimeout(t);
    } else {
      // Reset for the next open. Don't clobber category/rating
      // immediately so the success state animations get to render.
      const t = setTimeout(() => {
        setSubmitted(false);
        setMessage("");
        setRating(null);
        setErr(null);
      }, 300);
      return () => clearTimeout(t);
    }
  }, [open]);

  // Close on Escape for keyboard parity with native dialogs.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    if (message.trim().length < 3) {
      setErr("Message is too short.");
      return;
    }
    if (!isSignedIn && !email.trim()) {
      setErr("Email is required so we can follow up.");
      return;
    }
    setSubmitting(true);
    try {
      const token = isSignedIn ? await getToken() : null;
      const res = await fetch(
        `${import.meta.env.VITE_API_URL ?? ""}/api/feedback`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            category,
            rating,
            message: message.trim(),
            email: email.trim() || undefined,
            pageUrl: window.location.href,
          }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErr(body.error ?? `HTTP ${res.status}`);
        setSubmitting(false);
        return;
      }
      setSubmitted(true);
      setSubmitting(false);
      track("feedback_submitted", {
        category: category ?? null,
        rating: rating ?? null,
        signedIn: !!isSignedIn,
      });
      // Auto-close after 1.6s so the user sees the confirmation.
      setTimeout(() => setOpen(false), 1600);
    } catch (caughtErr) {
      setErr((caughtErr as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="fb-trigger"
        aria-label="Send feedback"
        onClick={() => setOpen(true)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
        </svg>
        <span className="fb-trigger-label">Feedback</span>
      </button>

      {open ? (
        <div
          className="fb-scrim"
          onClick={(e) => {
            // Close only when the scrim itself is clicked, not when
            // a click bubbles up from the panel. e.target is the
            // scrim only when the user clicked outside the panel.
            if (e.target === e.currentTarget) setOpen(false);
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="fb-title"
        >
          <div className="fb-panel">
            <div className="fb-head">
              <h2 id="fb-title" className="fb-title">
                {submitted ? "Got it. Thanks." : "Send feedback"}
              </h2>
              <button
                type="button"
                className="fb-close"
                onClick={() => setOpen(false)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            {submitted ? (
              <div className="fb-success">
                <div className="fb-success-icon" aria-hidden>
                  ✓
                </div>
                <p>Your feedback was logged. We read every one.</p>
              </div>
            ) : (
              <form onSubmit={submit} className="fb-form">
                <fieldset className="fb-cats">
                  <legend className="fb-legend">What&apos;s on your mind?</legend>
                  <div className="fb-cat-grid">
                    {CATEGORIES.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setCategory(c.id)}
                        className={`fb-cat ${
                          category === c.id ? "is-active" : ""
                        }`}
                        aria-pressed={category === c.id}
                      >
                        <span className="fb-cat-emoji">{c.emoji}</span>
                        <span className="fb-cat-label">{c.label}</span>
                      </button>
                    ))}
                  </div>
                  <div className="fb-cat-hint">
                    {CATEGORIES.find((c) => c.id === category)?.hint}
                  </div>
                </fieldset>

                <label className="fb-field">
                  <span className="fb-field-label">Your message</span>
                  <textarea
                    ref={textRef}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    placeholder={
                      category === "bug"
                        ? "What broke? What were you trying to do?"
                        : category === "idea"
                          ? "What would make this better for you?"
                          : category === "love"
                            ? "What's working? Specifics help us not break it."
                            : category === "confusion"
                              ? "Where did you get stuck?"
                              : "Anything you want us to know."
                    }
                    rows={5}
                    maxLength={2000}
                    required
                    className="fb-textarea"
                  />
                  <span className="fb-field-meta">
                    {message.length}/2000
                  </span>
                </label>

                {!isSignedIn ? (
                  <label className="fb-field">
                    <span className="fb-field-label">Email (so we can reply)</span>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      required
                      className="fb-input"
                    />
                  </label>
                ) : null}

                <fieldset className="fb-rating">
                  <legend className="fb-legend">Overall (optional)</legend>
                  <div className="fb-stars">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setRating(rating === n ? null : n)}
                        className={`fb-star ${
                          rating !== null && n <= rating ? "is-on" : ""
                        }`}
                        aria-label={`${n} star${n === 1 ? "" : "s"}`}
                      >
                        ★
                      </button>
                    ))}
                  </div>
                </fieldset>

                {err ? (
                  <div className="fb-err" role="alert">
                    {err}
                  </div>
                ) : null}

                <div className="fb-actions">
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="fb-btn-secondary"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || message.trim().length < 3}
                    className="fb-btn-primary"
                  >
                    {submitting ? "Sending…" : "Send feedback"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
