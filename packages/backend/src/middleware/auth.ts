import { FastifyRequest, FastifyReply } from "fastify";

/**
 * JWT authentication guard for the legacy admin/ingest routes.
 *
 * Scope as of May 2026: only `routes/ingest.ts` still uses this guard.
 * The previous JWT-mint endpoint at `POST /api/admin/login` was retired
 * when admin moved to Clerk + ADMIN_EMAILS allowlist (see
 * `routes/admin.ts`). Because nothing currently mints admin JWTs,
 * manual `POST /api/ingest/*` calls now return 401 — the scheduler
 * (`services/scheduler.ts`) bypasses HTTP and calls the ingest
 * services directly, so background ingestion is unaffected.
 *
 * If manual ingest endpoints need to come back, the simplest path is
 * to add a small secret-bearer check here (compare against an env var)
 * rather than re-introducing username/password JWTs.
 *
 * The /login URL exemption stays as a no-op safety net so the guard
 * doesn't block any future login route mounted under this auth.
 */
export async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.routeOptions?.url?.endsWith("/login") || request.url.endsWith("/login")) {
    return;
  }
  try {
    await request.jwtVerify();
  } catch {
    reply.status(401).send({ error: true, message: "Unauthorized", statusCode: 401 });
    return;
  }
  // Fix (May 2026 review): jwtVerify only checks the signature is valid
  // and not expired — it does NOT enforce that the payload claims admin
  // role. Today the only `app.jwt.sign` call is in `/admin/login` so
  // every minted token has `role: "admin"`, but if any future route
  // ever signs a JWT with the same secret (magic link, password-reset
  // email, etc.) those tokens would silently authenticate as admin on
  // this route. Defense-in-depth: assert the role claim explicitly.
  const user = (request as unknown as { user?: { role?: string } }).user;
  if (user?.role !== "admin") {
    reply.status(403).send({ error: true, message: "Forbidden", statusCode: 403 });
  }
}
