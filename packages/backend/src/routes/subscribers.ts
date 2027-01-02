import { stopOnDatabaseOutage } from "../services/observability/databaseAvailability";
// Email-gate signup endpoint. Public, unauthenticated — anyone reaching the
// site posts an email here before they can browse. Idempotent: a returning
// visitor's identify ping bumps `lastSeenAt` and `visits` rather than
// creating a duplicate row.

import { FastifyInstance } from "fastify";
import prisma from "../db";

// RFC 5322 "good enough" email regex. We're not delivering mail, just
// keeping bots out of the dataset; if anything malformed slips through,
// it's a single typo'd row, not a security issue.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function subscriberRoutes(app: FastifyInstance): Promise<void> {
  // POST /api/subscribers — capture an email at the gate. Returns the
  // subscriber id so the frontend can persist it locally and avoid
  // re-prompting on subsequent visits. Rate-limited tighter (15/hour/
  // IP) to prevent email enumeration / signup-spam — a real user
  // signs up once.
  app.post("/", {
    config: {
      rateLimit: {
        max: 15,
        timeWindow: "1 hour",
        keyGenerator: (req: import("fastify").FastifyRequest) => req.ip,
      },
    },
  }, async (request, reply) => {
    const body = (request.body as { email?: string; source?: string } | null) ?? {};
    const email = (body.email ?? "").trim().toLowerCase();
    const source = body.source?.slice(0, 80) ?? null;
    if (!email || !EMAIL_REGEX.test(email) || email.length > 255) {
      return reply.status(400).send({
        error: true,
        message: "Please enter a valid email address.",
        statusCode: 400,
      });
    }
    const userAgent = request.headers["user-agent"]?.slice(0, 255) ?? null;
    // Upsert so the same email returning gets a visit bump instead of a
    // duplicate row. Use Prisma's nested $set for the increment so we
    // avoid a read-then-write race.
    const sub = await prisma.subscriber.upsert({
      where: { email },
      create: { email, source, userAgent },
      update: {
        lastSeenAt: new Date(),
        visits: { increment: 1 },
        // Only overwrite source/userAgent on first capture; later pings
        // shouldn't clobber the original signup context.
      },
      select: { id: true, email: true, firstSeenAt: true, visits: true },
    });
    return { data: sub };
  });

  // POST /api/subscribers/identify — same shape as POST /, but for an
  // already-known email coming back to the site. Lets us record a return
  // visit even if the frontend lost localStorage; safe to no-op if email
  // missing. Rate-limited tighter (60/hour/IP) — legit returning users
  // hit this once per page-load. Cuts off enumeration scripts.
  app.post("/identify", {
    config: {
      rateLimit: {
        max: 60,
        timeWindow: "1 hour",
        keyGenerator: (req: import("fastify").FastifyRequest) => req.ip,
      },
    },
  }, async (request, reply) => {
    const body = (request.body as { email?: string } | null) ?? {};
    const email = (body.email ?? "").trim().toLowerCase();
    if (!email || !EMAIL_REGEX.test(email)) {
      return reply.status(400).send({
        error: true,
        message: "Email required.",
        statusCode: 400,
      });
    }
    // Distinguish "user not in DB yet" (silent, expected — they haven't
    // submitted their email yet) from "DB unreachable" (loud, alerting).
    // The previous catch-all collapsed both into {data: null} and made
    // outages invisible.
    let sub: { id: string } | null = null;
    try {
      sub = await prisma.subscriber.update({
        where: { email },
        data: { lastSeenAt: new Date(), visits: { increment: 1 } },
        select: { id: true },
      });
    } catch (err) {
      stopOnDatabaseOutage(err);
      // Prisma P2025 = "record to update not found" — that's the legit
      // "not a subscriber yet" case. Anything else (P1001 DB unreachable,
      // P1008 timeout, P2024 pool exhausted) is a real outage we want
      // to surface in logs even though the response stays silent so
      // unverified callers don't get a 5xx fingerprint.
      const code = (err as { code?: string }).code;
      if (code !== "P2025") {
        request.log.error({ err, code }, "subscriber identify lookup failed");
      }
      return { data: null };
    }
    return { data: sub };
  });
}
