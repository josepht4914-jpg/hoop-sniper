// Reddit OAuth 2.0 + post-submission client. Uses the "script" app
// type — same as Reddit's bot ecosystem standard — so no developer
// review is required, just a registered app at
// https://www.reddit.com/prefs/apps (choose "script" type).
//
// We are deliberately semi-automatic: this module exposes
// `postRedditDraft(draftId)` so a human admin click triggers each
// post. The /daily/ cron generates drafts but NEVER posts them
// directly. This keeps the account in good standing under Reddit's
// 9:1 self-promotion rule + lets us hand-tune copy per-subreddit.
//
// Required env (all four):
//   REDDIT_CLIENT_ID         from the prefs/apps page (under app name)
//   REDDIT_CLIENT_SECRET     from the prefs/apps page
//   REDDIT_USERNAME          the actual reddit username for the account
//   REDDIT_PASSWORD          that account's password
//   REDDIT_USER_AGENT        any descriptive UA string per Reddit's TOS,
//                            e.g. "hoopsniper:nba-picks:v1 (by /u/yourname)"

import { fetchWithTimeout } from "./httpUtils";

const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const SUBMIT_URL = "https://oauth.reddit.com/api/submit";

export interface RedditConfig {
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  userAgent: string;
}

export interface SubmitRedditResult {
  status: "sent" | "skipped" | "failed";
  url?: string;
  id?: string;
  reason?: string;
}

export function loadRedditConfig(): RedditConfig | null {
  const clientId = process.env.REDDIT_CLIENT_ID;
  const clientSecret = process.env.REDDIT_CLIENT_SECRET;
  const username = process.env.REDDIT_USERNAME;
  const password = process.env.REDDIT_PASSWORD;
  const userAgent = process.env.REDDIT_USER_AGENT;
  if (!clientId || !clientSecret || !username || !password || !userAgent) {
    return null;
  }
  return { clientId, clientSecret, username, password, userAgent };
}

async function getAccessToken(config: RedditConfig): Promise<string> {
  // Password grant — only allowed for "script" type apps where the
  // app owner == the account being posted as. Returns a token good
  // for 1 hour. We don't cache; each admin click logs in fresh
  // because posts are infrequent and the round-trip is cheap.
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
  const res = await fetchWithTimeout(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": config.userAgent,
    },
    body: new URLSearchParams({
      grant_type: "password",
      username: config.username,
      password: config.password,
    }).toString(),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`reddit token ${res.status}: ${t.slice(0, 200)}`);
  }
  const json = (await res.json()) as { access_token?: string; error?: string };
  if (!json.access_token) {
    throw new Error(`reddit token: no access_token (${json.error ?? "unknown"})`);
  }
  return json.access_token;
}

export async function submitReddit(opts: {
  subreddit: string;
  title: string;
  body: string;
}): Promise<SubmitRedditResult> {
  const config = loadRedditConfig();
  if (!config) return { status: "skipped", reason: "reddit not configured" };

  // Reddit enforces a 300-char title cap and a 40,000-char body cap.
  // We defensively trim title; body is much longer than we'd ever
  // generate so it's left as-is.
  const title = opts.title.length > 300 ? opts.title.slice(0, 299) + "…" : opts.title;
  // Strip the leading "r/" if the caller included it — submit API
  // expects the bare subreddit name.
  const sr = opts.subreddit.replace(/^r\//i, "");

  try {
    const token = await getAccessToken(config);

    const params = new URLSearchParams({
      sr,
      kind: "self", // text post (vs "link")
      title,
      text: opts.body,
      api_type: "json",
      // resubmit=true allows the same title within the sub if Reddit
      // detected it as a near-duplicate. We rely on our own
      // RedditDraft.@@unique([slateDate, subreddit]) for dedupe.
      resubmit: "true",
      // sendreplies=false — picks aren't a discussion the bot
      // account wants pinged about every comment.
      sendreplies: "false",
    });

    const res = await fetchWithTimeout(SUBMIT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": config.userAgent,
      },
      body: params.toString(),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { status: "failed", reason: `reddit submit ${res.status}: ${t.slice(0, 200)}` };
    }
    // Reddit's response shape (with api_type=json):
    //   { json: { errors: [...], data: { url, id, name, ... } } }
    const data = (await res.json()) as {
      json?: { errors?: Array<unknown>; data?: { url?: string; id?: string } };
    };
    const errors = data.json?.errors ?? [];
    if (errors.length > 0) {
      return { status: "failed", reason: `reddit errors: ${JSON.stringify(errors).slice(0, 300)}` };
    }
    return {
      status: "sent",
      url: data.json?.data?.url,
      id: data.json?.data?.id,
    };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}
