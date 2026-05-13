// Clerk authentication. Verifies the JWT bearer token Clerk's
// frontend SDK sends with each request, looks up (or creates) the
// matching User row, and exposes a Fastify decorator so route
// handlers can read `req.user`.
//
// Clerk's session JWTs are signed with a per-instance JWKS key set
// rotated periodically. We fetch the JWKS once on boot and cache it
// for 24h — the key rotation cadence is days, not hours, so this is
// safe and avoids a JWKS roundtrip per request.
//
// Required env:
//   CLERK_SECRET_KEY        — sk_test_... or sk_live_...
//   CLERK_PUBLISHABLE_KEY   — pk_test_... or pk_live_... (used to
//                              derive the issuer URL for JWKS lookup)

import type { FastifyInstance, FastifyRequest } from "fastify";
import { createPublicKey, KeyObject, verify as cryptoVerify } from "node:crypto";
import prisma from "../../db";

interface JwksKey {
  kid: string;
  kty: string;
  alg: string;
  use: string;
  n: string; // RSA modulus, base64url
  e: string; // RSA exponent, base64url
}

let cachedJwks: { keys: JwksKey[]; fetchedAt: number } | null = null;
const JWKS_TTL_MS = 24 * 60 * 60 * 1000;

// Decode the Clerk frontend instance URL from the publishable key.
// Clerk publishable keys embed the frontend API URL after the prefix:
// pk_test_<base64-url-of-domain>.<random>
function clerkFrontendApiUrl(): string {
  const pk = process.env.CLERK_PUBLISHABLE_KEY;
  if (!pk) throw new Error("CLERK_PUBLISHABLE_KEY is not set");
  const stripped = pk.replace(/^pk_(test|live)_/, "").split(".")[0];
  // Decode base64url → utf8.
  const decoded = Buffer.from(stripped, "base64url").toString("utf8");
  // Some Clerk libs append `$` — strip it.
  const cleaned = decoded.replace(/\$$/, "");
  return `https://${cleaned}`;
}

async function fetchJwks(): Promise<JwksKey[]> {
  const now = Date.now();
  if (cachedJwks && now - cachedJwks.fetchedAt < JWKS_TTL_MS) {
    return cachedJwks.keys;
  }
  const url = `${clerkFrontendApiUrl()}/.well-known/jwks.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Clerk JWKS fetch ${res.status}`);
  const json = (await res.json()) as { keys: JwksKey[] };
  cachedJwks = { keys: json.keys, fetchedAt: now };
  return json.keys;
}

function jwksKeyToPublicKey(k: JwksKey): KeyObject {
  // Convert JWK → PEM-compatible KeyObject. Node 18+ supports JWK
  // import directly via createPublicKey({ key, format: "jwk" }).
  // Node's typings expect JsonWebKey shape — cast through unknown.
  return createPublicKey({
    key: k as unknown as import("node:crypto").JsonWebKey,
    format: "jwk",
  });
}

interface ClerkJwtPayload {
  sub: string; // Clerk user ID (user_xxx)
  iss: string;
  aud?: string | string[];
  azp?: string; // Authorized Party — the originating frontend origin
  exp: number;
  nbf?: number; // Not-before — token is invalid before this time
  email?: string;
  // Standard Clerk session claims (varies by template):
  // first_name, last_name, etc. — only available if the JWT template
  // includes them. By default we'd just have `sub` and re-fetch
  // user details via the Clerk API on first signup.
}

