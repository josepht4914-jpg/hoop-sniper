// User-submitted feedback. Public-facing POST so anyone can leave a
// note. The site has no accounts, so the optional email comes from
// the request body. Messages persist to the Feedback table for the
// operator to review on the admin tab.
//
// Routes:
//   POST /api/feedback      — public, rate-limited
//   GET  /api/feedback      — admin-token gated
//   POST /api/feedback/:id/resolve — admin-token gated, marks handled

import type { FastifyInstance } from "fastify";
import prisma from "../db";
import { requireAdminToken } from "../services/auth/adminToken";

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

      // No accounts on the free site — submissions are anonymous.
      // Use the email the user supplied in the body (if any).
      // Validate loosely — any string with @ and . is fine, we're
      // not delivering mail to it.
      const userId: string | null = null;
      let email: string | null = null;
      const supplied = (body.email ?? "").trim().toLowerCase();
      if (supplied && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supplied)) {
        email = supplied.slice(0, 255);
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

  // GET /api/feedback — list recent feedback, paginated. Admin-only
  // via the x-admin-token header (visitors' messages are private).
  app.get<{ Querystring: { limit?: string; resolved?: string } }>(
    "/",
    async (req, reply) => {
      if (!(await requireAdminToken(req, reply))) return;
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
  // Admin-only — same token check as GET /api/feedback.
  app.post<{ Params: { id: string }; Body: { note?: string } }>(
    "/:id/resolve",
    async (req, reply) => {
      if (!(await requireAdminToken(req, reply))) return;
      const note = (req.body?.note ?? "").slice(0, 500) || null;
      const row = await prisma.feedback
        .update({
          where: { id: req.params.id },
          data: { resolvedAt: new Date(), resolvedNote: note },
        })
        .catch(error => {
          if (error?.code === "P2025") return null;
          throw error;
        });
      if (!row) {
        reply.code(404);
        return { error: "not found" };
      }
      return { ok: true };
    },
  );
}
