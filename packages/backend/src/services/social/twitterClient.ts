// Minimal Twitter (X) v2 publish client. Only does one thing: post a
// tweet. No timeline read, no thread, no media — those need a proper
// SDK. For our daily best-bets cron a single POST /2/tweets call is
// the entire surface area, so we hand-roll the OAuth 1.0a header
// instead of pulling in `twitter-api-v2` (~120kb gzipped).
//
// Why OAuth 1.0a not 2.0 PKCE? OAuth 2.0 user-context tokens expire
// every ~2h and need a refresh dance. Running that out of a backend
// cron means storing + rotating the refresh token in the DB. OAuth
// 1.0a app-user tokens never expire (until the user revokes), which
// is what we want for a single-account autoposter — set the env vars
// once, forget about it.
//
// Required env (all four — partial config is treated as "not configured"):
//   TWITTER_API_KEY              app's consumer key
//   TWITTER_API_SECRET           app's consumer secret
//   TWITTER_ACCESS_TOKEN         user-context access token
//   TWITTER_ACCESS_TOKEN_SECRET  user-context access secret
//
// Get these from https://developer.twitter.com → Project → Keys and
// tokens. The Free tier (1500 tweets/month) is enough for one daily
// post + headroom for occasional manual fires.

import { createHmac, randomBytes } from "node:crypto";
import { fetchWithTimeout } from "./httpUtils";

const MEDIA_UPLOAD = "https://upload.twitter.com/1.1/media/upload.json";

const TWEETS_ENDPOINT = "https://api.twitter.com/2/tweets";
const MAX_TWEET_LEN = 280;

export interface TwitterConfig {
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessTokenSecret: string;
}

export interface PostTweetResult {
  status: "sent" | "skipped" | "failed";
  tweetId?: string;
  reason?: string;
  // True when we aborted because the API tier blocks media upload
  // (Free-tier 402 CreditsDepleted, 403 perms, 429 media-rate-limit).
  // Lets the caller (best-bets email + admin UI) raise a loud "X is
  // skipping because of billing tier" alert separate from generic
  // post failures. Different from `failed` because this is a known
  // billing gate, not a transient outage.
  mediaBlocked?: boolean;
}

export function loadTwitterConfig(): TwitterConfig | null {
  const apiKey = process.env.TWITTER_API_KEY;
  const apiSecret = process.env.TWITTER_API_SECRET;
  const accessToken = process.env.TWITTER_ACCESS_TOKEN;
  const accessTokenSecret = process.env.TWITTER_ACCESS_TOKEN_SECRET;
  // Treat partial config as "not configured" — partial creds always
  // 401 anyway, and a clean skip is friendlier than a noisy failure
  // on every cron tick during initial setup.
  if (!apiKey || !apiSecret || !accessToken || !accessTokenSecret) return null;
  return { apiKey, apiSecret, accessToken, accessTokenSecret };
}

export async function postTweet(text: string): Promise<PostTweetResult> {
  const config = loadTwitterConfig();
  if (!config) return { status: "skipped", reason: "twitter not configured" };

  // Twitter rejects the whole tweet if it's >280 chars. Truncate
  // with an ellipsis to be safe, but the caller should already be
  // length-aware.
  const body = text.length > MAX_TWEET_LEN ? text.slice(0, MAX_TWEET_LEN - 1) + "…" : text;

  try {
    const auth = buildOAuth1Header({
      method: "POST",
      url: TWEETS_ENDPOINT,
      // No query params on v2/tweets — body is JSON and JSON bodies
      // are NOT part of the OAuth 1.0a signature base string per
      // RFC 5849 §3.4.1.3.1 (only form-encoded bodies are).
      params: {},
      config,
    });

    const res = await fetchWithTimeout(TWEETS_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: body }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        status: "failed",
        reason: `twitter ${res.status}: ${errText.slice(0, 300)}`,
      };
    }
    const json = (await res.json()) as { data?: { id?: string } };
    return { status: "sent", tweetId: json.data?.id };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}

// Upload an image to Twitter and return the media_id. Used by
// postTweetWithImages to attach images. v1.1 upload API (still the
// only path for media). multipart/form-data with the binary as the
// `media` field. OAuth 1.0a signature on the URL, no query params.
export async function uploadTwitterImage(
  imageBuffer: Buffer,
  config: TwitterConfig,
): Promise<{ mediaId: string }> {
  const boundary = `--bnd-${randomBytes(8).toString("hex")}`;
  // Build a multipart body. v1.1 expects field name `media` and
  // raw binary; we wrap it in form-data manually since fetch's
  // FormData isn't ideal for Buffer payloads in Node 20.
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="media"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const body = Buffer.concat([head, imageBuffer, tail]);

  const auth = buildOAuth1Header({
    method: "POST",
    url: MEDIA_UPLOAD,
    params: {},
    config,
  });

  const res = await fetchWithTimeout(MEDIA_UPLOAD, {
    method: "POST",
    timeoutMs: 30_000, // image upload can be a touch slower
    headers: {
      Authorization: auth,
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": String(body.length),
    },
    body,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`twitter media upload ${res.status}: ${t.slice(0, 200)}`);
  }
  const json = (await res.json()) as { media_id_string?: string };
  if (!json.media_id_string) {
    throw new Error("twitter media upload: no media_id_string");
  }
  return { mediaId: json.media_id_string };
}

