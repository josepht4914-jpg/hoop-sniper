// Meta Graph API publisher for Instagram Reels and Threads. The two
// share an API tree under graph.facebook.com so one client handles
// both. Code ships now; both calls return 400/403 until you apply
// for Meta App Review and get approved (typically 2–4 weeks).
//
// Required env:
//   META_ACCESS_TOKEN       — long-lived page access token. Get
//                              via Graph API Explorer →
//                              extend to never-expires after App
//                              Review approval, or via the Pages
//                              API for short-lived → long-lived.
//   META_IG_USER_ID         — Instagram Business account id
//                              (NOT the username). Get from
//                              GET /me/accounts → instagram_business_account.id
//   META_THREADS_USER_ID    — Threads user id. Get from
//                              GET https://graph.threads.net/v1.0/me
//                              after authorizing via Threads app
//                              (separate from Meta but same OAuth).
//   META_THREADS_TOKEN      — separate access token for Threads
//                              (Threads has its own OAuth surface,
//                              even though it's a Meta product).
//
// Instagram Reels publish flow (two-phase async):
//   1. POST /{ig-user-id}/media → returns container id. Server-side
//      Instagram starts pulling + transcoding the video.
//   2. Poll GET /{container-id}?fields=status_code until FINISHED.
//   3. POST /{ig-user-id}/media_publish?creation_id={container-id}
//      → returns the post id, video is live on the feed.
//
// Threads publish flow is similar (two-phase) but with its own host.

import { fetchWithTimeout } from "./httpUtils";

const FB_GRAPH = "https://graph.facebook.com/v19.0";
const THREADS_GRAPH = "https://graph.threads.net/v1.0";

export interface MetaConfig {
  accessToken: string;
  igUserId?: string;
  threadsUserId?: string;
  threadsToken?: string;
}

export interface UploadMediaResult {
  status: "sent" | "skipped" | "failed";
  postId?: string;
  url?: string;
  reason?: string;
}

export function loadMetaConfig(): MetaConfig | null {
  const accessToken = process.env.META_ACCESS_TOKEN;
  if (!accessToken) return null;
  return {
    accessToken,
    igUserId: process.env.META_IG_USER_ID,
    threadsUserId: process.env.META_THREADS_USER_ID,
    threadsToken: process.env.META_THREADS_TOKEN,
  };
}

// Both IG Reels + Threads need the video at a publicly-accessible
// URL — Meta's servers pull it themselves. The video has to be live
// at a URL Meta can reach for ~15 minutes after the create call.
// Easiest path: backend serves /reels/<filename>.mp4 publicly during
// the upload window (see reelHostingRoute).

