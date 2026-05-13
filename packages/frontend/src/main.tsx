import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// Sentry — error tracking. Only initialized when the DSN env var is
// set; in dev / preview without DSN, Sentry is a no-op.
import * as Sentry from "@sentry/react";
if (import.meta.env.VITE_SENTRY_DSN) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.MODE,
    integrations: [Sentry.browserTracingIntegration()],
    // 10% of transactions sampled — enough to spot perf issues without
    // burning quota. Bump when you have specific debugging needs.
    tracesSampleRate: 0.1,
    // Limit trace propagation to our own backend — sending sentry-trace
    // headers to Clerk / Stripe / PostHog can trip CORS preflight checks
    // on those services and fail otherwise-fine requests.
    tracePropagationTargets: [
      /^https:\/\/hoopsniper-api[a-z0-9-]*\.azurewebsites\.net/,
      /^http:\/\/localhost:3001/,
    ],
    // Drop noisy expected-error patterns. These fire constantly on
    // healthy production sites and would burn through the free quota:
    //   - "Failed to fetch" / "NetworkError" — user navigated away
    //     mid-request, or transient connectivity blip; not actionable.
    //   - "ClerkJS:" — Clerk's own error prefix; their SDK has internal
    //     401 retries that surface here on every sign-out.
    //   - "401" / "403" — backend auth gates working as designed.
    //   - "ResizeObserver loop limit exceeded" — benign browser noise.
    ignoreErrors: [
      "Failed to fetch",
      "NetworkError when attempting to fetch resource",
      "Load failed",
      /^ClerkJS:/,
      /^Cancelled by user/,
      "ResizeObserver loop limit exceeded",
      "ResizeObserver loop completed with undelivered notifications",
    ],
    // Strip 401/403 from /api/billing/subscription specifically — that
    // endpoint returns 401 by design when the Clerk session is still
    // initializing, and Sentry's auto-fetch instrumentation catches it.
    beforeSend(event) {
      const status = event.contexts?.response?.status_code as number | undefined;
      if (status === 401 || status === 403) return null;
      return event;
    },
    // Don't capture session replay by default — it's expensive on
    // Sentry quota. Enable selectively if you need it.
  });
}

// PostHog removed (May 2026 perf audit). The package was being
// initialized but never had a single capture call across the codebase
// — pure dead weight (~20 KB gzipped + a third-party HTTPS handshake
// on every first paint). If product analytics need to come back,
// lazy-load via `await import("posthog-js")` from a router listener
// so it doesn't gate first paint.

// Backend warm-up ping (May 2026 audit). Single fire-and-forget GET
// to /api/health on app boot. Purposes:
//   1. Wake the Azure App Service worker if it's been idle.
//   2. Establish the Prisma connection pool so the FIRST user-facing
//      request (e.g. /api/elo, /api/games/upcoming) doesn't pay the
//      cold-start tax.
// We fire AFTER React mount so it doesn't block first paint, and we
// ignore the response — this is purely a side-effect to make
// subsequent fetches fast. Errors are swallowed silently because a
// failed warm-up is acceptable; the next real request will retry.
const API_BASE = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL.replace(/\/$/, "")}/api`
  : "/api";
function warmBackend(): void {
  // Use `keepalive: true` so the request survives navigation away
  // (e.g. user immediately clicks a link). Cheap — single GET.
  fetch(`${API_BASE}/health`, { method: "GET", keepalive: true }).catch(() => {
    /* swallowed — warm-up best-effort only */
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Fire warm-up after mount — defer one tick so it doesn't compete with
// first-paint network priorities. requestIdleCallback when available,
// otherwise a 0ms setTimeout fallback for Safari (which doesn't
// implement requestIdleCallback as of May 2026).
type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void) => unknown;
};
const w = window as IdleWindow;
if (typeof w.requestIdleCallback === "function") {
  w.requestIdleCallback(warmBackend);
} else {
  setTimeout(warmBackend, 0);
}
