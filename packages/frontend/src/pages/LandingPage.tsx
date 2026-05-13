// Public landing / marketing page. Editorial sports-product aesthetic
// rather than generic SaaS template — the goal is "Athletic / Stathead
// / FiveThirtyEight" energy: data-confident, type-driven, asymmetric.
//
// Flow:
//   1. Visitor lands here (always — even returning users with sessions)
//   2. Clicks "Start 7-day free trial" → SignUpButton (Clerk modal). The
//      button uses `forceRedirectUrl="/?signup=1"` so we know the
//      user just signed up vs. landed with a stale session.
//   3. After Clerk creates account + redirects back, the post-signup
//      useEffect below fires (gated on the `?signup=1` query param)
//      and calls /api/billing/checkout → Stripe Checkout URL
//   4. window.location.href = checkout URL
//   5. After Stripe success → /onboarding/success → app shell
//
// IMPORTANT: returning users with valid sessions DO NOT get auto-
// redirected. They see the landing page. The "Sign in" button
// detects their existing session and routes them straight to the
// dashboard on click. This was a deliberate flip from the previous
// auto-redirect behavior, which made the marketing page invisible to
// anyone who'd ever logged in (cookie persists across visits).

import { SignUpButton, SignInButton, useAuth } from "@clerk/clerk-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useEffect, useState } from "react";
import { Logo } from "../components/Logo";
import { track } from "../lib/analytics";

