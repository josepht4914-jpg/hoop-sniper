// Sentry initialization for the backend. Idempotent — safe to call
// multiple times during dev tsx-watch reloads. No-op when SENTRY_DSN
// is not set (e.g. local dev without an account configured).
//
// Required env (optional in dev):
//   SENTRY_DSN  — https://<key>@<project>.ingest.sentry.io/<id>
//
// Wires Fastify's onError hook so unhandled exceptions get reported
// with request context (URL, method, user ID if auth'd).

import * as Sentry from "@sentry/node";
import { Prisma } from "@prisma/client";

// Prisma includes the query name in the message, so a single unreachable
// database otherwise creates a separate incident for every route. Keep
// pool exhaustion, authentication failures and query bugs separate.
export function connectionIncident(error: unknown): string[] | undefined {
  const code = error instanceof Prisma.PrismaClientInitializationError ? error.errorCode
    : error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
  return code === "P1001" ? ["hoop-sniper", "postgres-unreachable", code] : undefined;
}
import type { FastifyInstance } from "fastify";

let initialized = false;

export function initSentry(): void {
  if (initialized) return;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? "development",
    // 10% of transactions sampled — enough perf signal without burning
    // quota. Errors are always captured; this is just for traces.
    tracesSampleRate: 0.1,
  });
  initialized = true;
  // eslint-disable-next-line no-console
  console.log("[sentry] initialized");
}

// Register Fastify error reporting.
export function registerSentryErrorReporting(app: FastifyInstance): void {
  if (!initialized) return;
  app.addHook("onError", async (req, _reply, err) => {
    Sentry.withScope((scope) => {
      scope.setTag("method", req.method);
      scope.setTag("path", req.routeOptions.url ?? req.url.split("?")[0]);
      const fingerprint = connectionIncident(err);
      if (fingerprint) scope.setFingerprint(fingerprint);
      Sentry.captureException(err);
    });
  });
}
