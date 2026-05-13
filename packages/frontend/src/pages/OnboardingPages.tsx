// Post-checkout return pages. Stripe redirects here after the user
// completes (or cancels) Checkout.
//
//   /onboarding/success?session_id=cs_xxx — trial started or annual paid
//   /onboarding/cancel                    — user backed out
//
// We don't NEED the session_id (the webhook already updated the User
// row), but we use it as a signal that the user came from a real
// Stripe redirect. We poll /api/billing/subscription until status
// flips to trialing/active so the redirect feels instant.

import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@clerk/clerk-react";
import { Logo } from "../components/Logo";
import { track } from "../lib/analytics";

export function OnboardingSuccessPage() {
  const { getToken } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [status, setStatus] = useState<"polling" | "ready" | "error">("polling");
  const sessionId = params.get("session_id");

  useEffect(() => {
    if (!sessionId) {
      setStatus("error");
      return;
    }
    // Fire once when the user lands on the success page with a valid
    // session_id from Stripe. The actual subscription is confirmed by
    // the polling loop below, but this is the moment that maps to
    // "the customer paid" from the user's perspective.
    track("subscribe_completed");
    let cancelled = false;
    (async () => {
      // Wait briefly for Clerk session to be ready (same race we hit
      // on the landing page). 5 attempts × 300ms = up to 1.5s.
      let token: string | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        token = await getToken();
        if (token) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      if (cancelled) return;
      if (!token) {
        setStatus("error");
        return;
      }
      // PRIMARY PATH: ask the backend to confirm the checkout session
      // directly against Stripe and mirror subscription state into
      // our DB. Doesn't depend on the webhook landing — works in
      // local dev without `stripe listen` AND is a robustness backup
      // when the webhook arrives slow.
      try {
        const confirmRes = await fetch(
          `${import.meta.env.VITE_API_URL ?? ""}/api/billing/confirm-checkout`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ sessionId }),
          },
        );
        if (cancelled) return;
        if (confirmRes.ok) {
          const data = await confirmRes.json();
          if (data.hasAccess) {
            setStatus("ready");
            setTimeout(() => navigate("/dashboard"), 1200);
            return;
          }
        } else {
          // eslint-disable-next-line no-console
          console.warn(
            "[onboarding] confirm-checkout failed:",
            confirmRes.status,
            await confirmRes.json().catch(() => ({})),
          );
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("[onboarding] confirm-checkout errored:", err);
      }
      // FALLBACK: poll the subscription endpoint a few times. This
      // catches the case where confirm-checkout failed temporarily
      // but the webhook eventually arrives.
      let attempts = 0;
      const poll = async (): Promise<void> => {
        if (cancelled) return;
        attempts++;
        try {
          // Refresh token each iteration so a slow webhook doesn't
          // race a Clerk JWT expiring mid-poll.
          const freshTok = await getToken();
          const res = await fetch(
            `${import.meta.env.VITE_API_URL ?? ""}/api/billing/subscription`,
            { headers: freshTok ? { Authorization: `Bearer ${freshTok}` } : {} },
          );
          if (cancelled) return;
          // 401 specifically: the user just came back from Stripe in
          // a different tab and Clerk's session cookie is fresh. The
          // first auth attempt may race the JWKS cache. ONE retry with
          // skipCache=true clears the race; if it still fails, fall
          // through to the normal retry timer rather than treating it
          // as a definitive "no access" answer (which would error out
          // a user whose webhook DID land).
          if (res.status === 401) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const w = window as any;
            const skipTok = await w.Clerk?.session
              ?.getToken?.({ skipCache: true })
              .catch(() => null);
            if (skipTok && !cancelled) {
              const res2 = await fetch(
                `${import.meta.env.VITE_API_URL ?? ""}/api/billing/subscription`,
                { headers: { Authorization: `Bearer ${skipTok}` } },
              );
              if (!cancelled && res2.ok) {
                const d2 = await res2.json().catch(() => ({}));
                if (d2.hasAccess) {
                  setStatus("ready");
                  setTimeout(() => navigate("/dashboard"), 1200);
                  return;
                }
              }
            }
            // 401 on this iteration — schedule the next retry rather
            // than calling res.json() which would dump the error
            // envelope into `data` and silently treat hasAccess as
            // undefined. Without this guard, a transient 401 racing
            // the webhook landing made the polling loop "succeed but
            // see no access" 8 times, then strand the user on the
            // error overlay even though their subscription was active.
            if (attempts < 8) {
              setTimeout(poll, 1000);
            } else {
              setStatus("error");
            }
            return;
          }
          if (!res.ok) {
            // Other 4xx/5xx — same fall-through as before.
            if (attempts < 8) setTimeout(poll, 1000);
            else setStatus("error");
            return;
          }
          const data = await res.json().catch(() => ({}));
          if (data.hasAccess) {
            setStatus("ready");
            setTimeout(() => navigate("/dashboard"), 1200);
            return;
          }
        } catch {
          // Fall through to retry.
        }
        if (attempts < 8) {
          setTimeout(poll, 1000);
        } else {
          setStatus("error");
        }
      };
      poll();
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, getToken, navigate]);

  return (
    <div className="lfg-onboarding">
      <div className="lfg-onboarding-card">
        <div className="lfg-landing-brand" style={{ marginBottom: "1.5rem" }}>
          <Logo size={32} />
          <span>Hoop Sniper</span>
        </div>
        {status === "polling" && (
          <>
            <h1>Setting up your access…</h1>
            <p>
              Stripe is wrapping up your subscription. This takes a few seconds.
            </p>
            <div className="lfg-onboarding-spinner" />
          </>
        )}
        {status === "ready" && (
          <>
            <h1>You&apos;re in.</h1>
            <p>
              Your access starts now. Redirecting you to today&apos;s picks…
            </p>
          </>
        )}
        {status === "error" && (
          <>
            <h1>Something hiccuped</h1>
            <p>
              Your payment likely went through, but we couldn&apos;t confirm yet.
              Refresh in a minute, or contact support if this persists.
            </p>
            <Link to="/dashboard" className="lp-cta-primary">
              Go to dashboard
            </Link>
          </>
        )}
      </div>
    </div>
  );
}

export function OnboardingCancelPage() {
  return (
    <div className="lfg-onboarding">
      <div className="lfg-onboarding-card">
        <div className="lfg-landing-brand" style={{ marginBottom: "1.5rem" }}>
          <Logo size={32} />
          <span>Hoop Sniper</span>
        </div>
        <h1>Subscription not started</h1>
        <p>
          No charge. No problem. Come back anytime — your account is still here
          when you&apos;re ready.
        </p>
        {/* Send the user back to /dashboard, NOT / (landing). They're
            still signed-in (just bailed on Stripe Checkout). AuthGate
            on /dashboard will recognize they have no active sub and
            show the in-app PaywallScreen with a Retry button. The
            landing page is intentionally reserved for first-time /
            signed-out visitors per the product brief. */}
        <Link to="/dashboard" className="lp-cta-primary">
          Back to dashboard
        </Link>
      </div>
    </div>
  );
}
