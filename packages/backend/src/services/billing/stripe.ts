// Stripe integration. Three responsibilities:
//   1) Checkout session creation — turns "user clicks Subscribe" into
//      a hosted Stripe Checkout URL. Includes the 3-day trial.
//   2) Webhook event handling — mirrors Stripe subscription state into
//      our `User` table so the backend can authorize "show picks".
//   3) Customer-portal session — lets users manage / cancel their sub
//      from a hosted Stripe page (no custom UI required).
//
// Required env:
//   STRIPE_SECRET_KEY        — `sk_live_...` or `sk_test_...`
//   STRIPE_WEBHOOK_SECRET    — `whsec_...` from the webhook endpoint
//   STRIPE_PRICE_ID          — recurring price for $14.99/mo (created
//                               in the Stripe dashboard or via CLI)
//   STRIPE_PRICE_ID_YEARLY   — recurring price for ~$143.88/year
//                               (~$11.99/mo equivalent, 20% off). Optional;
//                               annual checkout disabled if unset.
//   FRONTEND_URL             — used for success/cancel redirect URLs
//
// We use Stripe's native fetch (no SDK dep) to keep the bundle small.
// The Stripe REST API is stable enough that direct fetch is fine.

import type { PrismaClient } from "@prisma/client";
import { isAdminEmail } from "../auth/admin";

const STRIPE_API = "https://api.stripe.com/v1";

function apiKey(): string {
  const k = process.env.STRIPE_SECRET_KEY;
  if (!k) throw new Error("STRIPE_SECRET_KEY is not set");
  return k;
}

// Form-encode a flat object the way Stripe expects. Nested objects use
// `parent[child]` notation. We don't need deep nesting for our calls
// so a single level is enough.
function formEncode(obj: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    params.append(k, String(v));
  }
  return params.toString();
}