// Post a tweet with up to 4 images. v2 endpoint accepts a media
// object with `media_ids` array — same v1.1 media_ids work here.
export async function postTweetWithImages(
  text: string,
  images: Buffer[],
): Promise<PostTweetResult> {
  const config = loadTwitterConfig();
  if (!config) return { status: "skipped", reason: "twitter not configured" };
  if (images.length === 0) return postTweet(text);
  if (images.length > 4) {
    return {
      status: "failed",
      reason: `twitter accepts max 4 images per tweet (got ${images.length})`,
    };
  }

  const body =
    text.length > MAX_TWEET_LEN ? text.slice(0, MAX_TWEET_LEN - 1) + "…" : text;

  try {
    const mediaIds: string[] = [];
    for (const img of images) {
      try {
        const { mediaId } = await uploadTwitterImage(img, config);
        mediaIds.push(mediaId);
      } catch (uploadErr) {
        const msg = (uploadErr as Error).message;
        // 402 (Free-tier CreditsDepleted), 403 perms, or 429 media-rate
        // limit is a billing/tier gate, not a transient outage. Hard
        // skip — a text-only post hurts the brand more than no post.
        // Operator sees `mediaBlocked: true` and knows to upgrade tier.
        if (/twitter media upload (402|403|429)/.test(msg)) {
          // eslint-disable-next-line no-console
          console.warn(
            `[twitter] Media upload blocked (${msg.slice(0, 120)}). Skipping the post entirely — fix the API tier to re-enable.`,
          );
          return {
            status: "skipped",
            reason: `media-upload-blocked: ${msg.slice(0, 200)}`,
            mediaBlocked: true,
          };
        }
        throw uploadErr;
      }
    }

    const auth = buildOAuth1Header({
      method: "POST",
      url: TWEETS_ENDPOINT,
      params: {},
      config,
    });

    const res = await fetchWithTimeout(TWEETS_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: body,
        media: { media_ids: mediaIds },
      }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return {
        status: "failed",
        reason: `twitter ${res.status}: ${t.slice(0, 300)}`,
      };
    }
    const json = (await res.json()) as { data?: { id?: string } };
    return { status: "sent", tweetId: json.data?.id };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}

// Post a Twitter thread — N tweets chained via reply.in_reply_to_tweet_id.
// Each tweet can optionally carry up to 4 images.
//
// Why threads: single dense tweets get reduced reach on X (algorithmic
// preference for engagement-per-tweet). Threading one pick per tweet
// gets every pick its own card in the timeline + every pick eligible
// for individual replies/quotes/retweets. Standard sports-betting
// Twitter pattern.
//
// Returns the first (lead) tweet's id + URL, plus the full array of
// all posted tweet ids so the caller can verify each one or roll back
// by deleting them if any failed mid-thread.
export interface ThreadTweet {
  text: string;
  images?: Buffer[];
}
export interface PostThreadResult {
  status: "sent" | "skipped" | "failed";
  leadTweetId?: string;
  leadUrl?: string;
  tweetIds?: string[]; // every tweet in the thread, in order
  reason?: string;
  // partial means SOME tweets posted before failure — caller may want
  // to delete them to avoid orphaned half-threads. We return them
  // so caller can decide.
  partial?: boolean;
  // True when we aborted because Twitter API tier blocks media upload
  // (Free-tier 402 CreditsDepleted, 403 perms, 429 media-rate-limit).
  // Surfaced through the result email + admin UI so the operator
  // knows to upgrade the API tier to fix it. Different from `failed`
  // because this is a known billing gate, not a transient outage.
  mediaBlocked?: boolean;
}

