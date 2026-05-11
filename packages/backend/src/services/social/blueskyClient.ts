// Minimal Bluesky (AT Protocol) publish client. Same shape as
// twitterClient.ts but the AT Protocol is even simpler — two
// REST calls and you're posting.
//
// Why Bluesky alongside Twitter? Free, no developer review, no
// rate-limit traps, and the sports-betting community has been
// migrating off X. ~30M users as of May 2026. Same daily post
// goes to both channels for ~zero marginal cost.
//
// Required env (both — partial config skips):
//   BLUESKY_HANDLE         e.g. "propedge.bsky.social" or custom domain
//   BLUESKY_APP_PASSWORD   app-password (NOT main account password) — generated at
//                          https://bsky.app/settings/app-passwords

import { fetchWithTimeout } from "./httpUtils";

const AT_HOST = "https://bsky.social";
const CREATE_SESSION = `${AT_HOST}/xrpc/com.atproto.server.createSession`;
const CREATE_RECORD = `${AT_HOST}/xrpc/com.atproto.repo.createRecord`;

const MAX_POST_LEN = 300; // Bluesky's per-post char cap

export interface BlueskyConfig {
  handle: string;
  appPassword: string;
}

export interface PostBlueskyResult {
  status: "sent" | "skipped" | "failed";
  uri?: string;
  reason?: string;
}

export function loadBlueskyConfig(): BlueskyConfig | null {
  const handle = process.env.BLUESKY_HANDLE;
  const appPassword = process.env.BLUESKY_APP_PASSWORD;
  if (!handle || !appPassword) return null;
  return { handle, appPassword };
}

export async function postBluesky(text: string): Promise<PostBlueskyResult> {
  const config = loadBlueskyConfig();
  if (!config) return { status: "skipped", reason: "bluesky not configured" };

  const body = text.length > MAX_POST_LEN ? text.slice(0, MAX_POST_LEN - 1) + "…" : text;

  try {
    // Step 1: log in. Returns a short-lived accessJwt scoped to this
    // session. No refresh token plumbing needed — the cron runs once
    // a day so we always create a fresh session.
    const sessRes = await fetchWithTimeout(CREATE_SESSION, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        identifier: config.handle,
        password: config.appPassword,
      }),
    });
    if (!sessRes.ok) {
      const t = await sessRes.text().catch(() => "");
      return { status: "failed", reason: `bsky session ${sessRes.status}: ${t.slice(0, 200)}` };
    }
    const sess = (await sessRes.json()) as { accessJwt: string; did: string };

    // Step 2: createRecord into the user's app.bsky.feed.post
    // collection. createdAt MUST be a proper RFC3339 timestamp —
    // Bluesky rejects offsets without explicit zone (Z is required).
    const recRes = await fetchWithTimeout(CREATE_RECORD, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sess.accessJwt}`,
      },
      body: JSON.stringify({
        repo: sess.did,
        collection: "app.bsky.feed.post",
        record: {
          $type: "app.bsky.feed.post",
          text: body,
          createdAt: new Date().toISOString(),
        },
      }),
    });
    if (!recRes.ok) {
      const t = await recRes.text().catch(() => "");
      return { status: "failed", reason: `bsky post ${recRes.status}: ${t.slice(0, 200)}` };
    }
    const rec = (await recRes.json()) as { uri?: string };
    return { status: "sent", uri: rec.uri };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}
