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

// Register Fastify error reporting. Call after registerClerkAuth so
// we can attach req.appUser context to errors.
export function registerSentryErrorReporting(app: FastifyInstance): void {
  if (!initialized) return;
  app.addHook("onError", async (req, _reply, err) => {
    Sentry.withScope((scope) => {
      scope.setTag("method", req.method);
      scope.setTag("path", req.url);
      if (req.appUser) {
        scope.setUser({
          id: req.appUser.id,
          email: req.appUser.email,
        });
      }
      Sentry.captureException(err);
    });
  });
}
