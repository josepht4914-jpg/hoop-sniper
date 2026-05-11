// Billing routes — Stripe Checkout + Customer Portal + Webhook +
// subscription status read endpoint. All authenticated routes use the
// `req.requireAuth()` helper installed by registerClerkAuth — they
// 401 if no valid Clerk JWT is present.
//
// Routes:
//   POST /api/billing/checkout      — auth, returns hosted Checkout URL
//   POST /api/billing/portal        — auth, returns Customer Portal URL
//   GET  /api/billing/subscription  — auth, returns current sub status
//   POST /api/billing/webhook       — public, Stripe-signed
//
// The webhook MUST receive the raw request body so the signature check
// works. Fastify normally parses JSON automatically — we register a
// raw-text content-type for just this route.

import type { FastifyInstance } from "fastify";
import prisma from "../db";
import {
  confirmCheckoutSession,
  createCheckoutSession,
  createPortalSession,
  handleStripeWebhook,
  userHasAccess,
  verifyStripeSignature,
} from "../services/billing/stripe";
import { isAdminEmail } from "../services/auth/admin";

export async function billingRoutes(app: FastifyInstance): Promise<void> {
  // Per-route raw-body parser for the webhook. Fastify's default JSON
  // parser would otherwise re-encode the body, breaking the signature
  // check. We register a string parser SPECIFIC to this route via
  // addContentTypeParser at the route-level using config.rawBody.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      // Only stash raw body for the webhook route. For everything else,
      // try to parse as JSON normally.
      if (req.routeOptions?.url === "/webhook") {
        // @ts-expect-error — augmenting request shape inline
        req.rawBody = body;
        done(null, body);
      } else {
        try {
          const json = body.length === 0 ? null : JSON.parse(String(body));
          done(null, json);
        } catch (err) {
          done(err as Error, undefined);
        }
      }
    },
  );

  // POST /checkout — start the Stripe Checkout flow. Returns the URL
  // the frontend should window.location.href to. Tighter rate limit
  // (10 / hour / user) — checkout sessions cost Stripe API quota and
  // a single user shouldn't legitimately need more than a few per
  // session. Prevents enumeration / abuse.
  app.post("/checkout", {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: "1 hour",
        keyGenerator: (req: import("fastify").FastifyRequest) =>
          req.appUser?.id ?? req.ip,
      },
    },
  }, async (req, reply) => {
    let user;
    try {
      user = await req.requireAuth();
    } catch (err) {
      // Log specifics server-side; frontend gets a generic 401 and
      // redirects to sign-in. See comment in /subscription handler
      // below for rationale.
      req.log.warn({ err: (err as Error).message }, "billing/checkout auth failed");
      reply.code(401);
      return { error: "authentication required" };
    }
    // Read the billing cycle from the request. Default to "monthly"
    // so any old clients that don't send a cycle still work.
    const body = (req.body ?? {}) as { cycle?: string };
    const cycle: "monthly" | "yearly" =
      body.cycle === "yearly" ? "yearly" : "monthly";
    // If user already has access (active or trialing), no need to
    // checkout again. Send them to the portal instead so they can
    // manage their existing subscription.
    if (userHasAccess(user)) {
      try {
        const session = await createPortalSession(prisma, user.id);
        return { url: session.url, alreadySubscribed: true };
      } catch (err) {
        // Sanitize like the other Stripe-touching catches in this
        // file. The raw error can contain Stripe object IDs and
        // customer emails — don't echo back to the browser.
        // eslint-disable-next-line no-console
        console.error("[billing/checkout-portal-redirect]", (err as Error).message);
        reply.code(500);
        return { error: "portal session failed" };
      }
    }
    try {
      const session = await createCheckoutSession(prisma, user.id, cycle);
      return { url: session.url, cycle: session.cycle, trialOffered: session.trialOffered };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[billing/checkout]", (err as Error).message);
      reply.code(500);
      return { error: "checkout session failed" };
    }
  });

  // POST /portal — return a Customer Portal URL for managing/cancelling
  // an existing subscription. Auth required; user must already have a
  // Stripe customer record (i.e. completed at least one Checkout).
  // Same tight rate limit as /checkout — same reasoning.
  app.post("/portal", {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: "1 hour",
        keyGenerator: (req: import("fastify").FastifyRequest) =>
          req.appUser?.id ?? req.ip,
      },
    },
  }, async (req, reply) => {
    let user;
    try {
      user = await req.requireAuth();
    } catch (err) {
      // Log specifics server-side; frontend gets a generic 401 and
      // redirects to sign-in. See /subscription handler for rationale.
      req.log.warn({ err: (err as Error).message }, "billing/portal auth failed");
      reply.code(401);
      return { error: "authentication required" };
    }
    try {
      const session = await createPortalSession(prisma, user.id);
      return { url: session.url };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[billing/portal]", (err as Error).message);
      reply.code(500);
      return { error: "portal session failed" };
    }
  });

  // POST /confirm-checkout — call DIRECTLY from the /onboarding/success
  // page after Stripe redirects back. Fetches the session from Stripe,
  // mirrors subscription data into the User row, returns access
  // status. Doesn't depend on the webhook landing first — critical for
  // local dev (no webhook delivery without `stripe listen` running)
  // AND a robustness backup in production (webhook can be delayed).
  // Idempotent — calling repeatedly with the same session_id just
  // re-syncs to the latest Stripe state.
  app.post<{ Body: { sessionId?: string } }>(
    "/confirm-checkout",
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: "1 hour",
          keyGenerator: (req: import("fastify").FastifyRequest) =>
            req.appUser?.id ?? req.ip,
        },
      },
    },
    async (req, reply) => {
      let user;
      try {
        user = await req.requireAuth();
      } catch (err) {
        // Log specifics server-side; frontend gets a generic 401
        // and redirects to sign-in regardless of reason.
        req.log.warn({ err: (err as Error).message }, "billing/confirm-checkout auth failed");
        reply.code(401);
        return { error: "authentication required" };
      }
      const sessionId = req.body?.sessionId;
      if (!sessionId || typeof sessionId !== "string" || !sessionId.startsWith("cs_")) {
        reply.code(400);
        return { error: "missing or invalid sessionId" };
      }
      const result = await confirmCheckoutSession(prisma, sessionId);
      if (!result.ok) {
        // eslint-disable-next-line no-console
        console.warn(`[billing/confirm-checkout] user=${user.id} ${result.error}`);
        reply.code(400);
        return { error: result.error };
      }
      return { hasAccess: result.hasAccess };
    },
  );

  // GET /subscription — frontend polls this on app load and after
  // returning from checkout to display "Trial ends in N days" etc.
  app.get("/subscription", async (req, reply) => {
    let user;
    try {
      user = await req.requireAuth();
    } catch (err) {
      // Log specifics server-side; frontend gets a generic 401 and
      // redirects to sign-in. Previously echoed "missing bearer token"
      // / "user has no email" back to the browser, which leaked
      // implementation detail (and on 401 the frontend can't recover
      // anyway — sign-in is the only action).
      req.log.warn({ err: (err as Error).message }, "billing/subscription auth failed");
      reply.code(401);
      return { error: "authentication required" };
    }
    const access = userHasAccess(user);
    // `hadSubscription` is true once the user has ever had a Stripe
    // subscription tied to their account — the webhook sets
    // stripeSubscriptionId on first `customer.subscription.created`
    // and never clears it. The frontend uses this to decide whether
    // the paywall offers a "Start 3-day free trial" or a plain
    // "Subscribe" button: returning customers don't get a second
    // trial, so showing the trial CTA to them led to the
    // "checkout session failed" error users were hitting.
    const hadSubscription =
      !!user.stripeSubscriptionId || !!user.subscriptionStatus;
    // `isAdmin` is true when the user's email is in ADMIN_EMAILS.
    // Admins have full access without a subscription (userHasAccess
    // also short-circuits on this) — the flag is exposed to the
    // frontend purely so we can show "(admin)" UI hints if useful.
    const isAdmin = isAdminEmail(user.email);
    return {
      hasAccess: access,
      status: user.subscriptionStatus,
      trialEndsAt: user.trialEndsAt?.toISOString() ?? null,
      currentPeriodEnd: user.currentPeriodEnd?.toISOString() ?? null,
      hadSubscription,
      isAdmin,
    };
  });

  // POST /webhook — Stripe signs the body with our webhook secret.
  // We verify the signature, then dispatch to handleStripeWebhook.
  app.post("/webhook", async (req, reply) => {
    const sig = req.headers["stripe-signature"];
    if (!sig || typeof sig !== "string") {
      reply.code(400);
      return { error: "missing stripe-signature" };
    }
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      reply.code(500);
      return { error: "STRIPE_WEBHOOK_SECRET not configured" };
    }
    // Raw body stashed by the per-route content-type parser above.
    // @ts-expect-error — augmenting request shape inline
    const rawBody = req.rawBody as string | undefined;
    if (!rawBody) {
      reply.code(400);
      return { error: "no raw body — content-type parser misconfigured" };
    }
    if (!verifyStripeSignature(rawBody, sig, secret)) {
      reply.code(400);
      return { error: "signature verification failed" };
    }
    let event;
    try {
      event = JSON.parse(rawBody) as { type: string; data: { object: unknown } };
    } catch {
      reply.code(400);
      return { error: "invalid JSON" };
    }
    try {
      const result = await handleStripeWebhook(prisma, event);
      return { received: true, processed: result.processed };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[billing/webhook]", (err as Error).message);
      reply.code(500);
      return { error: "webhook handler failed" };
    }
  });
}