async function stripeRequest<T>(
  method: "GET" | "POST",
  path: string,
  body?: Record<string, string | number | undefined>,
): Promise<T> {
  const url = `${STRIPE_API}${path}`;
  const opts: RequestInit = {
    method,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
  };
  if (body) opts.body = formEncode(body);
  const res = await fetch(url, opts);
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Stripe ${method} ${path} ${res.status}: ${errBody.slice(0, 500)}`);
  }
  return (await res.json()) as T;
}

// Create-or-fetch the Stripe customer linked to this user. We cache
// the ID on the User row so subsequent checkouts skip the create.
//
// Cross-mode safety (May 2026): when the operator switches Stripe
// modes (test → live or vice versa), customer IDs from the old mode
// are still in our DB but don't exist in the new mode's object space.
// Hitting checkout with a stale ID returns Stripe error
// `resource_missing` ("No such customer"). We detect that case here,
// log it, null the bad ID, and fall through to create a fresh
// customer. Idempotent and self-healing.
async function createNewStripeCustomer(
  prisma: PrismaClient,
  user: {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    clerkUserId: string;
  },
): Promise<string> {
  const customer = await stripeRequest<{ id: string }>("POST", "/customers", {
    email: user.email,
    name: [user.firstName, user.lastName].filter(Boolean).join(" ") || undefined,
    "metadata[user_id]": user.id,
    "metadata[clerk_user_id]": user.clerkUserId,
  });
  await prisma.user.update({
    where: { id: user.id },
    data: { stripeCustomerId: customer.id },
  });
  return customer.id;
}

export async function ensureStripeCustomer(
  prisma: PrismaClient,
  userId: string,
): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new Error(`User ${userId} not found`);
  if (user.stripeCustomerId) {
    // Verify the cached ID still exists in the current Stripe mode.
    // Most calls hit this fast path (single GET; Stripe's customer
    // retrieve is ~50ms). If Stripe returns 404 we self-heal by
    // recreating, which is critical when the operator has switched
    // Stripe modes between deploys.
    try {
      await stripeRequest<{ id: string }>(
        "GET",
        `/customers/${encodeURIComponent(user.stripeCustomerId)}`,
      );
      return user.stripeCustomerId;
    } catch (err) {
      const msg = (err as Error).message;
      if (
        msg.includes("404") ||
        msg.includes("resource_missing") ||
        msg.includes("No such customer")
      ) {
        // eslint-disable-next-line no-console
        console.warn(
          `[stripe] cached customer ${user.stripeCustomerId} not found in current mode; ` +
            `creating fresh customer for ${user.email}`,
        );
        return createNewStripeCustomer(prisma, user);
      }
      throw err;
    }
  }
  return createNewStripeCustomer(prisma, user);
}

// Create a Checkout Session for the $7.99/mo subscription.
//
// First-time subscribers get a 3-day free trial. **Returning customers
// (anyone who's had a Stripe subscription before — completed trial,
// cancelled trial, or any subscription state at all) are charged
// immediately on day 1, no second trial offered.**
//
// Why: Stripe doesn't enforce "one trial per customer" itself, so
// without this guard a user could keep cancelling + signing up to
// stack consecutive 3-day windows. The "have they had a subscription
// before" check is `user.stripeSubscriptionId !== null` — the webhook
// sets this on `customer.subscription.created` and never clears it,
// even on cancel. That's the durable signal of "ever had a sub".
//
// Returns the hosted Checkout URL — frontend redirects to it. On
// success Stripe redirects back to FRONTEND_URL/onboarding/success?
// session_id={CHECKOUT_SESSION_ID}.
export type BillingCycle = "monthly" | "yearly";

export async function createCheckoutSession(
  prisma: PrismaClient,
  userId: string,
  cycle: BillingCycle = "monthly",
): Promise<{ url: string; trialOffered: boolean; cycle: BillingCycle }> {
  const customerId = await ensureStripeCustomer(prisma, userId);
  // Two recurring prices. Monthly: $14.99 with 7-day trial. Yearly:
  // $143.88 ($11.99/mo equivalent, ~20% off), NO trial — the
  // upfront discount is the incentive, not a trial.
  const monthlyPriceId = process.env.STRIPE_PRICE_ID;
  const yearlyPriceId = process.env.STRIPE_PRICE_ID_YEARLY;
  if (!monthlyPriceId) throw new Error("STRIPE_PRICE_ID is not set");
  if (cycle === "yearly" && !yearlyPriceId) {
    throw new Error("STRIPE_PRICE_ID_YEARLY is not set — annual checkout disabled");
  }
  const priceId = cycle === "yearly" ? yearlyPriceId! : monthlyPriceId;
  const frontendUrl = process.env.FRONTEND_URL ?? "http://localhost:5173";
  // Look up the user's prior-subscription history. If they've ever
  // had a stripeSubscriptionId attached (via the webhook on
  // customer.subscription.created), they're a returning customer
  // and don't get another trial.
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { stripeSubscriptionId: true, subscriptionStatus: true },
  });
  const hasHadSubscription =
    !!user?.stripeSubscriptionId || !!user?.subscriptionStatus;
  // Trial only on monthly. Yearly is upfront — the discount IS the
  // trade-off, so layering a trial on top would dilute the funnel
  // and create awkward UX ("you get 7 days free, then we charge
  // you $143.88 for the year"). Notion / Linear / Cursor all use
  // this pattern.
  const trialOffered = cycle === "monthly" && !hasHadSubscription;

  const payload: Record<string, string | number | undefined> = {
    customer: customerId,
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": 1,
    // Require card on file (default) — without this the trial is
    // unredeemable on second sign-up. Setting "if_required" lets
    // Stripe decide based on the price's setup; "always" forces it.
    "payment_method_collection": "always",
    // Success / cancel return URLs. The session_id query param lets
    // us verify the result on the success page.
    success_url: `${frontendUrl}/onboarding/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${frontendUrl}/onboarding/cancel`,
    // Metadata for the webhook to correlate session → user, plus
    // the billing cycle so we can surface it in admin reporting.
    "metadata[user_id]": userId,
    "metadata[billing_cycle]": cycle,
    // allow_promotion_codes in case you want to issue discounts.
    allow_promotion_codes: "true",
  };

  if (trialOffered) {
    // 7-day free trial on monthly only. After 7 days the card is
    // charged $14.99. User can cancel anytime during the trial via
    // the customer portal — they won't be charged if cancelled
    // before day 7.
    payload["subscription_data[trial_period_days]"] = 7;
  }

  const session = await stripeRequest<{ id: string; url: string }>(
    "POST",
    "/checkout/sessions",
    payload,
  );
  return { url: session.url, trialOffered, cycle };
}

// Create a Customer Portal session — Stripe-hosted UI for the user to
// view invoices / update card / cancel subscription. We just hand back
// the URL and the frontend redirects.
export async function createPortalSession(
  prisma: PrismaClient,
  userId: string,
): Promise<{ url: string }> {
  const customerId = await ensureStripeCustomer(prisma, userId);
  const frontendUrl = process.env.FRONTEND_URL ?? "http://localhost:5173";
  const session = await stripeRequest<{ id: string; url: string }>(
    "POST",
    "/billing_portal/sessions",
    {
      customer: customerId,
      return_url: `${frontendUrl}/account`,
    },
  );
  return { url: session.url };
}

// Map Stripe webhook events to User row updates. Called from the
// webhook route handler. Only the subscription lifecycle events
// matter for access control:
//   customer.subscription.created     — start of trial
//   customer.subscription.updated     — trial→active, status changes
//   customer.subscription.deleted     — cancellation effective
//   invoice.payment_failed            — flag past_due
//
// Stripe also fires a checkout.session.completed event but the
// subscription event chain above is enough — checkout.completed gets
// followed by subscription.created moments later.
// Stripe moved `current_period_end` from the Subscription object to
// `items.data[i].current_period_end` in API version 2025-04-20+. Older
// API versions still emit it at the top level. We accept BOTH shapes
// so the code works regardless of which API version the Stripe account
// is on (and survives future restorations of the top-level field).
interface StripeSubscriptionPayload {
  id: string;
  customer: string;
  status: string;
  current_period_end?: number; // epoch seconds, legacy top-level field
  trial_end: number | null;
  items?: {
    data?: Array<{ current_period_end?: number }>;
  };
}

// Resolver — pulls `current_period_end` from whichever location the
// API version put it. Returns null when Stripe's payload is genuinely
// missing both (e.g. partial / incomplete subscription state).
function resolveCurrentPeriodEnd(sub: StripeSubscriptionPayload): number | null {
  if (typeof sub.current_period_end === "number") return sub.current_period_end;
  const itemEnd = sub.items?.data?.[0]?.current_period_end;
  if (typeof itemEnd === "number") return itemEnd;
  return null;
}

export async function handleStripeWebhook(
  prisma: PrismaClient,
  event: { type: string; data: { object: unknown } },
): Promise<{ processed: boolean }> {
  const obj = event.data.object as Record<string, unknown>;
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = obj as unknown as StripeSubscriptionPayload;
      const user = await prisma.user.findFirst({
        where: { stripeCustomerId: sub.customer },
      });
      if (!user) {
        // eslint-disable-next-line no-console
        console.warn(
          `[stripe-webhook] subscription ${sub.id} for unknown customer ${sub.customer}`,
        );
        return { processed: false };
      }
      const cpeWebhook = resolveCurrentPeriodEnd(sub);
      await prisma.user.update({
        where: { id: user.id },
        data: {
          stripeSubscriptionId: sub.id,
          subscriptionStatus: sub.status,
          currentPeriodEnd: cpeWebhook ? new Date(cpeWebhook * 1000) : null,
          trialEndsAt: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
        },
      });
      return { processed: true };
    }
    case "invoice.payment_failed": {
      const inv = obj as { customer: string; subscription?: string };
      if (!inv.subscription) return { processed: false };
      const user = await prisma.user.findFirst({
        where: { stripeCustomerId: inv.customer },
      });
      if (!user) return { processed: false };
      await prisma.user.update({
        where: { id: user.id },
        data: { subscriptionStatus: "past_due" },
      });
      return { processed: true };
    }
    default:
      // Other events (invoice.paid, customer.created, etc.) — no-op.
      return { processed: false };
  }
}

// Verify Stripe webhook signature. Stripe signs the raw request body
// with the webhook secret. Standard HMAC-SHA256 over `t=<ts>.<body>`.
// We do this manually rather than pulling in the Stripe SDK — saves
// ~700KB of bundle.
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string,
  toleranceSeconds = 300,
): boolean {
  // Header format: "t=1614271144,v1=abc123,v0=def456"
  const parts = signatureHeader.split(",");
  let timestamp: string | null = null;
  const v1Sigs: string[] = [];
  for (const p of parts) {
    const [k, v] = p.split("=");
    if (k === "t") timestamp = v;
    else if (k === "v1") v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;
  // Tolerance check.
  const ts = parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > toleranceSeconds) return false;
  // Compute expected signature.
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  // Constant-time compare against any v1 signature.
  for (const sig of v1Sigs) {
    if (sig.length !== expected.length) continue;
    if (timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return true;
  }
  return false;
}

// Confirm a checkout completion DIRECTLY against Stripe rather than
// waiting for the webhook. The webhook chain is the production-grade
// path (eventually consistent, retries, etc.) but local dev without
// `stripe listen` running has no webhook delivery — so the user row
// would never get its subscription data even though Stripe charged
// the card. This endpoint is called from the /onboarding/success
// page right after Stripe redirects back, ensuring the User row is
// up-to-date before we render the dashboard.
//
// Idempotent — re-running on the same session_id just overwrites
// the user row with the same values. Safe to call as many times as
// the success page polls.
interface StripeCheckoutSession {
  id: string;
  customer: string | null;
  subscription: string | null;
  payment_status: string;
  metadata: { user_id?: string };
}

export async function confirmCheckoutSession(
  prisma: PrismaClient,
  sessionId: string,
): Promise<{ ok: true; hasAccess: boolean } | { ok: false; error: string }> {
  let session: StripeCheckoutSession;
  try {
    session = await stripeRequest<StripeCheckoutSession>(
      "GET",
      `/checkout/sessions/${encodeURIComponent(sessionId)}`,
    );
  } catch (err) {
    return { ok: false, error: `failed to fetch session: ${(err as Error).message}` };
  }
  if (!session.subscription) {
    return { ok: false, error: "session has no subscription yet (checkout incomplete)" };
  }
  // Fetch the subscription directly so we have current_period_end +
  // trial_end + status. The session's `subscription` field is just
  // the ID.
  let sub: StripeSubscriptionPayload;
  try {
    sub = await stripeRequest<StripeSubscriptionPayload>(
      "GET",
      `/subscriptions/${encodeURIComponent(session.subscription)}`,
    );
  } catch (err) {
    return { ok: false, error: `failed to fetch subscription: ${(err as Error).message}` };
  }
  // Find the user by either metadata.user_id (set on session create)
  // or by stripeCustomerId. metadata is more reliable because
  // ensureStripeCustomer sets it when the customer is first created.
  const userId = session.metadata?.user_id;
  let user = userId
    ? await prisma.user.findUnique({ where: { id: userId } })
    : null;
  if (!user && session.customer) {
    user = await prisma.user.findFirst({
      where: { stripeCustomerId: session.customer },
    });
  }
  if (!user) {
    return { ok: false, error: "no matching user for this session" };
  }
  const cpe = resolveCurrentPeriodEnd(sub);
  const cpeDate = cpe ? new Date(cpe * 1000) : null;
  const trialEndsAt = sub.trial_end ? new Date(sub.trial_end * 1000) : null;
  await prisma.user.update({
    where: { id: user.id },
    data: {
      stripeCustomerId: user.stripeCustomerId ?? session.customer,
      stripeSubscriptionId: sub.id,
      subscriptionStatus: sub.status,
      // Persist null when neither shape carried the period end — better
      // to surface that than save Invalid Date and silently break access
      // checks downstream.
      currentPeriodEnd: cpeDate,
      trialEndsAt,
    },
  });
  return {
    ok: true,
    hasAccess: userHasAccess({
      email: user.email,
      subscriptionStatus: sub.status,
      trialEndsAt,
      currentPeriodEnd: cpeDate,
    }),
  };
}

// Helper used by the gate logic. Returns true if the user has access
// to paid content. Three paths to access:
//   1) Email is on the ADMIN_EMAILS allowlist (operator / owner).
//   2) Active subscription (paying user).
//   3) Currently trialing (within trial window, plus a small grace).
//
// Admin bypass added May 2026 — without this, the operator's own
// account (e.g. josepht4914@gmail.com when in ADMIN_EMAILS) would hit
// the paywall every time they tried to test the app, despite being
// the project owner. Admin status is checked first so it short-circuits
// even before the subscription state is read.
export function userHasAccess(user: {
  email?: string | null;
  subscriptionStatus: string | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
}): boolean {
  if (user.email && isAdminEmail(user.email)) return true;
  const now = Date.now();
  if (user.subscriptionStatus === "active") {
    // Defensive — if currentPeriodEnd is set and in the past, the
    // webhook hasn't caught up yet. Trust the status field.
    return true;
  }
  if (user.subscriptionStatus === "trialing") {
    if (user.trialEndsAt && user.trialEndsAt.getTime() > now) return true;
    // Trial ended but webhook hasn't moved status yet — give a small
    // grace window (up to 1 hour past trialEndsAt) to avoid flicker.
    if (user.trialEndsAt && now - user.trialEndsAt.getTime() < 3600000) return true;
    return false;
  }
  return false;
}
