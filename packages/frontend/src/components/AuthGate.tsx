// Replacement for EmailGate. Three states:
//   1. Not signed in        → render landing page (signup / signin)
//   2. Signed in, no access → render upsell (re-enter checkout)
//   3. Signed in, has access → render the actual app
//
// `Has access` = subscription status is `trialing` or `active` per the
// /api/billing/subscription endpoint. We poll that on mount and after
// returning from Stripe Checkout (success URL has ?session_id).
// May 2026: pricing settled at $14.99/mo with 7-day free trial OR
// $11.99/mo billed annually. The paywall stays trial-first for new
// users (highest conversion); annual upgrade is one click in the
// Stripe customer portal post-signup.

import { ReactNode, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/clerk-react";
import { useLocation, useNavigate } from "react-router-dom";
import { track } from "../lib/analytics";

interface SubscriptionState {
  hasAccess: boolean;
  status: string | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  // True if the user has ever had a Stripe subscription (current or
  // past). Drives the paywall copy + button label so returning
  // customers see "Subscribe — $14.99/mo" instead of "Start 7-day
  // free trial" — backend won't grant them another trial anyway,
  // and showing the trial CTA used to surface as "checkout session
  // failed" when Stripe rejected the duplicate-trial request.
  hadSubscription: boolean;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const { isSignedIn, isLoaded, getToken } = useAuth();
  const [subscription, setSubscription] = useState<SubscriptionState | null>(null);
  const [loading, setLoading] = useState(true);
  // Backend-unreachable signal — distinct from "no access". When the
  // /api/billing/subscription fetch errors or aborts (30s timeout), we
  // used to silently fall through to PaywallScreen, which was misleading
  // ("subscribe!" when the truth was "server is down"). Now we surface
  // a reload prompt instead.
  const [networkError, setNetworkError] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  // Fix (May 2026 review): the subscription-check useEffect previously
  // included `getToken` in its dependency array. Clerk re-issues a new
  // function reference on each session refresh (~60s), causing the
  // entire effect to tear down and re-fire — duplicate subscription
  // requests, redundant abort timers, and visible loading flickers
  // every minute. Capture in a ref so the effect runs only on actual
  // sign-in/sign-out transitions.
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  // Cold-start signal — Azure App Service B1 takes ~30s to wake from
  // an idle period. Show a friendly "waking the server" copy after 5s
  // of waiting so users don't think the page is dead. Reset whenever
  // a fresh subscription check kicks off.
  const [coldStartHint, setColdStartHint] = useState(false);

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setColdStartHint(false);
    setNetworkError(false);
    const coldStartTimer = setTimeout(() => {
      if (!cancelled) setColdStartHint(true);
    }, 5_000);
    // Abort the fetch after 30s of waiting so a wedged backend doesn't
    // hold the loading shell forever. The 30s window covers the B1
    // cold start + Prisma connect + the Clerk lookup-or-create round
    // trip on first sight of a user.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 30_000);

    (async () => {
      try {
        // Token retry loop — right after sign-in, Clerk's `session`
        // takes 100-500ms to populate. Without this retry, AuthGate
        // fires the subscription request with NO Authorization header,
        // gets 401, falls through the `else` branch, and shows the
        // PaywallScreen to a perfectly valid trialing user. Mirrors
        // the LandingPage post-signup retry pattern.
        let token: string | null = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          token = await getTokenRef.current();
          if (token) break;
          await new Promise((r) => setTimeout(r, 300));
        }
        if (cancelled) return;
        const res = await fetch(
          `${import.meta.env.VITE_API_URL ?? ""}/api/billing/subscription`,
          {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: controller.signal,
          },
        );
        if (cancelled) return;
        if (res.ok) {
          const data = (await res.json()) as SubscriptionState;
          setSubscription(data);
        } else if (res.status === 401) {
          // Specific 401 path: try ONE more time with a forced fresh
          // token. Clerk's first issued JWT after sign-in occasionally
          // races backend Clerk verification (clock-skew on JWKS
          // fetch). Forcing skipCache mints a brand-new token and
          // typically clears the race silently.
          await new Promise((r) => setTimeout(r, 800));
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const freshTok = await (window as any).Clerk?.session
            ?.getToken?.({ skipCache: true })
            .catch(() => null);
          if (freshTok && !cancelled) {
            const res2 = await fetch(
              `${import.meta.env.VITE_API_URL ?? ""}/api/billing/subscription`,
              {
                headers: { Authorization: `Bearer ${freshTok}` },
                signal: controller.signal,
              },
            );
            if (!cancelled && res2.ok) {
              setSubscription((await res2.json()) as SubscriptionState);
              return;
            }
          }
          if (!cancelled) {
            setSubscription({
              hasAccess: false,
              status: null,
              trialEndsAt: null,
              currentPeriodEnd: null,
              hadSubscription: false,
            });
          }
        } else if (res.status >= 500) {
          // Backend is misbehaving — surface a "reload" prompt instead
          // of pretending the user has no subscription. Falling through
          // to the paywall used to mask real outages as billing issues.
          setNetworkError(true);
        } else {
          setSubscription({
            hasAccess: false,
            status: null,
            trialEndsAt: null,
            currentPeriodEnd: null,
            hadSubscription: false,
          });
        }
      } catch {
        // Fetch threw — either a network error (DNS, offline, CORS) or
        // the 30s abort timer fired. Either way the truth is "couldn't
        // reach server", not "you don't have access".
        if (cancelled) return;
        setNetworkError(true);
      } finally {
        if (!cancelled) setLoading(false);
        clearTimeout(coldStartTimer);
        clearTimeout(abortTimer);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(coldStartTimer);
      clearTimeout(abortTimer);
    };
    // getToken intentionally omitted — captured via getTokenRef above so
    // Clerk's per-refresh new function reference doesn't tear this
    // effect down every 60s.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn]);

  // Routes that don't need auth — let them render unconditionally.
  const publicPaths = new Set([
    "/",
    "/onboarding/success",
    "/onboarding/cancel",
    "/terms",
    "/privacy",
  ]);
  const isPublic = publicPaths.has(location.pathname);

  // Public paths render immediately — the landing page drives its own
  // post-signup flow (subscription check + Stripe redirect) so the
  // gate must not block it with a loading shell. Without this branch,
  // a freshly-signed-up user lands here, AuthGate fires its own
  // subscription check, and the loading shell hides the landing page
  // until that fetch resolves — making the page look frozen.
  if (isPublic) return <>{children}</>;

  // Non-public routes: wait for Clerk to load, and if signed-in, for
  // the subscription check to complete.
  if (!isLoaded || (isSignedIn && loading)) {
    return <LoadingShell coldStart={coldStartHint} />;
  }

  // Backend was unreachable — show a reload prompt rather than
  // misrepresenting the situation as a paywall block. The user
  // can hit Reload to retry from scratch.
  if (networkError) {
    return <LoadingShell networkError />;
  }

  if (!isSignedIn) {
    // Hitting a protected route without auth → land them on the
    // landing page so they can sign up. Defer the navigate to a
    // microtask so it doesn't run during render — calling navigate()
    // synchronously inside the render path triggers React's "Cannot
    // update a component while rendering" warning and can produce
    // a tight redirect loop on slow networks where the route changes
    // mid-render and re-fires this branch.
    queueMicrotask(() => navigate("/", { replace: true }));
    return <LoadingShell />;
  }

  if (!subscription?.hasAccess) {
    return <PaywallScreen subscription={subscription} />;
  }

  return <>{children}</>;
}

function LoadingShell({
  coldStart = false,
  networkError = false,
}: {
  coldStart?: boolean;
  networkError?: boolean;
}) {
  // Two variants share the same shell so the transition from "loading"
  // to "error" is visually stable — only the icon, copy, and (in error
  // mode) the reload button swap in. Styles live in styles.css so they
  // can theme-respond and respect prefers-reduced-motion.
  if (networkError) {
    return (
      <div className="lfg-loading-shell" role="alert" aria-live="assertive">
        <div className="lfg-loading-shell-inner">
          <div className="lfg-loading-error-icon" aria-hidden>
            !
          </div>
          <p className="lfg-loading-title">Couldn't reach the server</p>
          <p className="lfg-loading-hint">
            Something tripped on the way to Hoop Sniper. Reload the page — most
            outages clear in a few seconds.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="lp-cta-primary"
            style={{ marginTop: "0.25rem" }}
          >
            Reload page
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="lfg-loading-shell" role="status" aria-live="polite">
      <div className="lfg-loading-shell-inner">
        <div className="lfg-loading-spinner" aria-hidden />
        <p className="lfg-loading-title">Loading Hoop Sniper…</p>
        {coldStart && (
          <p className="lfg-loading-hint">
            Waking the server up — first visit after a quiet stretch can
            take 20–30 seconds.
          </p>
        )}
      </div>
    </div>
  );
}

function PaywallScreen({
  subscription,
}: {
  subscription: SubscriptionState | null;
}) {
  const { getToken, signOut } = useAuth();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function startCheckout() {
    setLoading(true);
    setError(null);
    track("subscribe_clicked", { source: "paywall" });
    try {
      const token = await getToken();
      const res = await fetch(
        `${import.meta.env.VITE_API_URL ?? ""}/api/billing/checkout`,
        {
          method: "POST",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        },
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.url) {
        window.location.href = data.url;
        return;
      }
      // Surface the real reason instead of silently doing nothing —
      // the previous code path `if (data.url) window.location.href = ...`
      // ran no error handler when the backend returned an error
      // envelope, leaving the user staring at an unresponsive button.
      setError(
        (typeof data.error === "string" && data.error) ||
          data.message ||
          `Checkout failed (HTTP ${res.status}). Try again or contact support.`,
      );
    } catch (err) {
      setError(`Couldn't reach the API: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  // Three branches based on subscription state. The critical one is
  // `hadSubscription` — if the user has EVER had a Stripe subscription
  // (current or past, including a cancelled trial), the backend won't
  // grant another 7-day trial. Showing the trial CTA in that case used
  // to throw "checkout session failed" when Stripe rejected the
  // duplicate-trial request. Now we render a "Subscribe — $14.99/mo"
  // button directly for returning customers, and offer the trial to
  // first-timers.
  const isReturning = subscription?.hadSubscription === true;
  const headlineText =
    subscription?.status === "past_due"
      ? "Update your payment method"
      : isReturning
        ? "Welcome back"
        : "Start your 7-day free trial";
  const bodyText =
    subscription?.status === "past_due"
      ? "Your last payment didn't go through. Update your card to keep getting picks."
      : isReturning
        ? "Subscribe for $14.99/month to keep accessing today's Best Bets and projections. Cancel anytime in one click."
        : "7 days of free access starts as soon as you check out. We collect a card so billing is seamless after — cancel inside 7 days and you pay $0.";
  const buttonText = loading
    ? "Loading…"
    : isReturning
      ? "Subscribe — $14.99/mo"
      : "Start 7-day free trial · $14.99/mo after";

  return (
    <div className="lfg-paywall">
      <div className="lfg-paywall-card">
        <h1>{headlineText}</h1>
        <p>{bodyText}</p>
        <button
          onClick={startCheckout}
          disabled={loading}
          className="lp-cta-primary lp-cta-block"
        >
          {buttonText}
        </button>
        {error && (
          <p
            role="alert"
            style={{
              marginTop: "0.75rem",
              color: "var(--lfg-error, #dc2626)",
              fontSize: "0.85rem",
              textAlign: "center",
            }}
          >
            {error}
          </p>
        )}
        <button
          onClick={() => signOut()}
          className="lfg-landing-link"
          style={{ marginTop: "1rem" }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
