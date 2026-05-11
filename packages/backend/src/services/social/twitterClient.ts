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
