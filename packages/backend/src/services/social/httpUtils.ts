// Small fetch + spawn timeout helpers shared by the social clients.
//
// Why this exists: every external-API client in services/social/*
// was making bare fetch() calls with no timeout. If a platform API
// stalls (Twitter / Meta / etc. occasionally do during incidents),
// the daily 14:00 CT cron task would hang indefinitely waiting on
// the stuck request — blocking subsequent channels and eventually
// timing out at the App Service worker level (hours later).
//
// Default per-request timeout = 15s. Long enough to cover normal
// platform latency (worst observed: Reddit ~6s, Meta ~10s on slow
// transcode polls) without letting a stuck request take down the
// whole cron. Callers can override via the timeoutMs option.

const DEFAULT_TIMEOUT_MS = 15_000;

export class FetchTimeoutError extends Error {
  constructor(url: string, ms: number) {
    super(`fetch timed out after ${ms}ms: ${url}`);
    this.name = "FetchTimeoutError";
  }
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...rest, signal: controller.signal });
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      throw new FetchTimeoutError(url, timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
