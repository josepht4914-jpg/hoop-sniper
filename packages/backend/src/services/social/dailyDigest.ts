// Builds and sends the daily picks digest email.
//
// Flow per fire:
//   1. selectTopPicks(count=3) — same logic the X poster used. Dedupes
//      against the last 5 days of DailyPick rows so we don't re-pitch the
//      same player two days in a row.
//   2. For each pick: render the 1200×675 PNG card + generate the
//      ready-to-paste tweet text via Claude (or template fallback).
//   3. Compose an HTML email — one card per pick, with the tweet text in a
//      monospace block styled as a copy-pasteable code area, and the PNG
//      both embedded inline (cid:) AND attached so the user can download.
//   4. Send via Resend.
//   5. Record one DailyPick row per pick included in the email.
//
// Idempotency: the scheduler checks "already sent today?" before calling
// fire(), so this function trusts the caller. Manual /fire endpoints should
// be aware they'll send a duplicate email if called twice the same day.

import type { PrismaClient } from "@prisma/client";
import { selectTopPicks, type SelectedPick } from "./pickSelector";
import { renderHeroPickCard } from "./heroCardRenderer";
import { generateTweetText } from "./tweetCopy";
import { generateAnalyticalTweetText } from "./analyticalTweetCopy";
import { generateLongFormThread } from "./longFormThreadCopy";
import { generateLongFormAnalysis } from "./longFormAnalysis";
import { sendEmail } from "./emailClient";
import { SITE_HOST, SITE_URL } from "./brand";
import { postTweetThread, type ThreadTweet } from "./twitterClient";
import { postBlueskyThread, type ThreadBskyPost } from "./blueskyClient";
import { pickArchetypeForDate, type PostArchetype } from "./postArchetype";
import { tryGenerateMoneyFlex } from "./moneyFlexCopy";

export interface FireResult {
  status: "sent" | "skipped" | "failed";
  reason?: string;
  emailId?: string;
  pickCount?: number;
  picks?: Array<{ player: string; stat: string; side: string; line: number }>;
  // Present when opts.autoPostTweets is set. Independent of email status:
  // the email and the tweet thread are tried separately so one failing
  // doesn't block the other.
  twitter?: {
    status: "sent" | "skipped" | "failed";
    leadTweetId?: string;
    leadUrl?: string;
    tweetIds?: string[];
    reason?: string;
    partial?: boolean;
  };
  // Present when opts.autoPostBluesky is set. Same independent-failure
  // semantics as Twitter: Bluesky failing doesn't block Twitter (and
  // vice versa). Both fan out in parallel.
  bluesky?: {
    status: "sent" | "skipped" | "failed";
    rootUri?: string;
    postUris?: string[];
    reason?: string;
    partial?: boolean;
  };
}