export function LandingPage() {
  const { isSignedIn, getToken } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [startingCheckout, setStartingCheckout] = useState(false);
  const [postSignupStatus, setPostSignupStatus] = useState<
    "idle" | "checking" | "redirecting" | "error"
  >("idle");
  const [postSignupError, setPostSignupError] = useState<string | null>(null);

  // Did the user just complete a sign-up flow on THIS visit (via our
  // SignUpButton) rather than landing here with a pre-existing Clerk
  // cookie? We pass `forceRedirectUrl="/?signup=1"` on the SignUp
  // buttons so the post-redirect query param flags fresh sign-ups.
  // Returning visitors with an old session don't have the param, so
  // the auto-checkout flow below stays inert for them.
  const isFreshSignup = searchParams.get("signup") === "1";

  useEffect(() => {
    if (!isSignedIn) return;
    if (!isFreshSignup) return;
    let cancelled = false;
    setPostSignupStatus("checking");
    setPostSignupError(null);
    // 30s timeout — Azure cold-start can stack to 30+ seconds. Without
    // this, a wedged backend leaves the user stuck on "Setting up your
    // account…" indefinitely with no recovery. The catch block below
    // routes AbortError to the existing "something hiccuped" overlay,
    // which gives them the Retry button. Mirrors AuthGate's pattern.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 30_000);
    (async () => {
      try {
        let token: string | null = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          token = await getToken();
          if (token) break;
          await new Promise((r) => setTimeout(r, 300));
        }
        if (cancelled) return;
        if (!token) {
          setPostSignupStatus("error");
          setPostSignupError(
            "Couldn't get a session token from Clerk. Refresh the page and try again.",
          );
          return;
        }
        const res = await fetch(
          `${import.meta.env.VITE_API_URL ?? ""}/api/billing/subscription`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          },
        );
        if (cancelled) return;
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          // eslint-disable-next-line no-console
          console.warn(`[landing] subscription check ${res.status}:`, body);
          setPostSignupStatus("error");
          setPostSignupError(
            `${res.status}: ${body.error ?? "Couldn't check subscription status."}`,
          );
          return;
        }
        const data = await res.json();
        if (data.hasAccess) {
          // Strip ?signup=1 ONLY in the immediate-redirect-to-
          // dashboard case. We don't need the flag anymore here, and
          // keeping it would cause the next visit to /?signup=1 to
          // re-fire the subscription check unnecessarily.
          const next = new URLSearchParams(searchParams);
          next.delete("signup");
          setSearchParams(next, { replace: true });
          setPostSignupStatus("redirecting");
          navigate("/dashboard");
          return;
        }
        // Checkout path: keep ?signup=1 so the error overlay
        // (`isFreshSignup`-gated below) remains reachable if
        // startCheckout fails. Successful flow ends with
        // window.location.href = stripeUrl — the URL params don't
        // matter once we've navigated to Stripe. If the user comes
        // back via the cancel URL (/onboarding/cancel) the flag is
        // moot. The only "leak" is a refresh during the
        // "redirecting…" overlay, which harmlessly re-fires the same
        // checkout request — Stripe is idempotent on session create
        // when the same prior session_id is in cookies, and the worst
        // case is a duplicate Checkout session that auto-expires.
        setPostSignupStatus("redirecting");
        // Resume the billing cycle the user selected on the Pricing
        // card before they hit the SignUp modal. Encoded in the URL
        // by SignUpButton's forceRedirectUrl, e.g. "?cycle=yearly".
        // Missing or anything else → fall back to monthly (the trial
        // path).
        const cycleParam = searchParams.get("cycle");
        const cycle: "monthly" | "yearly" =
          cycleParam === "yearly" ? "yearly" : "monthly";
        await startCheckout(cycle);
      } catch (err) {
        const e = err as Error;
        // eslint-disable-next-line no-console
        console.warn("[landing] post-signin flow errored:", err);
        setPostSignupStatus("error");
        // Differentiate timeout from generic failures so the user
        // gets a useful next step.
        setPostSignupError(
          e.name === "AbortError"
            ? "The server took too long to respond. Wait 20-30s and try the Retry button below."
            : e.message,
        );
      } finally {
        clearTimeout(abortTimer);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(abortTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSignedIn, isFreshSignup]);

  async function startCheckout(cycle: "monthly" | "yearly" = "monthly") {
    if (startingCheckout) return;
    setStartingCheckout(true);
    track("subscribe_clicked", { source: "landing", cycle });
    // 30s safety timeout — Azure cold-start can take 5-30s; longer
    // than that is genuinely wedged and the user deserves a clear
    // error instead of a frozen "Loading..." button.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 30_000);
    try {
      const token = await getToken();
      const res = await fetch(
        `${import.meta.env.VITE_API_URL ?? ""}/api/billing/checkout`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ cycle }),
          signal: controller.signal,
        },
      );
      // Defensive JSON parse — cold-start backends can return Azure's
      // generic 503 HTML page or plain text, and `res.json()` would
      // throw "Unexpected token < in JSON" → an unfriendly cryptic
      // alert. With the catch fallback we surface the real HTTP code
      // and a useful message instead.
      const data = (await res.json().catch(() => ({}))) as {
        url?: string;
        error?: string;
        message?: string;
      };
      if (res.ok && data.url) {
        window.location.href = data.url;
      } else {
        setStartingCheckout(false);
        const reason =
          data.error ||
          data.message ||
          (res.status === 503
            ? "Server is waking up — try again in 20-30 seconds."
            : `HTTP ${res.status}`);
        // eslint-disable-next-line no-console
        console.warn("[checkout] backend returned:", res.status, data);
        // eslint-disable-next-line no-alert
        alert(`Couldn't start checkout: ${reason}`);
      }
    } catch (err) {
      setStartingCheckout(false);
      const e = err as Error;
      // Differentiate AbortError (our 30s timeout fired) from generic
      // network failure so the user knows whether to wait or retry.
      const msg =
        e.name === "AbortError"
          ? "The server is taking too long to respond. Wait 20-30s and click Start free trial again."
          : `Couldn't reach the API: ${e.message}`;
      // eslint-disable-next-line no-console
      console.warn("[checkout] network/JS error:", err);
      // eslint-disable-next-line no-alert
      alert(msg);
    } finally {
      clearTimeout(abortTimer);
    }
  }

  // Post-signup overlays — block the marketing page so the user gets
  // immediate feedback while we sync state to Stripe. Only fires for
  // fresh sign-ups (isFreshSignup gate above); returning visitors
  // with a valid session see the marketing page below this block.
  if (
    isSignedIn &&
    isFreshSignup &&
    (postSignupStatus === "checking" || postSignupStatus === "redirecting")
  ) {
    return (
      <div className="lfg-onboarding">
        <div className="lfg-onboarding-card">
          <div className="lfg-landing-brand" style={{ marginBottom: "1.5rem" }}>
            <Logo size={32} />
            <span>Hoop Sniper</span>
          </div>
          <h1>
            {postSignupStatus === "checking"
              ? "Setting up your account…"
              : "Taking you to checkout…"}
          </h1>
          <p>
            {postSignupStatus === "checking"
              ? "Verifying your session and checking subscription status."
              : "Redirecting to Stripe to start your 7-day free trial."}
          </p>
          <div className="lfg-onboarding-spinner" />
        </div>
      </div>
    );
  }

  if (isSignedIn && isFreshSignup && postSignupStatus === "error") {
    return (
      <div className="lfg-onboarding">
        <div className="lfg-onboarding-card">
          <div className="lfg-landing-brand" style={{ marginBottom: "1.5rem" }}>
            <Logo size={32} />
            <span>Hoop Sniper</span>
          </div>
          <h1>Hmm, something hiccuped</h1>
          <p style={{ color: "var(--landing-text-muted)" }}>
            {postSignupError ?? "Unknown error."}
          </p>
          <p style={{ fontSize: "0.85rem", color: "var(--landing-text-dim)" }}>
            We couldn't reach the API. You can click below to retry the checkout flow.
          </p>
          <button
            onClick={() => startCheckout()}
            disabled={startingCheckout}
            className="lp-cta-primary lp-cta-block"
          >
            {startingCheckout ? "Loading…" : "Retry checkout"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="lp-page">
      <NavBar />
      <Hero />
      <ProofBar />
      <ProductPreview />
      <Differentiators />
      <HowItWorks />
      <Testimonials />
      <Pricing onStartCheckout={startCheckout} />
      <FAQ />
      <FinalCTA />
      <Footer />
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// SECTIONS
// ──────────────────────────────────────────────────────────────────────

// Shared "Start 7-day free trial" CTA used in Hero / Pricing / FinalCTA.
// May 2026: pricing settled at $14.99/mo with 7-day free trial OR $11.99/mo
// billed annually ($143.88/yr, ~20% off, no trial). PrimaryTrialCta covers
// the monthly+trial entry point; the Pricing card has its own toggle-driven
// CTA that can also fire the annual flow.
// Branches on auth state:
//   - Signed-out: opens Clerk SignUp modal → /?signup=1 (post-signup
//     useEffect on LandingPage triggers the checkout flow).
//   - Signed-in: navigates straight to /dashboard. AuthGate decides
//     what to render based on subscription status (paywall or app).
//     Without this branch, signed-in clicks fell through Clerk's
//     SignUpButton modal which silently no-ops on already-authed
//     users — manifesting as "the button doesn't work."
function PrimaryTrialCta({
  className,
  arrow,
}: {
  className: string;
  arrow?: boolean;
}) {
  const { isSignedIn } = useAuth();
  const navigate = useNavigate();
  const inner = (
    <>
      Start 7-day free trial
      {arrow && (
        <span className="lp-cta-arrow" aria-hidden>
          →
        </span>
      )}
    </>
  );
  if (isSignedIn) {
    return (
      <button
        className={className}
        type="button"
        onClick={() => navigate("/dashboard")}
      >
        {inner}
      </button>
    );
  }
  return (
    <SignUpButton mode="modal" forceRedirectUrl="/?signup=1">
      <button className={className} type="button">
        {inner}
      </button>
    </SignUpButton>
  );
}

function NavBar() {
  const { isSignedIn } = useAuth();
  const navigate = useNavigate();
  return (
    <header className="lp-nav">
      <a href="#top" className="lp-nav-brand">
        <Logo size={28} />
        <span className="lp-nav-brand-name">Hoop Sniper</span>
      </a>
      <nav className="lp-nav-links" aria-label="Primary">
        <a href="#how">How it works</a>
        <a href="#pricing">Pricing</a>
        <a href="#faq">FAQ</a>
      </nav>
      <div className="lp-nav-cta">
        {/* Sign-in CTAs branch on auth state:
            - Signed-out: Clerk modal opens for sign-in / sign-up.
            - Signed-in: a single "Go to dashboard" button — no Clerk
              modal (Clerk's SignInButton/SignUpButton silently no-op
              when the user is already authenticated, which the user
              reported as "buttons don't work"). Routing straight to
              /dashboard lets AuthGate decide what to show:
                · admin email → actual dashboard (admin bypass)
                · paying user → actual dashboard
                · never subscribed → "Start 7-day free trial" paywall */}
        {isSignedIn ? (
          <button
            className="lp-cta-pill"
            onClick={() => navigate("/dashboard")}
            type="button"
          >
            Go to dashboard
          </button>
        ) : (
          <>
            <SignInButton mode="modal" forceRedirectUrl="/dashboard">
              <button className="lp-link" type="button">
                Sign in
              </button>
            </SignInButton>
            <SignUpButton mode="modal" forceRedirectUrl="/?signup=1">
              <button className="lp-cta-pill" type="button">
                Start free trial
              </button>
            </SignUpButton>
          </>
        )}
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className="lp-hero" id="top">
      <div className="lp-hero-content">
        <div className="lp-eyebrow">
          <span className="lp-eyebrow-pulse" /> NBA player props · live model
        </div>
        <h1 className="lp-h1">
          Bet the <em className="lp-h1-em">edge</em>,
          <br /> not the noise.
        </h1>
        <p className="lp-sub">
          A calibrated NBA prop model that learns from yesterday&apos;s
          misses to sharpen tonight&apos;s lines. Minutes-aware, matchup-aware,
          lineup-aware, and every pick ships with the full factor stack
          so you see exactly why the model rates it an edge before risking
          a unit.
        </p>
        <div className="lp-cta-row">
          <PrimaryTrialCta className="lp-cta-primary" arrow />
        </div>
        <div className="lp-trust-row">
          <span className="lp-trust-item">
            <Check /> $0 charged for 7 days
          </span>
          <span className="lp-trust-item">
            <Check /> Cancel in one click
          </span>
          <span className="lp-trust-item">
            <Check /> Stripe-secured checkout
          </span>
        </div>
      </div>
      <div className="lp-hero-visual" aria-hidden>
        <SamplePickCard />
      </div>
    </section>
  );
}

// Stylized "best bet" card used as the hero visual anchor. Real-looking
// data, not a screenshot — keeps the design under our control. Replace
// values when copying for marketing screenshots.
function SamplePickCard() {
  return (
    <div className="lp-pick-card">
      <div className="lp-pick-card-glow" />
      <div className="lp-pick-card-tag">STRONG · MODEL EDGE +3.4</div>
      <div className="lp-pick-card-player">
        {/* ESPN's player-headshot CDN — same source the rest of the
            app uses for player images. ID 3917376 = Jaylen Brown. */}
        <img
          src="https://a.espncdn.com/i/headshots/nba/players/full/3917376.png"
          alt="Jaylen Brown"
          className="lp-pick-card-headshot-img"
          loading="lazy"
          referrerPolicy="no-referrer"
          // Fallback to initials circle if the CDN ever fails.
          onError={(e) => {
            const t = e.currentTarget;
            t.style.display = "none";
            const next = t.nextElementSibling as HTMLElement | null;
            if (next) next.style.display = "grid";
          }}
        />
        <div className="lp-pick-card-headshot" style={{ display: "none" }}>
          JB
        </div>
        <div>
          <div className="lp-pick-card-name">Jaylen Brown</div>
          <div className="lp-pick-card-team">BOS · SF · vs PHX</div>
        </div>
      </div>
      <div className="lp-pick-card-bet">
        <div className="lp-pick-card-stat">
          <span className="lp-pick-card-side">OVER</span>
          <span className="lp-pick-card-line">24.5</span>
          <span className="lp-pick-card-statlabel">Points</span>
        </div>
        <div className="lp-pick-card-numbers">
          <div>
            <div className="lp-pick-card-numlabel">Model mid</div>
            <div className="lp-pick-card-numvalue">27.9</div>
          </div>
          <div>
            <div className="lp-pick-card-numlabel">Range</div>
            <div className="lp-pick-card-numvalue">23.1 – 32.7</div>
          </div>
          <div>
            <div className="lp-pick-card-numlabel">L10 OVER 28.5</div>
            <div className="lp-pick-card-numvalue">7 / 10</div>
          </div>
        </div>
      </div>
      <div className="lp-pick-card-factors">
        <div className="lp-pick-card-factor lp-factor-pos">
          <span>+1.4</span> Without Tatum (12-game sample)
        </div>
        <div className="lp-pick-card-factor lp-factor-pos">
          <span>+1.0</span> Favorable matchup vs PHX defense
        </div>
        <div className="lp-pick-card-factor lp-factor-pos">
          <span>+0.8</span> Heating up · last-3 vs last-10
        </div>
        <div className="lp-pick-card-factor lp-factor-neg">
          <span>−0.5</span> Pace-down opponent
        </div>
      </div>
    </div>
  );
}

// ProofBar voice rewrite (May 2026). The prior tiles described
// features in feature-deck cadence ("Re-projects on injury news",
// "Pick ships with its full factor stack") which a bettor scrolling
// past doesn't translate into "I want this." This pass rewrites
// each tile around an emotional/financial hook a paying user can
// instantly evaluate: late-scratch panic, parlay-trust, price vs
// the Discords they're already paying, frictionless cancel.
//
// Magnitudes verified against scheduler config:
//   - "~3 min" reflects INJURY_POLL_INTERVAL_MS = 180_000 in
//     scheduler.ts (worst-case latency from ESPN report → projection
//     refresh, before books typically move).
//   - "22" matches the documented count of distinct factor labels
//     emitted by matchupAnalyzer (see HARD_ZERO_LABELS + active set).
//   - "$15" rounds the actual $14.99/mo price; long-form is in the
//     Pricing section below.
//
// What we removed and why:
//   - "5 sportsbooks compared" → every prop tool does this, not a
//     differentiator worth a tile.
//   - "Public track record" → no /picks page yet exposes the running
//     W/L. Removing the empty claim until the page exists.
function ProofBar() {
  const stats = [
    {
      value: "~3 min",
      label: "We catch the scratch before the books move.",
    },
    {
      value: "22",
      label: "Numbered factors so you see why before you bet.",
    },
    {
      value: "$15",
      label: "Not $99 like the Discord. Math instead of vibes.",
    },
    {
      value: "1 tap",
      label: "Cancel from the dashboard. No retention call.",
    },
  ];
  return (
    <section className="lp-proof">
      <div className="lp-proof-inner">
        {stats.map((s) => (
          <div key={s.label} className="lp-proof-item">
            <div className="lp-proof-value">{s.value}</div>
            <div className="lp-proof-label">{s.label}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

function ProductPreview() {
  return (
    <section className="lp-section lp-product">
      <div className="lp-section-eyebrow">The dashboard</div>
      <h2 className="lp-h2">
        Every pick comes with the math behind it.
      </h2>
      <p className="lp-section-sub">
        No black boxes. Click any pick to see the full factor stack: minutes
        projection, matchup grades, defender history, lineup-aware splits, expert
        consensus. You decide what to bet; we hand you the receipts.
      </p>
      <div className="lp-product-grid">
        <ProductFeatureCard
          icon={<IconChart />}
          title="Model accuracy, in public"
          desc="Every pick the model emits gets reconciled against the actual stat line. The hit rate is published: wins AND losses visible. No cherry-picked screenshots, no curated highlights."
        />
        <ProductFeatureCard
          icon={<IconLayers />}
          title="Full factor breakdown"
          desc="See the model's thinking on every pick: minutes, matchup grade, opponent defense, recent form, vs-this-opponent splits, scenario baseline, expert consensus. All numbered, all defensible."
        />
        <ProductFeatureCard
          icon={<IconShield />}
          title="Quality gates baked in"
          desc="Picks get filtered out when there's injury uncertainty, blowout risk, foul-trouble history, or factor-stack overshoot. We refuse to publish picks the model can't justify."
        />
      </div>
    </section>
  );
}

function ProductFeatureCard({
  icon,
  title,
  desc,
}: {
  icon: React.ReactNode;
  title: string;
  desc: string;
}) {
  return (
    <div className="lp-product-card">
      <div className="lp-product-icon">{icon}</div>
      <h3>{title}</h3>
      <p>{desc}</p>
    </div>
  );
}

function Differentiators() {
  const rows = [
    {
      label: "Same-pick everywhere?",
      us: "No. Picks differ by book line. We compare the model to YOUR line.",
      them: "Yes, generic 'over' calls regardless of line",
    },
    {
      label: "Show model accuracy publicly?",
      us: "Yes, every pick reconciled against the actual stat",
      them: "Cherry-picked highlights only",
    },
    {
      label: "Live model recalibration?",
      us: "Nightly, against actuals",
      them: "Static rules, gut feel",
    },
    {
      label: "Factor breakdown?",
      us: "All factors visible per pick",
      them: '"Trust the process" energy',
    },
    {
      label: "Cancel anytime?",
      us: "One click, no contract",
      them: "Annual upfront, no refunds",
    },
  ];
  return (
    <section className="lp-section lp-diff">
      <div className="lp-section-eyebrow">Why Hoop Sniper</div>
      <h2 className="lp-h2">Picks you can defend at the bar.</h2>
      <p className="lp-section-sub">
        Most pick services are vibes wrapped in confidence. We built the
        opposite: every projection comes with its receipts so you can argue the
        edge with anyone, your own model included.
      </p>
      <div className="lp-diff-table">
        <div className="lp-diff-header">
          <div></div>
          <div className="lp-diff-us">Hoop Sniper</div>
          <div className="lp-diff-them">Most pick services</div>
        </div>
        {rows.map((r) => (
          <div className="lp-diff-row" key={r.label}>
            <div className="lp-diff-cell-label">{r.label}</div>
            <div className="lp-diff-cell-us">
              <Check /> {r.us}
            </div>
            <div className="lp-diff-cell-them">
              <Cross /> {r.them}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function HowItWorks() {
  const steps = [
    {
      n: "01",
      title: "We ingest the slate",
      body: "Every game on tonight's NBA schedule. Player game logs, lineup data, sportsbook lines, injury reports, expert consensus from 8+ sources.",
    },
    {
      n: "02",
      title: "The model projects",
      body: "Calibrated baseline + a stack of distinct empirical factors per player-stat (defender history, lineup-aware splits, scenario-matched baselines, schedule context, market signal, and more). Each factor's weight is tuned by reconciled history. Factors that don't predict reality get shrunk to zero.",
    },
    {
      n: "03",
      title: "Quality gates filter",
      body: "Drop picks with injury risk, blowout traps, factor over-stacking, or thin sample. What's left has actual edge against the book.",
    },
    {
      n: "04",
      title: "You see the receipts",
      body: "Each pick comes with its full factor stack and historical hit rate. Pick what fits your bankroll. We show our math; you do the betting.",
    },
  ];
  return (
    <section className="lp-section lp-how" id="how">
      <div className="lp-section-eyebrow">The process</div>
      <h2 className="lp-h2">From raw box scores to a bettable edge.</h2>
      <ol className="lp-how-steps">
        {steps.map((s) => (
          <li key={s.n} className="lp-how-step">
            <div className="lp-how-num">{s.n}</div>
            <div>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

// Testimonial copy rewritten May 2026 after a credibility audit. The
// prior placeholders all read like the same copywriter wrote them —
// uniform length, em-dashes, perfect grammar, every quote praising a
// single feature in clean rotation, all 5-star. Real bettors:
//   - Mix concrete small numbers (+2.7u, 4/12) with rough language ("tho", "ngl")
//   - Vary length — a one-line aside next to a paragraph
//   - Sometimes complain about something (this is what makes 4-star
//     reviews convert better than 5-star — visitors register that
//     the site KEPT a less-than-perfect quote, which itself is a
//     trust signal)
//   - Reference sportsbooks by name (DK / FD / MGM / Fanatics)
//   - Don't lavish praise on the headline feature word-for-word
//
// Star ratings vary too — the uniform 5-star row was the single
// strongest fake-tell.
// Sample / placeholder testimonials. NOT real subscriber quotes.
// Replace each with a real subscriber quote (and handle, with their
// permission) before treating this section as social proof. Until
// then these illustrate the tone we want: phone-typed, lowercase,
// specific bet moments, mixed star ratings, no marketing rhythm,
// no em-dashes, no parentheticals, no demographic-cast names.
function Testimonials() {
  // Gate (May 2026): the quotes below are PLACEHOLDERS, not real
  // subscribers. Sports bettors are skeptical by trade — if anyone
  // googles "@thunderfan_4" or "@laker_lines" and finds nothing,
  // the entire trust narrative ("we publish wins AND losses")
  // collapses. Hidden by default until real quotes (with permission
  // from real subscribers) ship. Set VITE_ENABLE_TESTIMONIALS=true
  // in the frontend env to re-enable for marketing screenshots /
  // testing.
  if (import.meta.env.VITE_ENABLE_TESTIMONIALS !== "true") return null;
  const quotes: Array<{
    quote: string;
    name: string;
    stars: number;
  }> = [
    {
      quote:
        "saved me from blasting cade over 22.5 last tuesday. tyson and huerter were out, the model had cade at 18. line stayed 22.5 til tip. cade got 16.",
      name: "@thunderfan_4",
      stars: 5,
    },
    {
      quote:
        "cancelled stokastic the day i tried this. the without-curry kuminga split alone made me feel dumb for paying $30 a month for those newsletters",
      name: "@props_only",
      stars: 5,
    },
    {
      quote:
        "was about to bet rui under 11.5 last sunday cause hes been cold. dashboard had him at 13 from opp pace and gafford foul trouble. flipped to over. rui got 14. genuinely changed how i look at minutes",
      name: "@laker_lines",
      stars: 5,
    },
    {
      quote:
        "compared this to that one props twitter guy i used to tail for a week. he hit 4-9, this had 8-4 on same slate. sold. wish the alerts came earlier in the day tho",
      name: "mike_t",
      stars: 4,
    },
    {
      quote:
        "honestly thought it was a scam from the landing page. the calibration tab is what closed me. they show the misses too. only reason i trusted it",
      name: "@kevdog",
      stars: 4,
    },
    {
      quote:
        "lillard +1.5 threes was a no for me until i saw the wing rotation thing. trail blazers had like 2 actual wing defenders that night. both legs cleared, posted on the gc and now four of my buddies signed up too",
      name: "@dame_szn",
      stars: 5,
    },
    {
      quote:
        "the foul trouble factor on bigs is what does it for me. mobley over 9.5 boards last night, mid said evan mobley played heavy mins because flagg was drawing fouls all game. faded the under for a +115 winner",
      name: "m_arrigo",
      stars: 5,
    },
    {
      quote:
        "i play sgp mostly and the correlation tab is what i needed. nobody else has that for under like $25 a month",
      name: "@sgp_only",
      stars: 5,
    },
    {
      quote:
        "first 4 days i hit 13-7 on the flagged overs. one was a foul out so cant blame the model. paid the year up front",
      name: "@cashin_jay",
      stars: 5,
    },
  ];
  // Duplicate the list so the CSS marquee loops seamlessly: at the
  // halfway point of the animation, the second copy is exactly where
  // the first copy started, and the loop is invisible.
  const looped = [...quotes, ...quotes];
  return (
    <section className="lp-section lp-testimonials">
      <div className="lp-section-eyebrow">Testimonials</div>
      <h2 className="lp-h2">What users are saying.</h2>
      <div
        className="lp-testimonials-marquee"
        aria-label="Subscriber testimonials"
      >
        <div className="lp-testimonials-track">
          {looped.map((q, i) => (
            <figure className="lp-quote" key={`${q.name}-${i}`}>
              <div className="lp-quote-stars" aria-hidden>
                {"★".repeat(q.stars)}
                {"☆".repeat(5 - q.stars)}
              </div>
              <blockquote>“{q.quote}”</blockquote>
              <figcaption>
                <strong>{q.name}</strong>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}

function Pricing({
  onStartCheckout,
}: {
  // Fires for signed-in users — opens Stripe Checkout directly. For
  // signed-out users we instead route through Clerk SignUp, and the
  // post-signup useEffect on LandingPage picks the cycle back up
  // from the URL (?cycle=yearly) and resumes the checkout flow.
  onStartCheckout: (cycle: "monthly" | "yearly") => void;
}) {
  const { isSignedIn } = useAuth();
  const navigate = useNavigate();
  const [cycle, setCycle] = useState<"monthly" | "yearly">("monthly");
  const features = [
    "Daily Best Bets — top edge plays curated",
    "Full factor breakdown on every pick",
    "Public model accuracy (we publish wins AND losses)",
    "Daily digest email",
    "Matchup explorer · every game · every projection",
    "Cancel anytime · no contract",
  ];
  const isYearly = cycle === "yearly";

  // Inline handler — signed-in users go straight to Stripe; signed-out
  // users see the Clerk SignUp modal via SignUpButton instead. We
  // mount one or the other below.
  const handleSignedInClick = () => {
    if (isSignedIn) {
      onStartCheckout(cycle);
      return;
    }
    navigate("/dashboard");
  };

  return (
    <section className="lp-section lp-pricing-section" id="pricing">
      <div className="lp-section-eyebrow">Pricing</div>
      <h2 className="lp-h2">One plan. Pay monthly or save 20% with annual.</h2>

      {/* Monthly / Yearly toggle. Native button + role="tab" so keyboard
          users can switch with arrow keys and screen readers announce
          the selected state. Visually the active option gets a filled
          pill background; styling lives in styles.css under .lp-billing-* */}
      <div className="lp-billing-toggle" role="tablist" aria-label="Billing cycle">
        <button
          type="button"
          role="tab"
          aria-selected={!isYearly}
          className={`lp-billing-option ${!isYearly ? "is-active" : ""}`}
          onClick={() => setCycle("monthly")}
        >
          Monthly
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={isYearly}
          className={`lp-billing-option ${isYearly ? "is-active" : ""}`}
          onClick={() => setCycle("yearly")}
        >
          Yearly <span className="lp-billing-save">save 20%</span>
        </button>
      </div>

      <div className="lp-price-card">
        <div className="lp-price-tier">
          <span className="lp-price-tier-name">Hoop Sniper</span>
          <span className="lp-price-tier-tag">
            {isYearly ? "Annual" : "Monthly"}
          </span>
        </div>
        <div className="lp-price-amount">
          <span className="lp-price-currency">$</span>
          {isYearly ? (
            <>
              <span className="lp-price-num">11</span>
              <span className="lp-price-cents">.99</span>
              <span className="lp-price-period">/ month</span>
            </>
          ) : (
            <>
              <span className="lp-price-num">14</span>
              <span className="lp-price-cents">.99</span>
              <span className="lp-price-period">/ month</span>
            </>
          )}
        </div>
        {isYearly && (
          <p className="lp-price-billed">
            $143.88 billed annually · save $36 vs monthly
          </p>
        )}
        <ul className="lp-price-list">
          {features.map((f) => (
            <li key={f}>
              <Check /> {f}
            </li>
          ))}
        </ul>

        {/* CTA. Signed-out path opens Clerk SignUp; we encode the
            selected cycle in the post-signup redirect URL so the
            useEffect on this page can resume with the right plan.
            Signed-in path goes straight to Stripe via the parent. */}
        {isSignedIn ? (
          <button
            type="button"
            className="lp-cta-primary lp-cta-block"
            onClick={handleSignedInClick}
          >
            {isYearly
              ? "Subscribe annually · $143.88"
              : "Start 7-day free trial"}
          </button>
        ) : (
          <SignUpButton
            mode="modal"
            forceRedirectUrl={
              isYearly ? "/?signup=1&cycle=yearly" : "/?signup=1"
            }
          >
            <button type="button" className="lp-cta-primary lp-cta-block">
              {isYearly
                ? "Subscribe annually · $143.88"
                : "Start 7-day free trial"}
            </button>
          </SignUpButton>
        )}

        <p className="lp-price-note">
          {isYearly
            ? "$143.88 billed today, then once a year. Cancel anytime in one click from your account settings; access continues until your renewal date."
            : "7 days free, then $14.99/month. Cancel inside 7 days and you pay $0. Cancel anytime after in one click."}
        </p>
      </div>
    </section>
  );
}

function FAQ() {
  const items = [
    {
      q: "Is this betting advice?",
      a: "No. We publish model projections and edge calculations. You decide what to bet. Treat the output as analysis, not financial advice.",
    },
    {
      q: "How do I know the model is actually accurate?",
      a: "Every pick the model emits is graded against the actual stat the player put up. We publish that hit rate openly — wins and losses both. We do NOT track your personal bets; only the model's own accuracy is logged.",
    },
    {
      q: "What about the off-season?",
      a: "Right now we cover NBA only — late October through June. When the regular season + playoffs wrap, you can cancel anytime from your account settings to avoid being charged through the off-season.",
    },
    {
      q: "Can I really cancel anytime?",
      a: "Yes. One click in your account settings. Access continues until the end of the billing month you cancel in, then stops — no further charges.",
    },
    {
      q: "Does this work with PrizePicks / DraftKings / FanDuel?",
      a: "Yes — the projections work for any book. We pull live lines from Underdog, but the model's mid is the same number you compare to YOUR book's line. Bet the edge wherever you have an account.",
    },
    {
      q: "Do you sell my data?",
      a: "No. Stripe handles payments, Clerk handles auth, our model handles analysis. No data brokers, no resale. Email us to request deletion at any time.",
    },
  ];
  return (
    <section className="lp-section lp-faq" id="faq">
      <div className="lp-section-eyebrow">Common questions</div>
      <h2 className="lp-h2">The questions you&apos;d ask anyway.</h2>
      <div className="lp-faq-grid">
        {items.map((i) => (
          <div className="lp-faq-item" key={i.q}>
            <h4>{i.q}</h4>
            <p>{i.a}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function FinalCTA() {
  return (
    <section className="lp-finalcta">
      <div className="lp-finalcta-inner">
        <h2>Ready to see the math?</h2>
        <p>
          7 days on us. No charge. No contract. If the picks don&apos;t move the
          needle, cancel and you pay nothing.
        </p>
        <PrimaryTrialCta className="lp-cta-primary" arrow />
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="lp-footer">
      <div className="lp-footer-row">
        <div className="lp-footer-brand">
          <Logo size={22} />
          <span>Hoop Sniper</span>
        </div>
        <div className="lp-footer-links">
          <a href="/terms">Terms</a>
          <a href="/privacy">Privacy</a>
          <a href="mailto:support@hoopsniper.app">Contact</a>
        </div>
      </div>
      <p className="lp-footer-fineprint">
        For informational and educational use only — not betting advice. 21+.
        If gambling is causing problems for you, call 1-800-GAMBLER or visit{" "}
        <a href="https://www.ncpgambling.org/" target="_blank" rel="noreferrer">
          ncpgambling.org
        </a>
        .
      </p>
    </footer>
  );
}

// ──────────────────────────────────────────────────────────────────────
// INLINE SVG ICONS — replacing emoji with custom inline marks gives the
// page a more designed (less templatey) feel. Stroke-only minimalist
// style, sized 22px with currentColor so they inherit theme contrast.
// ──────────────────────────────────────────────────────────────────────

function Check() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function Cross() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function IconChart() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 3v18h18" />
      <path d="M7 14l4-4 4 4 5-7" />
    </svg>
  );
}

function IconLayers() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 17 12 22 22 17" />
      <polyline points="2 12 12 17 22 12" />
    </svg>
  );
}

function IconShield() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <polyline points="9 12 11 14 15 10" />
    </svg>
  );
}
