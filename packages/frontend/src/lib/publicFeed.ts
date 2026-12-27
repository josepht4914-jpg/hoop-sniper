import { apiTimeout } from "../api";

// Only the first reader of an exact URL can take its response body.
// Validation and per-feed caches still live in the hooks.
declare global {
  interface Window {
    hoopFirstFeeds?: Map<string, {
      started: number; response: Promise<Response | null>; controller: AbortController;
    }>;
  }
}

export function takeFirstFeed(path: string) {
  const feeds = typeof window !== "undefined" ? window.hoopFirstFeeds : undefined;
  const first = feeds?.get(path);
  if (!first) return;
  feeds?.delete(path);
  const age = Date.now() - first.started;
  if (age >= 0 && age < 8_000 && !first.controller.signal.aborted) return first;
  first.controller.abort();
}

export async function publicFeed(path: string): Promise<Response> {
  const first = takeFirstFeed(path);
  const get = (ms: number) => fetch(path, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: apiTimeout(ms),
  });
  let response: Response | null;
  if (first) {
    response = await first.response;
  } else {
    response = await get(8_000).catch(() => null);
  }
  // A dropped connection used to leave a direct visitor waiting for the
  // next clock tick. Retry transport failures once, never malformed data or
  // HTTP errors. Multiple components share this operation via the hooks.
  return response ?? get(8_000);
}