export async function fireDailyDigest(
  prisma: PrismaClient,
  opts: {
    recipient: string;
    count?: number;
    dryRun?: boolean; // if true, builds but doesn't send (email + tweets)
    scheduledFor?: Date;
    // Opt-in auto-posting of the picks as a Twitter thread (single
    // chained thread of N tweets + a final reply with the site link).
    // Requires TWITTER_API_KEY / TWITTER_API_SECRET / TWITTER_ACCESS_TOKEN
    // / TWITTER_ACCESS_TOKEN_SECRET env vars. Independent of email send:
    // the digest still runs even if Twitter is unconfigured.
    autoPostTweets?: boolean;
    // Opt-in auto-posting of the same picks as a Bluesky thread (chained
    // app.bsky.feed.post replies with image embeds + a final reply with
    // the site link). Requires BLUESKY_HANDLE + BLUESKY_APP_PASSWORD.
    // Fires in parallel with the Twitter thread when both flags are on;
    // one platform failing doesn't block the other.
    autoPostBluesky?: boolean;
    // Pass-through to selectTopPicks: when true, in-progress games (already
    // tipped) are still eligible and the past-cutoff widens to 4h. Used by
    // admin manual fires that need to ship a deck after the slate started,
    // e.g. an operator running the post at 9pm ET when the 9am CT cron
    // missed its window.
    includeStartedGames?: boolean;
    // Override the daily archetype rotation. Useful for the admin
    // preview / fire endpoints when the operator wants to pick a voice
    // for a specific fire. When unset, pickArchetypeForDate decides.
    archetype?: PostArchetype;
    logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
  },
): Promise<FireResult> {
  const count = opts.count ?? 3;
  const scheduledFor = opts.scheduledFor ?? new Date();
  // Daily archetype rotation. The three voices are loud-capper /
  // analytical / money-flex — see postArchetype.ts for the rationale.
  // Money-flex falls back to loud-capper when yesterday didn't land
  // enough hits to brag about.
  const archetype: PostArchetype = opts.archetype ?? pickArchetypeForDate(scheduledFor);
  opts.logger?.info({ digest: "archetype", archetype });

  const picks = await selectTopPicks(prisma, {
    count,
    dedupeWindowDays: 5,
    includeStartedGames: opts.includeStartedGames ?? false,
  });
  if (picks.length === 0) {
    opts.logger?.info({ digest: "skip", reason: "no-picks" });
    return { status: "skipped", reason: "no-picks" };
  }

  // Archetype-aware tweet text generator. Money-flex is special: it
  // produces ONE post for the whole fire (a profit-flex summary of
  // yesterday), not one post per pick. If money-flex is eligible we
  // build it once outside the per-pick loop and short-circuit the
  // thread fan-out below.
  let moneyFlex: { text: string } | null = null;
  let effectiveArchetype: PostArchetype = archetype;
  if (archetype === "money-flex") {
    moneyFlex = await tryGenerateMoneyFlex(prisma, scheduledFor);
    if (!moneyFlex) {
      // Yesterday's hits didn't qualify (< 2 winners). Fall back to the
      // loud-capper voice rather than skipping the whole day — the user
      // gets a normal pick post on a non-flex day.
      effectiveArchetype = "loud-capper";
      opts.logger?.info({ digest: "money-flex-fallback", reason: "<2 hits yesterday" });
    } else {
      opts.logger?.info({ digest: "money-flex-eligible", textLen: moneyFlex.text.length });
    }
  }
  const tweetGenerator = effectiveArchetype === "analytical"
    ? generateAnalyticalTweetText
    : generateTweetText;

  // Render cards + tweet text + long-form analysis in parallel for each
  // pick. Three Claude Haiku calls per pick (tweet copy + analysis +
  // image render) but the renders run in parallel and the user is the
  // only recipient, so total cost is ~$0.01 per email.
  const built = await Promise.all(
    picks.map(async (pick, i) => {
      const [imagePng, tweetText, analysis] = await Promise.all([
        renderHeroPickCard(pick).catch((err) => {
          // eslint-disable-next-line no-console
          console.warn("[dailyDigest] heroCardRenderer failed:", (err as Error).message);
          return null;
        }),
        tweetGenerator(pick),
        generateLongFormAnalysis(pick),
      ]);
      return { pick, imagePng, tweetText, analysis, index: i };
    }),
  );

  const html = composeHtmlEmail(built, scheduledFor);
  const text = composePlainTextEmail(built, scheduledFor);
  const attachments = built
    .filter((b) => b.imagePng)
    .map((b, i) => ({
      filename: `pick-${i + 1}-${slug(b.pick.player.name)}.png`,
      contentBase64: b.imagePng!.toString("base64"),
      contentType: "image/png",
    }));

  const subject = `Hoop Sniper · ${formatDate(scheduledFor)} · ${picks.length} ${picks.length === 1 ? "pick" : "picks"}`;

  const pickSummary = built.map((b) => ({
    player: b.pick.player.name,
    stat: b.pick.statLabel,
    side: b.pick.side,
    line: b.pick.bookLine,
  }));

  // Email send + persist. Captured into a result so the Twitter step
  // below runs independently — a failing email shouldn't block tweets,
  // and vice versa. (Email is the audit trail for the operator; tweets
  // are the public output. Different concerns, different failure modes.)
  let emailStatus: "sent" | "skipped" | "failed";
  let emailReason: string | undefined;
  let emailId: string | undefined;

  if (opts.dryRun) {
    opts.logger?.info({ digest: "dry-run", picks: picks.length });
    await persistPicks(prisma, built, scheduledFor, "skipped", "dry-run");
    emailStatus = "skipped";
    emailReason = "dry-run";
  } else {
    try {
      const sent = await sendEmail({
        to: opts.recipient,
        subject,
        html,
        text,
        attachments,
      });
      opts.logger?.info({ digest: "sent", emailId: sent.id, picks: picks.length });
      await persistPicks(prisma, built, scheduledFor, "sent");
      emailStatus = "sent";
      emailId = sent.id;
    } catch (err) {
      opts.logger?.error({ digest: "send-failed", err: (err as Error).message });
      await persistPicks(prisma, built, scheduledFor, "failed", (err as Error).message);
      emailStatus = "failed";
      emailReason = (err as Error).message;
    }
  }

  // Auto-post fan-out. Twitter and Bluesky fire in parallel; each is
  // opt-in via its own flag. One platform's failure doesn't block the
  // other. dryRun is honored independently per platform (logs the plan,
  // no API call).
  //
  // Money-flex day: post the single profit-flex summary instead of the
  // per-pick thread. The picks themselves still got built + emailed —
  // we just don't pitch tonight's picks on socials because yesterday's
  // brag is the post for the day.
  // Long-form archetype: deep PropKitchen-style thread (4-5 tweets)
  // about the TOP pick only. Generated once here, then attached to
  // the lead tweet as the image. The other picks still appear in the
  // email body — long-form just narrows the social post to one player.
  const longFormThread =
    effectiveArchetype === "long-form" && built.length > 0
      ? await generateLongFormThread(built[0].pick).catch((err) => {
          opts.logger?.error({ digest: "long-form-failed", err: (err as Error).message });
          return null;
        })
      : null;

  const [twitter, bluesky] = await Promise.all([
    opts.autoPostTweets
      ? moneyFlex
        ? postSingleAsTweet(moneyFlex.text, built[0]?.imagePng ?? null, !!opts.dryRun, opts.logger)
        : longFormThread
          ? postLongFormThreadAsTweets(longFormThread, built[0]?.imagePng ?? null, !!opts.dryRun, opts.logger)
          : postPicksAsThread(built, !!opts.dryRun, opts.logger)
      : Promise.resolve<FireResult["twitter"]>(undefined),
    opts.autoPostBluesky
      ? moneyFlex
        ? postSingleAsBluesky(moneyFlex.text, built[0]?.imagePng ?? null, !!opts.dryRun, opts.logger)
        : longFormThread
          ? postLongFormThreadAsBluesky(longFormThread, built[0]?.imagePng ?? null, !!opts.dryRun, opts.logger)
          : postPicksAsBlueskyThread(built, !!opts.dryRun, opts.logger)
      : Promise.resolve<FireResult["bluesky"]>(undefined),
  ]);

  return {
    status: emailStatus,
    reason: emailReason,
    emailId,
    pickCount: picks.length,
    picks: pickSummary,
    twitter,
    bluesky,
  };
}

