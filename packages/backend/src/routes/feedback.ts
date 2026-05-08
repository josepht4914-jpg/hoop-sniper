// User-submitted feedback. Public-facing POST so anyone can leave a
// note (signed-in user, anonymous visitor on the landing page, etc).
// Auth is best-effort: if a Clerk JWT is present we attach userId +
// email to the row; otherwise the user supplies email manually in
// the body. Either path persists the message to the Feedback table
// for the operator to review on the admin tab.
//
// Routes:
//   POST /api/feedback      — public, rate-limited
//   GET  /api/feedback      — admin-auth (existing /api/admin guard)
//   POST /api/feedback/:id/resolve — admin-auth, marks handled

import type { FastifyInstance } from "fastify";
import prisma from "../db";
import { isAdminEmail } from "../services/auth/admin";

interface FeedbackBody {
  category?: string;
  rating?: number;
  message?: string;
  email?: string;
  pageUrl?: string;
}

const VALID_CATEGORIES = new Set(["love", "bug", "idea", "confusion", "other"]);

export async function feedbackRoutes(app: FastifyInstance): Promise<void> {
  // POST /api/feedback — public submit. Tight rate limit since this
  // is publicly exposed and anyone can call it without auth.
  // 10/hour/IP is enough for legitimate users (you'd typically only
  // submit a few feedback items per session) and cuts spam dead.
  app.post<{ Body: FeedbackBody }>(
    "/",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "1 hour",
          keyGenerator: (req: import("fastify").FastifyRequest) => req.ip,
        },
      },
    },
    async (req, reply) => {
      const body = req.body ?? {};
      const message = (body.message ?? "").trim();
      const category = (body.category ?? "other").toLowerCase().trim();
      // Validate the message — too short = empty, too long = spam.
      if (!message || message.length < 3) {
        reply.code(400);
        return { error: "Message is required (3+ chars)." };
      }
      if (message.length > 2000) {
        reply.code(400);
        return { error: "Message too long (max 2000 chars)." };
      }
      if (!VALID_CATEGORIES.has(category)) {
        reply.code(400);
        return { error: `Category must be one of: ${[...VALID_CATEGORIES].join(", ")}` };
      }
      // Rating optional — accept 1-5 or undefined. Anything else is
      // ignored (defensive: we don't 400 on a bad rating because the
      // text feedback is the valuable part).
      const rating =
        typeof body.rating === "number" && body.rating >= 1 && body.rating <= 5
          ? Math.round(body.rating)
          : null;

      // Try to resolve the user from a Clerk JWT, but don't require
      // it. requireAuth throws on failure; we catch and continue
      // anonymously.
      let userId: string | null = null;
      let email: string | null = null;
      try {
        const user = await req.requireAuth();
        userId = user.id;
        email = user.email;
      } catch {
        // Anonymous submission. Use the email the user supplied in
        // the body (if any). Validate loosely — any string with @
        // and . is fine, we're not delivering mail to it.
        const supplied = (body.email ?? "").trim().toLowerCase();
        if (supplied && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supplied)) {
          email = supplied.slice(0, 255);
        }
      }

      // Cap pageUrl + userAgent length so a malicious payload can't
      // bloat the row. Schema has VarChar(500) / VarChar(255) limits
      // anyway, but defensive trim avoids a database-level error.
      const pageUrl = (body.pageUrl ?? "").slice(0, 500) || null;
      const userAgent = (req.headers["user-agent"] ?? "").slice(0, 255) || null;

      const row = await prisma.feedback.create({
        data: {
          userId,
          email,
          category,
          rating,
          message,
          pageUrl,
          userAgent,
        },
        select: { id: true, createdAt: true },
      });
      return { ok: true, id: row.id, createdAt: row.createdAt.toISOString() };
    },
  );

  // GET /api/feedback — list recent feedback, paginated. Admin-only:
  // requires Clerk auth AND the authenticated email must be on the
  // ADMIN_EMAILS allowlist. Regular subscribers cannot read feedback
  // (which would expose other users' messages — privacy issue).
  app.get<{ Querystring: { limit?: string; resolved?: string } }>(
    "/",
    async (req, reply) => {
      let user;
      try {
        user = await req.requireAuth();
      } catch (err) {
        reply.code(401);
        return { error: `auth: ${(err as Error).message}` };
      }
      if (!isAdminEmail(user.email)) {
        reply.code(403);
        return { error: "admin only" };
      }
      const limit = Math.min(parseInt(req.query.limit ?? "50", 10) || 50, 200);
      // resolved=open shows only unresolved; resolved=all shows all;
      // default = open (the inbox view).
      const filter = req.query.resolved ?? "open";
      const where =
        filter === "all"
          ? {}
          : filter === "resolved"
            ? { resolvedAt: { not: null } }
            : { resolvedAt: null };
      const rows = await prisma.feedback.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: limit,
      });
      return { data: rows };
    },
  );

  // POST /api/feedback/:id/resolve — mark a feedback item handled.
  // Admin-only — same allowlist check as GET /api/feedback.
  app.post<{ Params: { id: string }; Body: { note?: string } }>(
    "/:id/resolve",
    async (req, reply) => {
      let user;
      try {
        user = await req.requireAuth();
      } catch (err) {
        reply.code(401);
        return { error: `auth: ${(err as Error).message}` };
      }
      if (!isAdminEmail(user.email)) {
        reply.code(403);
        return { error: "admin only" };
      }
      const note = (req.body?.note ?? "").slice(0, 500) || null;
      const row = await prisma.feedback
        .update({
          where: { id: req.params.id },
          data: { resolvedAt: new Date(), resolvedNote: note },
        })
        .catch(() => null);
      if (!row) {
        reply.code(404);
        return { error: "not found" };
      }
      return { ok: true };
    },
  );
}
