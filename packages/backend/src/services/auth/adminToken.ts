// Admin gate for the free, no-sign-in site. The public product has no
// user accounts; the only protected surface is the operator console.
// Requests prove admin by sending the shared secret in the
// `x-admin-token` header, compared timing-safe against the ADMIN_TOKEN
// env var.
//
// Fail-closed: when ADMIN_TOKEN is unset (e.g. fresh deploy before the
// operator configures it), every admin route returns 503 instead of
// silently opening up. The public site works fine without it — the
// scheduler runs all ingest/refresh jobs automatically.

import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export function isAdminRequest(req: FastifyRequest): boolean {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected || expected.trim().length === 0) return false;
  const header = req.headers["x-admin-token"];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Route-handler helper: send the error response and return false when
// the request is not an authorized admin. Callers bail with
// `if (!(await requireAdminToken(req, reply))) return;`
export async function requireAdminToken(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected || expected.trim().length === 0) {
    reply.code(503).send({
      error: "admin disabled",
      message: "Set the ADMIN_TOKEN env var to enable the admin console.",
    });
    return false;
  }
  if (!isAdminRequest(req)) {
    reply.code(401).send({ error: "invalid admin token" });
    return false;
  }
  return true;
}
