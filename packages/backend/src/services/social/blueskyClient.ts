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
//   BLUESKY_HANDLE         e.g. "hoopsniper.bsky.social" or custom domain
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

// Bluesky thread: N posts chained via reply.root + reply.parent. Each
// post optionally carries up to 4 image embeds. Same shape as the
// Twitter postTweetThread but using AT Protocol's reply semantics:
//   - root  = the FIRST post in the thread (kept stable across all replies)
//   - parent= the IMMEDIATELY PREVIOUS post (changes for each subsequent reply)
//
// Why threads on Bluesky: same as on X. One post per pick gets each
// pick its own card in the timeline and its own engagement signal.
// Bluesky doesn't currently penalize external links the way X does,
// but mirroring the structure keeps the two channels visually
// equivalent and lets the operator scan side-by-side.
//
// Returns the root post's URI + the array of all posted URIs so the
// caller can verify each one (and roll back orphans on partial failure).
export interface ThreadBskyPost {
  text: string;
  images?: Buffer[];
}
export interface PostBlueskyThreadResult {
  status: "sent" | "skipped" | "failed";
  rootUri?: string;
  postUris?: string[];
  reason?: string;
  // True when some posts succeeded before a later one failed — caller
  // may want to delete the orphan partial thread.
  partial?: boolean;
}

export async function postBlueskyThread(
  posts: ThreadBskyPost[],
): Promise<PostBlueskyThreadResult> {
  const config = loadBlueskyConfig();
  if (!config) return { status: "skipped", reason: "bluesky not configured" };
  if (posts.length === 0) return { status: "skipped", reason: "no posts" };

  // Single-post degenerate case: defer to the existing helpers so we
  // don't pay the cost of an extra fetch for the "thread" framing.
  if (posts.length === 1) {
    const r = posts[0].images && posts[0].images.length > 0
      ? await postBlueskyWithImages(posts[0].text, posts[0].images)
      : await postBluesky(posts[0].text);
    return {
      status: r.status,
      rootUri: r.uri,
      postUris: r.uri ? [r.uri] : [],
      reason: r.reason,
    };
  }

  try {
    // One session reused for the whole thread (vs N sessions for N
    // posts). Token lives for the duration of the thread post.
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

    const postedUris: string[] = [];
    let rootRef: { uri: string; cid: string } | null = null;
    let parentRef: { uri: string; cid: string } | null = null;

    for (let i = 0; i < posts.length; i++) {
      const p = posts[i];
      const body =
        p.text.length > MAX_POST_LEN ? p.text.slice(0, MAX_POST_LEN - 1) + "…" : p.text;

      // Upload this post's images first (if any).
      const blobs: Array<{ mimeType: string; ref: { $link: string }; size: number }> = [];
      if (p.images && p.images.length > 0) {
        for (const img of p.images.slice(0, 4)) {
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
            return {
              status: "failed",
              reason: `bsky blob (post ${i + 1}/${posts.length}) ${upRes.status}: ${t.slice(0, 200)}`,
              postUris: postedUris,
              partial: postedUris.length > 0,
            };
          }
          const uploaded = (await upRes.json()) as {
            blob: { ref: { $link: string }; mimeType: string; size: number };
          };
          blobs.push(uploaded.blob);
        }
      }

      const record: Record<string, unknown> = {
        $type: "app.bsky.feed.post",
        text: body,
        createdAt: new Date().toISOString(),
      };
      if (blobs.length > 0) {
        record.embed = {
          $type: "app.bsky.embed.images",
          images: blobs.map((blob) => ({ alt: "Hoop Sniper model pick", image: blob })),
        };
      }
      // First post: no reply field. Subsequent posts: root stays the
      // first, parent rolls forward to the previous reply.
      if (rootRef && parentRef) {
        record.reply = {
          root: rootRef,
          parent: parentRef,
        };
      }

      const recRes = await fetchWithTimeout(CREATE_RECORD, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sess.accessJwt}`,
        },
        body: JSON.stringify({
          repo: sess.did,
          collection: "app.bsky.feed.post",
          record,
        }),
      });
      if (!recRes.ok) {
        const t = await recRes.text().catch(() => "");
        return {
          status: "failed",
          reason: `bsky post ${i + 1}/${posts.length} ${recRes.status}: ${t.slice(0, 200)}`,
          postUris: postedUris,
          partial: postedUris.length > 0,
        };
      }
      const rec = (await recRes.json()) as { uri?: string; cid?: string };
      if (!rec.uri || !rec.cid) {
        return {
          status: "failed",
          reason: `bsky post ${i + 1}/${posts.length}: response missing uri/cid`,
          postUris: postedUris,
          partial: postedUris.length > 0,
        };
      }
      postedUris.push(rec.uri);
      const ref = { uri: rec.uri, cid: rec.cid };
      if (!rootRef) rootRef = ref;
      parentRef = ref;
    }

    return {
      status: "sent",
      rootUri: postedUris[0],
      postUris: postedUris,
    };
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
              alt: "Hoop Sniper model pick",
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