// Verify a Clerk session JWT and return the decoded payload. Throws on
// invalid/expired/wrong-issuer tokens.
export async function verifyClerkJwt(token: string): Promise<ClerkJwtPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed JWT");
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as {
    kid: string;
    alg: string;
  };
  const payload = JSON.parse(
    Buffer.from(payloadB64, "base64url").toString("utf8"),
  ) as ClerkJwtPayload;

  // Expiry check first — cheap.
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < nowSec) {
    throw new Error("token expired");
  }
  // Not-before — reject tokens whose validity window hasn't started.
  // Defensive: a clock-skewed Clerk-issued token shouldn't authenticate
  // before its nbf. Without this check, a `nbf` claim is decorative.
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 5) {
    // 5-second tolerance for minor clock skew between Clerk's clock
    // and ours. Tighter than `exp`'s implicit grace because nbf abuse
    // is less common than exp abuse.
    throw new Error("token not yet valid");
  }
  // Issuer check — must be the Clerk frontend API URL.
  const expectedIss = clerkFrontendApiUrl();
  if (payload.iss !== expectedIss) {
    throw new Error(`bad issuer: ${payload.iss} (expected ${expectedIss})`);
  }
  // Authorized-party check — Clerk's `azp` claim identifies the
  // originating frontend origin (e.g. https://hoopsniper.app). Without
  // this, a token issued by the SAME Clerk instance for a different
  // application registered under it (a test app, a sister app) would
  // pass the issuer check and authenticate against this backend.
  // We accept the configured FRONTEND_URL plus any Vercel preview
  // subdomain (audit found preview deploys are part of the trusted
  // origin set). In dev (no FRONTEND_URL) we skip the check.
  //
  // www-tolerance (May 2026 fix): admins were hitting "session
  // rejected" 401s on the admin tab because Clerk's azp was
  // `https://www.hoopsniper.app` (default when the user typed
  // `www.hoopsniper.app` into the address bar) while FRONTEND_URL was
  // set to `https://hoopsniper.app`. We now treat the www subdomain
  // as equivalent to the apex domain in either direction — same
  // hostname family, same trust boundary. This is safe because
  // Clerk's frontend application list is the same for both.
  const expectedFrontend = process.env.FRONTEND_URL?.replace(/\/$/, "");
  if (expectedFrontend && typeof payload.azp === "string") {
    const azp = payload.azp.replace(/\/$/, "");
    const allowed =
      azp === expectedFrontend ||
      isWwwVariantOf(azp, expectedFrontend) ||
      // Vercel preview deploys: vercel.app subdomains issued by the
      // same project. Restricting to vercel.app prevents an attacker
      // from registering a lookalike domain under a different Clerk
      // app.
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(azp);
    if (!allowed) {
      throw new Error(`bad authorized party: ${payload.azp}`);
    }
  }

  // Find the signing key by kid.
  const keys = await fetchJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Refresh JWKS once in case Clerk rotated the key.
    cachedJwks = null;
    const fresh = await fetchJwks();
    const refreshed = fresh.find((k) => k.kid === header.kid);
    if (!refreshed) throw new Error(`unknown signing key: ${header.kid}`);
    return verifyWithKey(jwksKeyToPublicKey(refreshed), headerB64, payloadB64, sigB64, payload);
  }
  return verifyWithKey(jwksKeyToPublicKey(jwk), headerB64, payloadB64, sigB64, payload);
}

function verifyWithKey(
  pubKey: KeyObject,
  headerB64: string,
  payloadB64: string,
  sigB64: string,
  payload: ClerkJwtPayload,
): ClerkJwtPayload {
  const signedData = Buffer.from(`${headerB64}.${payloadB64}`);
  const signature = Buffer.from(sigB64, "base64url");
  // Clerk uses RS256 by default.
  const ok = cryptoVerify("RSA-SHA256", signedData, pubKey, signature);
  if (!ok) throw new Error("invalid signature");
  return payload;
}

// Look up details from Clerk's API for the given user — used when
// creating our local User row and we need email + name. Calls the
// Clerk REST API with the secret key.
export async function fetchClerkUser(clerkUserId: string): Promise<{
  email: string;
  firstName: string | null;
  lastName: string | null;
}> {
  const sk = process.env.CLERK_SECRET_KEY;
  if (!sk) throw new Error("CLERK_SECRET_KEY is not set");
  const res = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
    headers: { Authorization: `Bearer ${sk}` },
  });
  if (!res.ok) throw new Error(`Clerk users fetch ${res.status}`);
  const data = (await res.json()) as {
    email_addresses: Array<{ id: string; email_address: string }>;
    primary_email_address_id: string;
    first_name: string | null;
    last_name: string | null;
  };
  const primary = data.email_addresses.find(
    (e) => e.id === data.primary_email_address_id,
  );
  return {
    email: (primary?.email_address ?? data.email_addresses[0]?.email_address ?? "").toLowerCase(),
    firstName: data.first_name,
    lastName: data.last_name,
  };
}

