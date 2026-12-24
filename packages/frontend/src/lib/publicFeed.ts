import { apiTimeout } from "../api";

// index.html can begin one anonymous request before the application bundle
// arrives. Consume it once. Validation and the regular per-feed caches still
// live in the hooks, including on a cold start or manual retry.
declare global {
  interface Window {
    hoopFirstFeed?: { path: string; started: number; response: Promise<Response | null> };
  }
}

export async function publicFeed(path: string): Promise<Response> {
  const first = typeof window !== "undefined" ? window.hoopFirstFeed : undefined;
  const get = (ms: number) => fetch(path, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: apiTimeout(ms),
  });
  let response: Response | null;
  if (first?.path === path && Date.now() - first.started < 20_000) {
    delete window.hoopFirstFeed;
    response = await first.response;
  } else {
    response = await get(8_000).catch(() => null);
  }
  // A dropped connection used to leave a direct visitor waiting for the
  // next clock tick. Retry transport failures once, never malformed data or
  // HTTP errors. Multiple components share this operation via the hooks.
  return response ?? get(8_000);
}
