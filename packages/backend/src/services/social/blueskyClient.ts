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
const UPLOAD_BLOB = `${AT_HOST}/xrpc/com.atproto.repo.uploadBlob`;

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

// Post to Bluesky with up to 4 image embeds (the spec cap). Each
// image is uploaded as a blob first, returning a CID we reference
// in the app.bsky.embed.images record.
export async function postBlueskyWithImages(
  text: string,
  images: Buffer[],
): Promise<PostBlueskyResult> {
  const config = loadBlueskyConfig();
  if (!config) return { status: "skipped", reason: "bluesky not configured" };
  if (images.length === 0) return postBluesky(text);
  if (images.length > 4) {
    return {
      status: "failed",
      reason: `bluesky accepts max 4 images per post (got ${images.length})`,
    };
  }

  const body = text.length > MAX_POST_LEN ? text.slice(0, MAX_POST_LEN - 1) + "…" : text;

  try {
    // Step 1: session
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

    // Step 2: upload each image as a blob.
    const blobs: Array<{ mimeType: string; ref: { $link: string }; size: number }> = [];
    for (const img of images) {
      const upRes = await fetchWithTimeout(UPLOAD_BLOB, {
        method: "POST",
        timeoutMs: 30_000,
        headers: {
          "Content-Type": "image/png",
          Authorization: `Bearer ${sess.accessJwt}`,
        },
        body: img,
      });
      if (!upRes.ok) {
        const t = await upRes.text().catch(() => "");
        return { status: "failed", reason: `bsky blob ${upRes.status}: ${t.slice(0, 200)}` };
      }
      const uploaded = (await upRes.json()) as {
        blob: { ref: { $link: string }; mimeType: string; size: number };
      };
      blobs.push(uploaded.blob);
    }

    // Step 3: createRecord with the image embed.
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
          embed: {
            $type: "app.bsky.embed.images",
            images: blobs.map((blob) => ({
              alt: "PropEdge model pick",
              image: blob,
            })),
          },
        },
      }),
    });
    if (!recRes.ok) {
      const t = await recRes.text().catch(() => "");
      return { status: "failed", reason: `bsky post-with-images ${recRes.status}: ${t.slice(0, 200)}` };
    }
    const rec = (await recRes.json()) as { uri?: string };
    return { status: "sent", uri: rec.uri };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}