export async function postTweetThread(
  tweets: ThreadTweet[],
): Promise<PostThreadResult> {
  const config = loadTwitterConfig();
  if (!config) return { status: "skipped", reason: "twitter not configured" };
  if (tweets.length === 0) return { status: "skipped", reason: "no tweets" };
  if (tweets.length === 1) {
    // Fall through to existing single-tweet path for the degenerate case.
    if (tweets[0].images && tweets[0].images.length > 0) {
      const r = await postTweetWithImages(tweets[0].text, tweets[0].images);
      return {
        status: r.status,
        leadTweetId: r.tweetId,
        leadUrl: r.tweetId ? `https://x.com/i/web/status/${r.tweetId}` : undefined,
        tweetIds: r.tweetId ? [r.tweetId] : [],
        reason: r.reason,
      };
    }
    const r = await postTweet(tweets[0].text);
    return {
      status: r.status,
      leadTweetId: r.tweetId,
      leadUrl: r.tweetId ? `https://x.com/i/web/status/${r.tweetId}` : undefined,
      tweetIds: r.tweetId ? [r.tweetId] : [],
      reason: r.reason,
    };
  }

  const postedIds: string[] = [];
  let prevId: string | undefined = undefined;
  // Twitter Free tier returns HTTP 402 "CreditsDepleted" on media
  // uploads — paid Basic tier is required for image attachments. A
  // text-only thread on X looks bad next to the image-rich Bluesky/IG
  // post, so we'd rather post NOTHING than degrade. On the first
  // media-upload failure, abort the whole thread, return a structured
  // `skipped` with a `mediaBlocked: true` flag so the caller can flag
  // it loudly in the result email + admin UI.

  try {
    for (let i = 0; i < tweets.length; i++) {
      const t = tweets[i];
      const body =
        t.text.length > MAX_TWEET_LEN ? t.text.slice(0, MAX_TWEET_LEN - 1) + "…" : t.text;

      // Upload images for this tweet (if any). On 402/403/429 from any
      // media upload we abort the whole thread — no text-only fallback.
      // The caller surfaces `mediaBlocked: true` to the operator so
      // they know to upgrade tier.
      const mediaIds: string[] = [];
      if (t.images && t.images.length > 0) {
        for (const img of t.images.slice(0, 4)) {
          try {
            const { mediaId } = await uploadTwitterImage(img, config);
            mediaIds.push(mediaId);
          } catch (uploadErr) {
            const msg = (uploadErr as Error).message;
            // 402 (CreditsDepleted) on Free tier, 403 permission errors,
            // 429 rate-limit on media: this is a known billing/tier
            // gate, not a transient failure. Bail the thread.
            if (/twitter media upload (402|403|429)/.test(msg)) {
              // eslint-disable-next-line no-console
              console.warn(
                `[twitter] Media upload blocked (${msg.slice(0, 120)}). Skipping the X thread entirely — fix the API tier to re-enable.`,
              );
              return {
                status: "skipped",
                reason: `media-upload-blocked: ${msg.slice(0, 200)}`,
                mediaBlocked: true,
                tweetIds: postedIds,
                partial: postedIds.length > 0,
              };
            }
            throw uploadErr;
          }
        }
      }

      const auth = buildOAuth1Header({
        method: "POST",
        url: TWEETS_ENDPOINT,
        params: {},
        config,
      });

      const payload: Record<string, unknown> = { text: body };
      if (mediaIds.length > 0) payload.media = { media_ids: mediaIds };
      // Chain to previous tweet — this is what makes it a thread.
      if (prevId) payload.reply = { in_reply_to_tweet_id: prevId };

      const res = await fetchWithTimeout(TWEETS_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: auth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        return {
          status: "failed",
          reason: `twitter ${res.status} on tweet ${i + 1}/${tweets.length}: ${errText.slice(0, 200)}`,
          tweetIds: postedIds,
          partial: postedIds.length > 0,
        };
      }
      const json = (await res.json()) as { data?: { id?: string } };
      const id = json.data?.id;
      if (!id) {
        return {
          status: "failed",
          reason: `twitter: no id returned for tweet ${i + 1}/${tweets.length}`,
          tweetIds: postedIds,
          partial: postedIds.length > 0,
        };
      }
      postedIds.push(id);
      prevId = id;
    }
    return {
      status: "sent",
      leadTweetId: postedIds[0],
      leadUrl: `https://x.com/i/web/status/${postedIds[0]}`,
      tweetIds: postedIds,
    };
  } catch (err) {
    return {
      status: "failed",
      reason: (err as Error).message,
      tweetIds: postedIds,
      partial: postedIds.length > 0,
    };
  }
}

// --------------------------------------------------------------------
// OAuth 1.0a signature helpers (RFC 5849).
// --------------------------------------------------------------------

interface SigInput {
  method: string;
  url: string;
  params: Record<string, string>;
  config: TwitterConfig;
}

function buildOAuth1Header(input: SigInput): string {
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: input.config.apiKey,
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: input.config.accessToken,
    oauth_version: "1.0",
  };

  // Signature base string = METHOD & url & sorted-param-string. The
  // param string uses RFC 3986 percent-encoding on both keys and
  // values, sorted lexicographically by encoded key.
  const allParams = { ...oauthParams, ...input.params };
  const paramString = Object.keys(allParams)
    .sort()
    .map((k) => `${pct(k)}=${pct(allParams[k])}`)
    .join("&");
  const baseString = [
    input.method.toUpperCase(),
    pct(input.url),
    pct(paramString),
  ].join("&");

  const signingKey = `${pct(input.config.apiSecret)}&${pct(input.config.accessTokenSecret)}`;
  const signature = createHmac("sha1", signingKey).update(baseString).digest("base64");

  oauthParams.oauth_signature = signature;

  // Authorization header — only oauth_* params, double-quoted, comma-
  // separated. Order doesn't matter functionally but we sort for
  // readability in logs / debugging.
  const headerValue = Object.keys(oauthParams)
    .sort()
    .map((k) => `${pct(k)}="${pct(oauthParams[k])}"`)
    .join(", ");
  return `OAuth ${headerValue}`;
}

function pct(s: string): string {
  // RFC 3986 percent-encoding. encodeURIComponent leaves !'()* alone;
  // OAuth wants those encoded too.
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}