// Post the daily picks as a chained Twitter thread:
//   tweet 1     : pick #1 text + card image
//   tweet 2..N  : pick #i text + card image (reply to previous)
//   tweet N+1   : link reply ("Full breakdown 👇 <SITE_URL>")
//
// The final reply isolates the external link from the engagement-bearing
// tweets — X suppresses tweets that contain external links in the body,
// so putting the link in a reply preserves reach on the picks themselves
// while still giving readers a clickable path to the site.
async function postPicksAsThread(
  built: Array<{ pick: SelectedPick; imagePng: Buffer | null; tweetText: string }>,
  dryRun: boolean,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<FireResult["twitter"]> {
  if (built.length === 0) {
    return { status: "skipped", reason: "no picks" };
  }

  const thread: ThreadTweet[] = built.map((b) => ({
    text: b.tweetText,
    images: b.imagePng ? [b.imagePng] : undefined,
  }));
  thread.push({
    text: `Full breakdown + factor stack on each play 👇\n${SITE_URL}`,
  });

  if (dryRun) {
    logger?.info({
      digest: "twitter-dry-run",
      threadLength: thread.length,
      firstTweetPreview: thread[0].text.slice(0, 80),
    });
    return { status: "skipped", reason: "dry-run" };
  }

  const result = await postTweetThread(thread);
  if (result.status === "sent") {
    logger?.info({
      digest: "twitter-sent",
      leadTweetId: result.leadTweetId,
      leadUrl: result.leadUrl,
      tweetCount: result.tweetIds?.length,
    });
  } else {
    logger?.error({ digest: "twitter-failed", reason: result.reason, partial: result.partial });
  }
  return {
    status: result.status,
    leadTweetId: result.leadTweetId,
    leadUrl: result.leadUrl,
    tweetIds: result.tweetIds,
    reason: result.reason,
    partial: result.partial,
  };
}

// Bluesky-equivalent of postPicksAsThread. Same structure: one post per
// pick with its card, then a reply with the site link in a separate
// post. Bluesky doesn't algorithmically punish external links the way
// X does, but mirroring the structure keeps the two channels visually
// equivalent (and a separate link-reply post is easier for the operator
// to verify against the X equivalent at audit time).
async function postPicksAsBlueskyThread(
  built: Array<{ pick: SelectedPick; imagePng: Buffer | null; tweetText: string }>,
  dryRun: boolean,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<FireResult["bluesky"]> {
  if (built.length === 0) {
    return { status: "skipped", reason: "no picks" };
  }

  const thread: ThreadBskyPost[] = built.map((b) => ({
    text: b.tweetText,
    images: b.imagePng ? [b.imagePng] : undefined,
  }));
  thread.push({
    text: `Full breakdown + factor stack on each play 👇\n${SITE_URL}`,
  });

  if (dryRun) {
    logger?.info({
      digest: "bluesky-dry-run",
      threadLength: thread.length,
      firstPostPreview: thread[0].text.slice(0, 80),
    });
    return { status: "skipped", reason: "dry-run" };
  }

  const result = await postBlueskyThread(thread);
  if (result.status === "sent") {
    logger?.info({
      digest: "bluesky-sent",
      rootUri: result.rootUri,
      postCount: result.postUris?.length,
    });
  } else {
    logger?.error({ digest: "bluesky-failed", reason: result.reason, partial: result.partial });
  }
  return {
    status: result.status,
    rootUri: result.rootUri,
    postUris: result.postUris,
    reason: result.reason,
    partial: result.partial,
  };
}

// Single-post Twitter publisher for the money-flex archetype. Posts ONE
// tweet (the profit-flex summary) instead of a thread. Re-uses the first
// pick's hero card as the attached image so the post still has visual
// presence; brag posts without an image get half the engagement on X.
async function postSingleAsTweet(
  text: string,
  imagePng: Buffer | null,
  dryRun: boolean,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<FireResult["twitter"]> {
  if (dryRun) {
    logger?.info({ digest: "twitter-dry-run-flex", textLen: text.length });
    return { status: "skipped", reason: "dry-run" };
  }
  const thread: ThreadTweet[] = [
    { text, images: imagePng ? [imagePng] : undefined },
  ];
  const result = await postTweetThread(thread);
  if (result.status === "sent") {
    logger?.info({ digest: "twitter-sent-flex", leadTweetId: result.leadTweetId });
  } else {
    logger?.error({ digest: "twitter-flex-failed", reason: result.reason });
  }
  return {
    status: result.status,
    leadTweetId: result.leadTweetId,
    leadUrl: result.leadUrl,
    tweetIds: result.tweetIds,
    reason: result.reason,
    partial: result.partial,
  };
}

// Bluesky equivalent of postSingleAsTweet. Same single-post-with-image
// shape.
async function postSingleAsBluesky(
  text: string,
  imagePng: Buffer | null,
  dryRun: boolean,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<FireResult["bluesky"]> {
  if (dryRun) {
    logger?.info({ digest: "bluesky-dry-run-flex", textLen: text.length });
    return { status: "skipped", reason: "dry-run" };
  }
  const thread: ThreadBskyPost[] = [
    { text, images: imagePng ? [imagePng] : undefined },
  ];
  const result = await postBlueskyThread(thread);
  if (result.status === "sent") {
    logger?.info({ digest: "bluesky-sent-flex", rootUri: result.rootUri });
  } else {
    logger?.error({ digest: "bluesky-flex-failed", reason: result.reason });
  }
  return {
    status: result.status,
    rootUri: result.rootUri,
    postUris: result.postUris,
    reason: result.reason,
    partial: result.partial,
  };
}

// Long-form archetype publisher (Twitter). Takes the N-paragraph thread
// from longFormThreadCopy.ts and posts it as a chained Twitter thread.
// The lead tweet carries the hero card image; the rest are text-only
// since the content IS the focus, not the visual. Closes with a link
// reply for site traffic — same SITE_URL isolation pattern as the
// per-pick path to dodge X's external-link reach penalty.
async function postLongFormThreadAsTweets(
  threadTweets: string[],
  leadImagePng: Buffer | null,
  dryRun: boolean,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<FireResult["twitter"]> {
  if (threadTweets.length === 0) {
    return { status: "skipped", reason: "long-form generator returned empty thread" };
  }
  const thread: ThreadTweet[] = threadTweets.map((text, i) => ({
    text,
    images: i === 0 && leadImagePng ? [leadImagePng] : undefined,
  }));
  thread.push({ text: `Full breakdown + factor stack 👇\n${SITE_URL}` });

  if (dryRun) {
    logger?.info({
      digest: "twitter-dry-run-longform",
      threadLength: thread.length,
      firstTweetPreview: thread[0].text.slice(0, 80),
    });
    return { status: "skipped", reason: "dry-run" };
  }

  const result = await postTweetThread(thread);
  if (result.status === "sent") {
    logger?.info({
      digest: "twitter-sent-longform",
      leadTweetId: result.leadTweetId,
      tweetCount: result.tweetIds?.length,
    });
  } else {
    logger?.error({ digest: "twitter-longform-failed", reason: result.reason });
  }
  return {
    status: result.status,
    leadTweetId: result.leadTweetId,
    leadUrl: result.leadUrl,
    tweetIds: result.tweetIds,
    reason: result.reason,
    partial: result.partial,
  };
}

// Bluesky equivalent of postLongFormThreadAsTweets. Same chained-thread
// structure with image on the lead post only.
async function postLongFormThreadAsBluesky(
  threadTweets: string[],
  leadImagePng: Buffer | null,
  dryRun: boolean,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<FireResult["bluesky"]> {
  if (threadTweets.length === 0) {
    return { status: "skipped", reason: "long-form generator returned empty thread" };
  }
  const thread: ThreadBskyPost[] = threadTweets.map((text, i) => ({
    text,
    images: i === 0 && leadImagePng ? [leadImagePng] : undefined,
  }));
  thread.push({ text: `Full breakdown + factor stack 👇\n${SITE_URL}` });

  if (dryRun) {
    logger?.info({
      digest: "bluesky-dry-run-longform",
      threadLength: thread.length,
    });
    return { status: "skipped", reason: "dry-run" };
  }

  const result = await postBlueskyThread(thread);
  if (result.status === "sent") {
    logger?.info({
      digest: "bluesky-sent-longform",
      rootUri: result.rootUri,
      postCount: result.postUris?.length,
    });
  } else {
    logger?.error({ digest: "bluesky-longform-failed", reason: result.reason });
  }
  return {
    status: result.status,
    rootUri: result.rootUri,
    postUris: result.postUris,
    reason: result.reason,
    partial: result.partial,
  };
}

async function persistPicks(
  prisma: PrismaClient,
  built: Array<{ pick: SelectedPick; imagePng: Buffer | null; tweetText: string; analysis: string; index: number }>,
  scheduledFor: Date,
  status: "sent" | "skipped" | "failed",
  error?: string,
): Promise<void> {
  for (const b of built) {
    await prisma.dailyPick.create({
      data: {
        slot: b.index,
        scheduledFor,
        gameId: b.pick.gameId,
        playerId: b.pick.player.id,
        stat: b.pick.stat,
        bookLine: b.pick.bookLine,
        bookSide: b.pick.side,
        modelMid: b.pick.modelMid,
        edgeMagnitude: b.pick.edgeMagnitude,
        strengthTier: b.pick.strengthTier,
        tweetText: b.tweetText,
        // Cast Buffer → Uint8Array<ArrayBuffer> for Prisma's stricter
        // typing under newer @types/node (Buffer<ArrayBufferLike> no
        // longer auto-narrows to Uint8Array<ArrayBuffer>). Runtime
        // semantics are identical — Buffer is a Uint8Array subclass
        // and Node's Buffer is always backed by a regular ArrayBuffer
        // (never SharedArrayBuffer) so the cast is safe.
        imagePng: b.imagePng as unknown as Uint8Array<ArrayBuffer> | null,
        status,
        error,
      },
    });
  }
}

// ---------- HTML email composition ---------------------------------------

function composeHtmlEmail(
  built: Array<{ pick: SelectedPick; imagePng: Buffer | null; tweetText: string; analysis: string; index: number }>,
  scheduledFor: Date,
): string {
  const cards = built
    .map((b, i) => {
      const tierColor =
        b.pick.strengthTier === "strong" ? "#7c5cff" :
        b.pick.strengthTier === "moderate" ? "#5a8dff" :
        "#aab1c5";
      const sideColor = b.pick.side === "over" ? "#36c896" : "#ff6b6b";
      return `
        <tr><td style="padding-top: 32px;">
          <h2 style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 20px; color: #f4f6fb; margin: 0 0 8px 0;">
            #${i + 1} · ${escapeHtml(b.pick.player.name)} <span style="color:${tierColor}; font-size: 14px; padding: 3px 10px; border-radius: 999px; background:${tierColor}22; margin-left: 6px;">${b.pick.strengthTier.toUpperCase()}</span>
          </h2>
          <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 15px; color: #aab1c5; margin: 0 0 12px 0;">
            <span style="color:${sideColor}; font-weight: 700;">${b.pick.side.toUpperCase()} ${b.pick.bookLine.toFixed(1)} ${escapeHtml(b.pick.statLabel)}</span> ·
            ${escapeHtml(b.pick.matchup)} ·
            Model ${b.pick.modelMid.toFixed(1)} (range ${b.pick.modelLow.toFixed(1)}–${b.pick.modelHigh.toFixed(1)}) ·
            edge ${b.pick.edge >= 0 ? "+" : ""}${b.pick.edge.toFixed(1)} ·
            line via ${escapeHtml(b.pick.bookSource)}
          </p>
          ${b.imagePng ? `<div style="background: #161b29; border: 1px solid #2a2f44; border-radius: 8px; padding: 12px 16px; margin: 0 0 16px 0;">
            <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 13px; color: #aab1c5; margin: 0;">📎 <strong>Card image attached:</strong> <span style="font-family: ui-monospace, Menlo, Consolas, monospace; color: #f4f6fb;">pick-${i + 1}-${slug(b.pick.player.name)}.png</span> — drag onto your X post.</p>
          </div>` : ""}
          <!-- Full analysis (primary content). Each paragraph rendered with
               a small bottom margin so spacing in Gmail/Outlook stays
               consistent. -->
          <div style="margin: 0 0 16px 0;">
            <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 12px; color: #aab1c5; margin: 0 0 12px 0; letter-spacing: 1.5px;">FULL ANALYSIS</p>
            ${b.analysis
              .split(/\n\n+/)
              .map((p) => `<p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 15px; line-height: 1.6; color: #d8dceb; margin: 0 0 14px 0;">${escapeHtml(p.trim())}</p>`)
              .join("")}
          </div>
          <!-- Compressed tweet text in a code block for fast copy-paste. -->
          <div style="background: #161b29; border: 1px solid #2a2f44; border-radius: 8px; padding: 16px; margin: 0 0 12px 0;">
            <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 12px; color: #aab1c5; margin: 0 0 8px 0; letter-spacing: 1.5px;">QUICK-POST TWEET (≤280 CHARS)</p>
            <pre style="font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 14px; color: #f4f6fb; white-space: pre-wrap; word-wrap: break-word; margin: 0;">${escapeHtml(b.tweetText)}</pre>
          </div>
          <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 12px; color: #6c7691; margin: 0;">
            ${b.tweetText.length} / 280 chars · ${wordCount(b.analysis)} words in full analysis · attached: pick-${i + 1}-${slug(b.pick.player.name)}.png
          </p>
        </td></tr>
      `;
    })
    .join("");

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin: 0; padding: 0; background: #0b0e16; color: #f4f6fb;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background: #0b0e16;">
    <tr><td align="center" style="padding: 32px 16px;">
      <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width: 640px;">
        <tr><td style="padding-bottom: 8px; border-bottom: 1px solid #2a2f44;">
          <h1 style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 22px; color: #f4f6fb; margin: 0; letter-spacing: 2px;">HOOP SNIPER</h1>
          <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 14px; color: #aab1c5; margin: 4px 0 0 0;">Daily picks · ${escapeHtml(formatDate(scheduledFor))}</p>
        </td></tr>
        <tr><td style="padding-top: 16px;">
          <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 14px; color: #aab1c5; line-height: 1.5; margin: 0;">
            ${built.length} ${built.length === 1 ? "pick" : "picks"} from tonight's slate, sorted by edge × strength tier.
            For each, the tweet text below is ready to copy-paste — and the matching PNG card is attached
            (and embedded above) so you can drag it onto your post.
          </p>
        </td></tr>
        ${cards}
        <tr><td style="padding-top: 32px; padding-top: 32px; border-top: 1px solid #2a2f44;">
          <p style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 12px; color: #6c7691; margin: 0; line-height: 1.6;">
            Generated by <span style="color:#aab1c5;">${escapeHtml(SITE_HOST)}</span> ·
            edge magnitudes are |model − line|; tier thresholds match the admin grader ·
            picks dedupe against the last 5 days, so you won't see the same player back-to-back.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function composePlainTextEmail(
  built: Array<{ pick: SelectedPick; imagePng: Buffer | null; tweetText: string; analysis: string; index: number }>,
  scheduledFor: Date,
): string {
  const lines: string[] = [];
  lines.push(`HOOP SNIPER — Daily picks · ${formatDate(scheduledFor)}`);
  lines.push("");
  for (const b of built) {
    lines.push(`────────────────────────────────────────`);
    lines.push(`#${b.index + 1} · ${b.pick.player.name} [${b.pick.strengthTier.toUpperCase()}]`);
    lines.push(`${b.pick.side.toUpperCase()} ${b.pick.bookLine.toFixed(1)} ${b.pick.statLabel} · ${b.pick.matchup}`);
    lines.push(`Model ${b.pick.modelMid.toFixed(1)} · edge ${b.pick.edge >= 0 ? "+" : ""}${b.pick.edge.toFixed(1)} · line via ${b.pick.bookSource}`);
    lines.push("");
    lines.push("FULL ANALYSIS");
    lines.push(b.analysis);
    lines.push("");
    lines.push("QUICK-POST TWEET");
    lines.push(b.tweetText);
    lines.push("");
  }
  return lines.join("\n");
}

function formatDate(d: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(d);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30);
}

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}