// Fastify decorator: extracts and verifies the bearer token from
// Authorization header, upserts the User row on first sight, attaches
// `req.appUser` for downstream handlers. Routes that need auth call
// `await req.requireAuth()` at the top of the handler.
//
// Note: we use `appUser` (not `user`) because `@fastify/jwt` already
// reserves `req.user` for its own JWT-decoded claim payload. Mixing
// the two would conflict at the type level.
export interface AuthedAppUser {
  id: string;
  clerkUserId: string;
  email: string;
  subscriptionStatus: string | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  // Set on `customer.subscription.created` webhook; persists even
  // after cancel. Used by the subscription endpoint to render
  // "trial-ended / re-subscribe" copy and by the checkout flow to
  // skip the 3-day trial for returning customers (Stripe doesn't
  // enforce one-trial-per-customer; we do it here).
  stripeSubscriptionId: string | null;
}
declare module "fastify" {
  interface FastifyRequest {
    // `appUser` is the resolved + DB-upserted user for the current
    // request. Null until `requireAuth()` runs. Cached so multiple
    // calls in one request don't re-verify the JWT.
    appUser: AuthedAppUser | null;
    // Property (not method) so we can re-assign per-request via the
    // onRequest hook. Calling it returns the user or throws AuthError.
    requireAuth: () => Promise<AuthedAppUser>;
  }
}

// Synchronous registration. Fastify v4+ doesn't support passing a
// function as the default value to `decorateRequest` — so we declare
// `requireAuth` as a null slot, then attach a fresh per-request
// closure via the `onRequest` hook. The closure has direct access to
// `req` and runs the actual verification when called from a handler.
//
// History: this function was originally written using
// `decorateRequest("requireAuth", asyncFn)` which worked in older
// Fastify but silently breaks in v4+, manifesting as
// `req.requireAuth is not a function` from inside route handlers.
// The hook-based approach is the canonical pattern for v4+ and works
// regardless of plugin scope ordering.
export function registerClerkAuth(app: FastifyInstance): void {
  app.decorateRequest("appUser", null);
  app.decorateRequest("requireAuth", null);
  app.addHook("onRequest", async (req) => {
    // Build the per-request closure. `req` is captured so the closure
    // has direct access without relying on `this` binding (which
    // doesn't survive cleanly through the prototype-decoration path).
    req.requireAuth = async (): Promise<AuthedAppUser> => {
      if (req.appUser) return req.appUser;
      const auth = req.headers.authorization;
      if (!auth || !auth.toLowerCase().startsWith("bearer ")) {
        throw new AuthError(401, "missing bearer token");
      }
      const token = auth.slice(7).trim();
      let payload: ClerkJwtPayload;
      try {
        payload = await verifyClerkJwt(token);
      } catch (e) {
        throw new AuthError(401, `invalid token: ${(e as Error).message}`);
      }
      let user = await prisma.user.findUnique({
        where: { clerkUserId: payload.sub },
      });
      if (!user) {
        const clerkUser = await fetchClerkUser(payload.sub);
        if (!clerkUser.email) throw new AuthError(401, "user has no email");
        user = await prisma.user.create({
          data: {
            clerkUserId: payload.sub,
            email: clerkUser.email,
            firstName: clerkUser.firstName,
            lastName: clerkUser.lastName,
          },
        });
      }
      const u: AuthedAppUser = {
        id: user.id,
        clerkUserId: user.clerkUserId,
        email: user.email,
        subscriptionStatus: user.subscriptionStatus,
        trialEndsAt: user.trialEndsAt,
        currentPeriodEnd: user.currentPeriodEnd,
        stripeSubscriptionId: user.stripeSubscriptionId,
      };
      req.appUser = u;
      return u;
    };
  });
  // Global error handler for AuthError → 401/403. Wrapped so existing
  // error handlers still get other error types.
  const previousHandler = app.errorHandler;
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AuthError) {
      reply.code(err.statusCode).send({ error: err.message });
      return;
    }
    if (previousHandler) previousHandler(err, req, reply);
    else reply.send(err);
  });
}

// Returns true if `candidate` is the www-subdomain or apex-domain
// variant of `expected`. Used in the azp check to accept
// https://www.hoopsniper.app when FRONTEND_URL is https://hoopsniper.app,
// and vice versa. Returns false on any parse failure so a malformed
// URL never silently grants trust.
function isWwwVariantOf(candidate: string, expected: string): boolean {
  try {
    const c = new URL(candidate);
    const e = new URL(expected);
    // Same scheme + port required — only the hostname's www prefix
    // is allowed to differ.
    if (c.protocol !== e.protocol) return false;
    if (c.port !== e.port) return false;
    const stripWww = (h: string): string => h.replace(/^www\./i, "");
    return stripWww(c.hostname) === stripWww(e.hostname);
  } catch {
    return false;
  }
}

class AuthError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}
export { AuthError };
