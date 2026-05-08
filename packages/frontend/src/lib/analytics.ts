// Thin analytics wrapper. Today this proxies to Vercel Analytics; if
// we ever swap providers (PostHog, Mixpanel, etc.) only this file
// changes — every callsite stays put.
//
// Pageviews are AUTO via the <Analytics /> component mounted in App.tsx.
// Core Web Vitals are AUTO via <SpeedInsights />. This file is only
// for explicit business events.
//
// Why a wrapper instead of importing `track` from @vercel/analytics
// everywhere:
//   1) One place to add provider switching, sampling, or local logging.
//   2) Strongly-typed event names — typos at callsites become tsc errors.
//   3) No-op in dev / non-Vercel hosts so we don't pollute the Vercel
//      dashboard with localhost noise.
import { track as vercelTrack } from "@vercel/analytics";

// Strongly-typed event catalog. Add new events here, then they're
// callable from anywhere via `track('event_name', { ... })`.
//
// Naming: snake_case verb_noun. Be specific (`pick_viewed` not just
// `viewed`). Avoid PII in property values — Vercel Analytics is
// privacy-first and we'd like to keep it that way.
type AnalyticsEvent =
  // ── Funnel ────────────────────────────────────────────────────────
  | "subscribe_clicked" // user clicked "Subscribe" / "Start trial"
  | "subscribe_completed" // landed on /onboarding/success after Stripe
  // ── Engagement ────────────────────────────────────────────────────
  | "pick_viewed" // user opened a specific game/matchup detail page
  | "matchup_explored" // user opened the MatchupExplorer page
  | "shot_chart_viewed" // user opened a shot chart for a player
  | "elo_team_viewed" // user opened a per-team ELO history page
  // ── Feedback ──────────────────────────────────────────────────────
  | "feedback_submitted"; // user sent feedback via the widget

// Properties allowed on event payloads. Vercel Analytics accepts
// strings, numbers, booleans, and null — no nested objects, no arrays.
type AnalyticsProperty = string | number | boolean | null;
type AnalyticsProperties = Record<string, AnalyticsProperty>;

// Track an event. No-ops cleanly when not on Vercel (e.g. local dev,
// previews without analytics enabled). Errors are swallowed so a
// transient analytics failure never breaks the user's flow.
export function track(
  event: AnalyticsEvent,
  properties?: AnalyticsProperties,
): void {
  try {
    vercelTrack(event, properties);
  } catch {
    // Don't surface — analytics is best-effort.
  }
}
