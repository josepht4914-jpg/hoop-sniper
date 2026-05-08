import { FastifyRequest, FastifyReply } from "fastify";

/**
 * JWT authentication guard for admin routes.
 * Decodes the token added by @fastify/jwt and attaches the payload to request.user.
 *
 * The login route is exempt — it's how you exchange credentials for a token,
 * so by definition it cannot require a token. We match by URL suffix so the
 * exemption works whether the route is mounted at `/admin/login` (current
 * setup) or stand-alone.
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