export async function uploadInstagramReel(opts: {
  videoUrl: string;
  caption: string;
}): Promise<UploadMediaResult> {
  const config = loadMetaConfig();
  if (!config || !config.igUserId) {
    return { status: "skipped", reason: "instagram not configured" };
  }
  try {
    // Phase 1: create container.
    const createUrl = `${FB_GRAPH}/${config.igUserId}/media`;
    const createParams = new URLSearchParams({
      media_type: "REELS",
      video_url: opts.videoUrl,
      caption: opts.caption.slice(0, 2200),
      share_to_feed: "true",
      access_token: config.accessToken,
    });
    const createRes = await fetchWithTimeout(`${createUrl}?${createParams.toString()}`, {
      method: "POST",
    });
    if (!createRes.ok) {
      const t = await createRes.text().catch(() => "");
      return { status: "failed", reason: `ig create ${createRes.status}: ${t.slice(0, 300)}` };
    }
    const created = (await createRes.json()) as { id?: string };
    if (!created.id) return { status: "failed", reason: "ig: no container id" };

    // Phase 2: poll status. Reels typically transcode in 10-30s.
    // Cap at 120s to avoid hanging the cron forever on a stuck
    // upload.
    const ready = await waitForContainerReady(created.id, config.accessToken);
    if (!ready) {
      return { status: "failed", reason: "ig: container never reached FINISHED" };
    }

    // Phase 3: publish.
    const publishUrl = `${FB_GRAPH}/${config.igUserId}/media_publish`;
    const publishParams = new URLSearchParams({
      creation_id: created.id,
      access_token: config.accessToken,
    });
    const publishRes = await fetchWithTimeout(`${publishUrl}?${publishParams.toString()}`, {
      method: "POST",
    });
    if (!publishRes.ok) {
      const t = await publishRes.text().catch(() => "");
      return { status: "failed", reason: `ig publish ${publishRes.status}: ${t.slice(0, 300)}` };
    }
    const published = (await publishRes.json()) as { id?: string };
    return {
      status: "sent",
      postId: published.id,
      url: published.id ? `https://www.instagram.com/reel/${published.id}` : undefined,
    };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}

// IG Carousel (multi-image slideshow). Three-phase flow:
//   1. POST /{ig-user-id}/media for EACH image with is_carousel_item=true
//      → returns container id per image
//   2. POST /{ig-user-id}/media with media_type=CAROUSEL and children=[ids]
//      → returns the parent container id
//   3. POST /{ig-user-id}/media_publish → publishes the carousel
//
// Images must be publicly accessible URLs (Meta pulls them). Re-uses
// the same /reels/<filename> hosting path the reel video uses.
export async function uploadInstagramCarousel(opts: {
  imageUrls: string[];
  caption: string;
}): Promise<UploadMediaResult> {
  const config = loadMetaConfig();
  if (!config || !config.igUserId) {
    return { status: "skipped", reason: "instagram not configured" };
  }
  if (opts.imageUrls.length < 2 || opts.imageUrls.length > 10) {
    return {
      status: "failed",
      reason: `ig carousel requires 2-10 images (got ${opts.imageUrls.length})`,
    };
  }
  try {
    // Phase 1: create one container per image.
    const childIds: string[] = [];
    for (const url of opts.imageUrls) {
      const params = new URLSearchParams({
        image_url: url,
        is_carousel_item: "true",
        access_token: config.accessToken,
      });
      const res = await fetchWithTimeout(
        `${FB_GRAPH}/${config.igUserId}/media?${params.toString()}`,
        { method: "POST" },
      );
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        return {
          status: "failed",
          reason: `ig carousel child create ${res.status}: ${t.slice(0, 200)}`,
        };
      }
      const j = (await res.json()) as { id?: string };
      if (!j.id)
        return { status: "failed", reason: "ig carousel: no child id" };
      childIds.push(j.id);
    }

    // Phase 2: create the parent carousel container.
    const parentParams = new URLSearchParams({
      media_type: "CAROUSEL",
      children: childIds.join(","),
      caption: opts.caption.slice(0, 2200),
      access_token: config.accessToken,
    });
    const parentRes = await fetchWithTimeout(
      `${FB_GRAPH}/${config.igUserId}/media?${parentParams.toString()}`,
      { method: "POST" },
    );
    if (!parentRes.ok) {
      const t = await parentRes.text().catch(() => "");
      return {
        status: "failed",
        reason: `ig carousel parent ${parentRes.status}: ${t.slice(0, 200)}`,
      };
    }
    const parent = (await parentRes.json()) as { id?: string };
    if (!parent.id)
      return { status: "failed", reason: "ig carousel: no parent id" };

    // Phase 3: publish.
    const pubParams = new URLSearchParams({
      creation_id: parent.id,
      access_token: config.accessToken,
    });
    const pubRes = await fetchWithTimeout(
      `${FB_GRAPH}/${config.igUserId}/media_publish?${pubParams.toString()}`,
      { method: "POST" },
    );
    if (!pubRes.ok) {
      const t = await pubRes.text().catch(() => "");
      return {
        status: "failed",
        reason: `ig carousel publish ${pubRes.status}: ${t.slice(0, 200)}`,
      };
    }
    const published = (await pubRes.json()) as { id?: string };
    return {
      status: "sent",
      postId: published.id,
      url: published.id
        ? `https://www.instagram.com/p/${published.id}`
        : undefined,
    };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}

export async function uploadThreadsVideo(opts: {
  videoUrl: string;
  caption: string;
}): Promise<UploadMediaResult> {
  const config = loadMetaConfig();
  if (!config || !config.threadsUserId || !config.threadsToken) {
    return { status: "skipped", reason: "threads not configured" };
  }
  try {
    // Threads create container.
    const createUrl = `${THREADS_GRAPH}/${config.threadsUserId}/threads`;
    const createParams = new URLSearchParams({
      media_type: "VIDEO",
      video_url: opts.videoUrl,
      text: opts.caption.slice(0, 500),
      access_token: config.threadsToken,
    });
    const createRes = await fetchWithTimeout(`${createUrl}?${createParams.toString()}`, {
      method: "POST",
    });
    if (!createRes.ok) {
      const t = await createRes.text().catch(() => "");
      return { status: "failed", reason: `threads create ${createRes.status}: ${t.slice(0, 300)}` };
    }
    const created = (await createRes.json()) as { id?: string };
    if (!created.id) return { status: "failed", reason: "threads: no container id" };

    // Threads recommends waiting 30s before publish to let transcode complete.
    await new Promise((r) => setTimeout(r, 30_000));

    const publishUrl = `${THREADS_GRAPH}/${config.threadsUserId}/threads_publish`;
    const publishParams = new URLSearchParams({
      creation_id: created.id,
      access_token: config.threadsToken,
    });
    const publishRes = await fetchWithTimeout(`${publishUrl}?${publishParams.toString()}`, {
      method: "POST",
    });
    if (!publishRes.ok) {
      const t = await publishRes.text().catch(() => "");
      return { status: "failed", reason: `threads publish ${publishRes.status}: ${t.slice(0, 300)}` };
    }
    const published = (await publishRes.json()) as { id?: string };
    return { status: "sent", postId: published.id };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}

// Poll the Instagram container's status_code until FINISHED. Returns
// true on success, false on timeout/error. Status values per Meta's
// docs: IN_PROGRESS, FINISHED, ERROR, PUBLISHED, EXPIRED.
async function waitForContainerReady(
  containerId: string,
  accessToken: string,
  timeoutMs = 120_000,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetchWithTimeout(
        `${FB_GRAPH}/${containerId}?fields=status_code&access_token=${accessToken}`,
      );
      if (res.ok) {
        const json = (await res.json()) as { status_code?: string };
        if (json.status_code === "FINISHED") return true;
        if (json.status_code === "ERROR" || json.status_code === "EXPIRED") {
          return false;
        }
      }
    } catch {
      /* transient; loop and try again */
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return false;
}
