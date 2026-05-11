// YouTube Data API v3 upload client. Free quota (10k units/day, an
// upload costs ~1600 units = ~6 uploads/day) and NO developer
// review needed for uploading to your own channel.
//
// Required env (three):
//   YOUTUBE_CLIENT_ID       — from Google Cloud Console → APIs &
//                              Services → Credentials → OAuth 2.0 client
//   YOUTUBE_CLIENT_SECRET   — same panel
//   YOUTUBE_REFRESH_TOKEN   — generate ONCE via the OAuth playground:
//
// One-time OAuth setup (10 min):
//   1. console.cloud.google.com → APIs & Services → Library → enable
//      "YouTube Data API v3" on your project
//   2. APIs & Services → Credentials → + Create Credentials → OAuth
//      client ID. Application type: **Web application** (NOT Desktop
//      — Desktop apps reject the OAuth Playground's redirect URI and
//      you'll get Error 400: redirect_uri_mismatch).
//      Under "Authorized redirect URIs" → add EXACTLY:
//         https://developers.google.com/oauthplayground
//      Save. Copy Client ID + Client Secret.
//   3. https://developers.google.com/oauthplayground → ⚙ (top-right)
//      → check "Use your own OAuth credentials" → paste Client ID +
//      Client Secret. Close the settings panel.
//   4. In the left panel, find "YouTube Data API v3" → check the box
//      for https://www.googleapis.com/auth/youtube.upload
//   5. Click "Authorize APIs" → sign in with the Google account that
//      owns your YouTube channel → Allow.
//   6. Back on the playground: click "Exchange authorization code for
//      tokens". Copy the refresh_token (starts with "1//..."). This
//      goes in YOUTUBE_REFRESH_TOKEN. Never expires until revoked.

import { promises as fs } from "node:fs";
import { fetchWithTimeout } from "./httpUtils";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";

export interface YouTubeConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface UploadYouTubeOptions {
  videoPath: string;
  title: string;
  description: string;
  // Tags are space-and-comma OK in YouTube's index but a clean list
  // gives better discoverability. #Shorts is critical — YouTube
  // uses it to route the video into the Shorts player.
  tags?: string[];
  // Privacy status. Default "public" so the daily upload appears
  // on the channel. "unlisted" is useful for testing.
  privacyStatus?: "public" | "unlisted" | "private";
}

export interface UploadYouTubeResult {
  status: "sent" | "skipped" | "failed";
  videoId?: string;
  url?: string;
  reason?: string;
}

export function loadYouTubeConfig(): YouTubeConfig | null {
  const clientId = process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
  const refreshToken = process.env.YOUTUBE_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) return null;
  return { clientId, clientSecret, refreshToken };
}

async function refreshAccessToken(config: YouTubeConfig): Promise<string> {
  const res = await fetchWithTimeout(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: config.refreshToken,
      grant_type: "refresh_token",
    }).toString(),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`youtube token ${res.status}: ${t.slice(0, 200)}`);
  }
  const json = (await res.json()) as { access_token?: string; error?: string };
  if (!json.access_token) {
    throw new Error(`youtube token: no access_token (${json.error ?? "unknown"})`);
  }
  return json.access_token;
}

export async function uploadYouTubeShort(
  opts: UploadYouTubeOptions,
): Promise<UploadYouTubeResult> {
  const config = loadYouTubeConfig();
  if (!config) return { status: "skipped", reason: "youtube not configured" };

  try {
    const accessToken = await refreshAccessToken(config);

    // Read the video file. For a 6-second 1080×1920 mp4 this is
    // typically 300-800 KB — small enough for a single multipart
    // upload (the limit for the non-resumable path is 256 MB).
    const videoBytes = await fs.readFile(opts.videoPath);

    // Multipart body: JSON metadata + binary video, separated by a
    // boundary string. The format is the YouTube-documented variant
    // of RFC 2046 (related multipart).
    const boundary = `boundary-${Date.now().toString(36)}`;
    const metadata = {
      snippet: {
        title: opts.title.slice(0, 100),
        description: opts.description.slice(0, 5000),
        tags: opts.tags ?? ["NBA", "NBA picks", "sports betting", "Shorts"],
        categoryId: "17", // "Sports"
      },
      status: {
        privacyStatus: opts.privacyStatus ?? "public",
        selfDeclaredMadeForKids: false,
      },
    };

    const metadataPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(metadata) +
      `\r\n`;
    const videoHeader =
      `--${boundary}\r\n` +
      `Content-Type: video/mp4\r\n\r\n`;
    const closer = `\r\n--${boundary}--`;

    const body = Buffer.concat([
      Buffer.from(metadataPart, "utf8"),
      Buffer.from(videoHeader, "utf8"),
      videoBytes,
      Buffer.from(closer, "utf8"),
    ]);

    const res = await fetchWithTimeout(
      `${UPLOAD_URL}?uploadType=multipart&part=snippet,status`,
      {
        // Video upload: extend the timeout. A 6-second 1080×1920 mp4 is
        // ~1MB, but on a constrained App Service worker the multipart
        // POST can take 20-40s. 60s gives plenty of headroom.
        timeoutMs: 60_000,
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
          "Content-Length": String(body.length),
        },
        body,
      },
    );
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { status: "failed", reason: `youtube upload ${res.status}: ${t.slice(0, 300)}` };
    }
    const json = (await res.json()) as { id?: string };
    if (!json.id) {
      return { status: "failed", reason: "youtube: no video id in response" };
    }
    return {
      status: "sent",
      videoId: json.id,
      url: `https://www.youtube.com/shorts/${json.id}`,
    };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}
