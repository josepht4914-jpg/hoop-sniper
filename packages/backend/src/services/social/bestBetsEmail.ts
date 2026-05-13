// Daily 2pm-Central "Top 3 Best Bets" email.
//
// Why this exists: the user wants today's curated picks delivered to a
// fixed inbox at 14:00 America/Chicago each day. We reuse the exact
// ranking the BestBetsPage uses (computeBestBets) and the existing
// Resend transport (sendEmail) — no new dependencies, no duplicated
// scoring logic.
//
// Schedule pattern mirrors `services/social/emailScheduler.ts`: a 60s
// setInterval that checks Central wall-clock time via Intl, with an
// in-memory dedupe so we only fire once per local calendar day even
// when the tick lands inside a 2-minute window. DST-correct without
// any extra cron library.
//
// Disabled with BEST_BETS_EMAIL_ENABLED=false. Recipient is a hardcoded
// constant — change `BEST_BETS_RECIPIENT` below to redirect.

import type { PrismaClient } from "@prisma/client";
import {
  type BestBet,
  type BestGameBet,
} from "../bestBets/computeBestBets";
import { writeSnapshot } from "../bestBets/bestBetsSnapshot";
import { sendEmail } from "./emailClient";
import { postTweet, postTweetWithImages } from "./twitterClient";
import { postBluesky, postBlueskyWithImages } from "./blueskyClient";
import { generateRedditDrafts } from "./redditDrafts";
import { runDailyReelPipeline } from "./dailyReel";
import { renderVariant, type VariantId } from "./variants";

// Default operator inbox. Overridable via BEST_BETS_RECIPIENT env so a
// staging deploy can redirect to a different address without code change.
// Exported so the social-preview admin endpoint can reuse it — the
// preview path needs to land in a Resend-owned inbox until we verify
// a domain, and this is the address registered on the Resend account.
export const BEST_BETS_RECIPIENT =
  process.env.BEST_BETS_RECIPIENT ?? "jtsai9119@gmail.com";

// Branding accents for the HTML email. Cyan matches the LFG accent on
// the frontend (`var(--accent)` resolves to a cyan in the dark theme).
const BRAND_ACCENT = "#22d3ee";
const BRAND_DARK = "#0b0e16";
const BRAND_TEXT = "#f4f6fb";
const BRAND_MUTED = "#aab1c5";
const BRAND_BORDER = "#2a2f44";
const BRAND_SURFACE = "#161b29";

// Stat-unit display, mirrors STAT_UNIT in BestBetsPage.tsx.
const STAT_UNIT: Record<string, string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3PM",
  pra: "PRA",
};

export interface FireBestBetsResult {
  status: "sent" | "failed";
  emailId?: string;
  pickCount: number;
  reason?: string;
  // Social distribution outcomes — each channel runs independently,
  // none can flip the overall status. Email landing in inbox is
  // still the contract; everything below is best-effort exposure.
  tweetStatus?: "sent" | "skipped" | "failed";
  tweetId?: string;
  tweetReason?: string;
  // True when X was skipped specifically because the API tier blocks
  // media upload (Free-tier 402 CreditsDepleted). Different from a
  // generic skip — the operator sees this in the result email and
  // knows the fix is "upgrade to Basic" not "investigate logs".
  tweetMediaBlocked?: boolean;
  blueskyStatus?: "sent" | "skipped" | "failed";
  blueskyUri?: string;
  // Which copy variant fired tonight (v-a / v-b / v-c). Stamped on
  // both the SocialPost rows AND returned here so the cron-result
  // log line records what shipped.
  variant?: VariantId;
}

interface Logger {
  info: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export async function fireBestBetsEmail(
  prisma: PrismaClient,
  opts: {
    recipient?: string;
    logger?: Logger;
    now?: Date;
  } = {},
): Promise<FireBestBetsResult> {
  const recipient = opts.recipient ?? BEST_BETS_RECIPIENT;
  const now = opts.now ?? new Date();
  const logger = opts.logger;

  // The whole job is wrapped in try/catch by the caller (scheduler /
  // admin endpoint) — this function still does its own catch around
  // the send so a Resend failure is reported as a structured result
  // rather than thrown.
  //
  // 2pm CT job is the AUTHORITATIVE writer of daily_best_bet_snapshots.
  // writeSnapshot computes fresh AND upserts today's row so the
  // BestBetsPage route reads exactly what this email/socials shipped
  // (was the user-reported bug: picks shifted between page reloads
  // because every request recomputed independently of the email job).
  const { result } = await writeSnapshot(prisma, "scheduler", {
    logger,
    now,
  });
  // Page shows player props as the primary list, game lines below.
  // "Top 3" mirrors that priority: take the top 3 player picks; if
  // fewer than 3 exist, supplement from game-line bets in score order
  // so we always send something useful when there's any qualifying
  // edge on the slate.
  const top: BestBet[] = result.data.slice(0, 3);
  const supplementGameBets = result.gameBets.slice(0, Math.max(0, 3 - top.length));

  const subject = `LFG · Top 3 best bets — ${formatSubjectDate(now)}`;
  const html = renderHtml(top, supplementGameBets, now);
  const text = renderText(top, supplementGameBets, now);

  try {
    const { id } = await sendEmail({ to: recipient, subject, html, text });
    const pickCount = top.length + supplementGameBets.length;
    logger?.info({ bestBetsEmail: "sent", emailId: id, recipient, pickCount });

    // Social fan-out AFTER the email succeeds. New ordering (May 2026):
    //   1. Reddit drafts (DB-only, fast)
    //   2. Video pipeline (renders reel + carousel slides, posts to
    //      YouTube + IG Reels + IG Carousel + Threads, returns the
    //      slide PNGs back so X + Bluesky can attach them)
    //   3. X + Bluesky in parallel, WITH image attachments if the
    //      video pipeline produced them
    //
    // Why this order: image attachments on X + Bluesky get 2-3× the
    // engagement of text-only posts. We re-use the same rendered
    // square slides instead of running the renderer twice, so the
    // marginal cost is zero — we just wait on the video pipeline
    // before the parallel-with-images fan-out.
    const slateDate = ymdInCentral(now);
    const rendered =
      top.length === 0 && supplementGameBets.length === 0
        ? null
        : renderVariant({ top, supplement: supplementGameBets, now });

    let tweetStatus: "sent" | "skipped" | "failed" = "skipped";
    let tweetId: string | undefined;
    let tweetReason: string | undefined;
    let tweetMediaBlocked = false;
    let blueskyStatus: "sent" | "skipped" | "failed" = "skipped";
    let blueskyUri: string | undefined;

    // Reddit drafts FIRST (fast, decouples from the long video path).
    try {
      const r = await generateRedditDrafts(prisma, { now, logger });
      logger?.info({ bestBetsEmail: "reddit-drafts", ...r });
    } catch (rdErr) {
      logger?.error({
        bestBetsEmail: "reddit-drafts-error",
        err: (rdErr as Error).message,
      });
    }

    // Video pipeline. Returns square image buffers for X + Bluesky
    // to attach. Skipped if ENABLE_VIDEO_PIPELINE not set.
    let imageBuffers: Buffer[] = [];
    try {
      const r = await runDailyReelPipeline(prisma, { now, logger });
      logger?.info({
        bestBetsEmail: "video-pipeline",
        status: r.status,
        youtube: r.youtubeStatus,
        igReel: r.instagramReelStatus,
        igCarousel: r.instagramCarouselStatus,
        threads: r.threadsStatus,
      });
      if (r.squareImageBuffers && r.squareImageBuffers.length > 0) {
        imageBuffers = r.squareImageBuffers;
      }
    } catch (vpErr) {
      logger?.error({
        bestBetsEmail: "video-pipeline-error",
        err: (vpErr as Error).message,
      });
    }

    // X + Bluesky parallel, with image attachments when available.
    if (!rendered) {
      logger?.info({ bestBetsEmail: "social-skipped", reason: "no picks today" });
    } else {
      const [tw, bsk] = await Promise.allSettled([
        fireTweet(rendered, slateDate, prisma, logger, imageBuffers),
        fireBluesky(rendered, slateDate, prisma, logger, imageBuffers),
      ]);
      if (tw.status === "fulfilled") {
        tweetStatus = tw.value.status;
        tweetId = tw.value.id;
        tweetReason = tw.value.reason;
        tweetMediaBlocked = tw.value.mediaBlocked === true;
        if (tweetMediaBlocked) {
          logger?.error({
            bestBetsEmail: "tweet-media-blocked",
            reason: tw.value.reason,
            hint: "Twitter API tier blocks media upload (Free=402 CreditsDepleted). Upgrade to Basic ($100/mo) at developer.x.com to fix.",
          });
          // Fire a SEPARATE alert email so the operator sees the X
          // outage in their inbox the same day, not buried in logs.
          // Best-effort — a failure to send the alert doesn't change
          // the overall cron status.
          try {
            await sendEmail({
              to: recipient,
              subject: "ALERT: Hoop Sniper X (Twitter) post skipped — API tier blocks media",
              html: renderXBlockedAlertHtml(tw.value.reason ?? "media-upload-blocked"),
              text: renderXBlockedAlertText(tw.value.reason ?? "media-upload-blocked"),
            });
          } catch (alertErr) {
            logger?.error({
              bestBetsEmail: "x-blocked-alert-failed",
              err: (alertErr as Error).message,
            });
          }
        }
      } else {
        tweetStatus = "failed";
        tweetReason = tw.reason?.message;
        logger?.error({ bestBetsEmail: "tweet-error", err: tw.reason?.message });
      }
      if (bsk.status === "fulfilled") {
        blueskyStatus = bsk.value.status;
        blueskyUri = bsk.value.uri;
      } else {
        blueskyStatus = "failed";
        logger?.error({ bestBetsEmail: "bluesky-error", err: bsk.reason?.message });
      }
    }

    return {
      status: "sent",
      emailId: id,
      pickCount,
      tweetStatus,
      tweetId,
      tweetReason,
      tweetMediaBlocked,
      blueskyStatus,
      blueskyUri,
      variant: rendered?.variant,
    };
  } catch (err) {
    const message = (err as Error).message;
    logger?.error({ bestBetsEmail: "send-failed", err: message });
    return { status: "failed", reason: message, pickCount: 0 };
  }
}

// --------------------------------------------------------------------
// Per-platform fire-and-record helpers. Each returns {status, id?, uri?}
// after attempting the post, recording the SocialPost row, and logging
// the outcome. Designed to be Promise.allSettled'd so a failure or
// timeout on one platform can't bubble out and cancel siblings.
// --------------------------------------------------------------------

async function fireTweet(
  rendered: { text: string; variant: VariantId; utmCampaign: string },
  slateDate: string,
  prisma: PrismaClient,
  logger: Logger | undefined,
  imageBuffers: Buffer[] = [],
): Promise<{
  status: "sent" | "skipped" | "failed";
  id?: string;
  reason?: string;
  mediaBlocked?: boolean;
}> {
  // If the video pipeline produced slide images, attach up to 4 to
  // the tweet. Twitter's engagement boost for image-attached tweets
  // is well-documented (~2-3× retweets vs text-only).
  const r =
    imageBuffers.length > 0
      ? await postTweetWithImages(rendered.text, imageBuffers.slice(0, 4))
      : await postTweet(rendered.text);
  await recordSocialPost(prisma, {
    platform: "twitter",
    variant: rendered.variant,
    slateDate,
    body: rendered.text,
    utmCampaign: rendered.utmCampaign,
    status: r.status,
    externalId: r.tweetId,
    errorMsg: r.reason,
  });
  if (r.status === "sent")
    logger?.info({ bestBetsEmail: "tweet-sent", tweetId: r.tweetId, variant: rendered.variant });
  else if (r.status === "failed")
    logger?.error({ bestBetsEmail: "tweet-failed", reason: r.reason });
  else logger?.info({ bestBetsEmail: "tweet-skipped", reason: r.reason });
  return {
    status: r.status,
    id: r.tweetId,
    reason: r.reason,
    mediaBlocked: r.mediaBlocked === true,
  };
}

async function fireBluesky(
  rendered: { text: string; variant: VariantId; utmCampaign: string },
  slateDate: string,
  prisma: PrismaClient,
  logger: Logger | undefined,
  imageBuffers: Buffer[] = [],
): Promise<{ status: "sent" | "skipped" | "failed"; uri?: string }> {
  // Same image-attach treatment as the tweet path. Bluesky supports
  // up to 4 image embeds per post and the algorithm strongly favors
  // visual content over plain text.
  const r =
    imageBuffers.length > 0
      ? await postBlueskyWithImages(rendered.text, imageBuffers.slice(0, 4))
      : await postBluesky(rendered.text);
  await recordSocialPost(prisma, {
    platform: "bluesky",
    variant: rendered.variant,
    slateDate,
    body: rendered.text,
    utmCampaign: rendered.utmCampaign,
    status: r.status,
    externalId: r.uri,
    externalUrl: r.uri,
    errorMsg: r.reason,
  });
  if (r.status === "sent")
    logger?.info({ bestBetsEmail: "bluesky-sent", uri: r.uri, variant: rendered.variant });
  else if (r.status === "failed")
    logger?.error({ bestBetsEmail: "bluesky-failed", reason: r.reason });
  else logger?.info({ bestBetsEmail: "bluesky-skipped", reason: r.reason });
  return { status: r.status, uri: r.uri };
}

// --------------------------------------------------------------------
// SocialPost recorder. Every outbound post (success, fail, skip)
// writes a row keyed by (platform, slateDate, variant) so the admin
// tab can render a "what shipped today" + "which variants pulled
// the most click-throughs" view. Best-effort: a DB write failure
// here is now LOGGED (was silently swallowed) so missing rows show
// up somewhere — but it still doesn't bubble, since the platform
// post already happened.
// --------------------------------------------------------------------

async function recordSocialPost(
  prisma: PrismaClient,
  row: {
    platform: string;
    variant: VariantId | null;
    slateDate: string;
    body: string;
    utmCampaign: string;
    status: "sent" | "skipped" | "failed";
    externalId?: string | null;
    externalUrl?: string | null;
    errorMsg?: string | null;
  },
): Promise<void> {
  try {
    await prisma.socialPost.create({
      data: {
        platform: row.platform,
        variant: row.variant ?? null,
        slateDate: row.slateDate,
        body: row.body,
        utmCampaign: row.utmCampaign,
        status: row.status,
        externalId: row.externalId ?? null,
        externalUrl: row.externalUrl ?? null,
        errorMsg: row.errorMsg ?? null,
      },
    });
  } catch (err) {
    // P2 hygiene fix: don't bubble (the platform post already
    // happened — attribution is best-effort), but DO emit a warning
    // line so silent DB-write failures don't accumulate invisibly.
    // Common cause when this fires: the SocialPost table hasn't
    // been pushed to prod yet, OR a schema field type drift.
    // eslint-disable-next-line no-console
    console.warn("[recordSocialPost] DB write failed:", (err as Error).message);
  }
}

// --------------------------------------------------------------------
// Scheduler — fires once a day at 14:00 America/Chicago. Uses the same
// 60s setInterval + Intl-based wall-clock check that emailScheduler.ts
// uses, so DST transitions are handled by the OS time-zone DB.
// --------------------------------------------------------------------

const FIRE_HOUR_CT = 14;
const TICK_MS = 60_000;

export interface BestBetsSchedulerHandle {
  cancel: () => void;
}

export function startBestBetsEmailScheduler(
  prisma: PrismaClient,
  logger?: Logger,
): BestBetsSchedulerHandle {
  if (process.env.BEST_BETS_EMAIL_ENABLED === "false") {
    logger?.info({ bestBetsEmail: "scheduler-disabled" });
    return { cancel: () => undefined };
  }
  const sentToday = new Set<string>();
  const handle = setInterval(async () => {
    try {
      const now = new Date();
      const ct = centralHourMinute(now);
      // Two-minute window after the fire hour catches the case where
      // the tick lands at 14:00:59 (we'd see hour=14, minute=0) or
      // at 14:01:30 (hour=14, minute=1). Beyond minute 2 we skip so
      // a paused-then-resumed laptop doesn't fire late at 14:30.
      if (ct.hour !== FIRE_HOUR_CT || ct.minute > 2) return;
      const dateKey = ymdInCentral(now);
      if (sentToday.has(dateKey)) return;
      sentToday.add(dateKey);
      logger?.info({ bestBetsEmail: "tick", hourCt: FIRE_HOUR_CT });
      const r = await fireBestBetsEmail(prisma, { logger });
      logger?.info({ bestBetsEmail: "result", ...r });
    } catch (err) {
      // Top-level catch ensures a thrown error inside the tick (e.g.
      // a Prisma timeout during computeBestBets) doesn't crash the
      // backend process.
      logger?.error({ bestBetsEmail: "tick-error", err: (err as Error).message });
    }
  }, TICK_MS);
  return { cancel: () => clearInterval(handle) };
}

// --------------------------------------------------------------------
// Rendering — plain text + HTML.
// --------------------------------------------------------------------

// Operator-facing alert when the daily X post was skipped because
// the Twitter API tier blocks media upload. Plain prose, no brand
// styling — it's a system alert, not a marketing email.
function renderXBlockedAlertHtml(reason: string): string {
  return `<!DOCTYPE html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#0b0e16;max-width:560px;margin:24px auto;padding:0 16px;">
  <h2 style="font-size:18px;margin:0 0 12px;">X (Twitter) post skipped today</h2>
  <p>Today's daily post shipped on Bluesky, IG, and email. X was <strong>skipped</strong> because the Twitter API tier doesn't allow media upload, and the post requires its image to look right.</p>
  <p><strong>Error from Twitter:</strong></p>
  <pre style="background:#f4f4f8;padding:10px;border-radius:6px;font-size:13px;white-space:pre-wrap;">${escapeHtmlAlert(reason)}</pre>
  <p><strong>Fix:</strong> upgrade the API project to <a href="https://developer.x.com/en/portal/products/basic">Basic tier ($100/mo)</a> at developer.x.com. Media upload is gated behind Basic; Free tier returns 402 CreditsDepleted on any image POST.</p>
  <p>Until that's fixed, X will keep skipping. Bluesky/IG/email are unaffected.</p>
  <p style="color:#6c7691;font-size:12px;margin-top:24px;">Hoop Sniper · automated alert</p>
  </body></html>`;
}

function renderXBlockedAlertText(reason: string): string {
  return [
    "Hoop Sniper — X (Twitter) post skipped today",
    "",
    "Today's daily post shipped on Bluesky, IG, and email. X was SKIPPED because the Twitter API tier blocks media upload.",
    "",
    `Error from Twitter: ${reason}`,
    "",
    "Fix: upgrade the API project to Basic tier ($100/mo) at developer.x.com.",
    "Media upload is gated behind Basic; Free tier returns 402 CreditsDepleted on any image POST.",
    "",
    "Until then, X will keep skipping. Bluesky/IG/email are unaffected.",
  ].join("\n");
}

function escapeHtmlAlert(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return c;
    }
  });
}

function renderText(
  top: BestBet[],
  supplement: BestGameBet[],
  now: Date,
): string {
  const lines: string[] = [];
  lines.push(`LFG — Top 3 best bets · ${formatLongDate(now)}`);
  lines.push("");
  if (top.length === 0 && supplement.length === 0) {
    lines.push("No bets today — no qualifying edges from the model.");
    lines.push("");
    lines.push("This is a feature, not a bug: the model only flags picks");
    lines.push("when a strong edge AND independent confirmation align.");
    return lines.join("\n");
  }
  let rank = 1;
  for (const b of top) {
    lines.push(`────────────────────────────────────────`);
    lines.push(`#${rank} · ${b.playerName} (${b.teamAbbr}) — ${b.gameLabel}`);
    lines.push(
      `${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${STAT_UNIT[b.stat] ?? b.stat}` +
        ` · model ${b.modelLow.toFixed(1)}–${b.modelHigh.toFixed(1)} (mid ${b.modelMid.toFixed(1)})` +
        ` · edge ${b.edge >= 0 ? "+" : ""}${b.edge.toFixed(1)} · ${b.bookSource}`,
    );
    lines.push(`Tier: ${b.strengthTier.toUpperCase()} · ${b.rationale}`);
    if (b.expertTopRationale) {
      lines.push(`Expert: "${b.expertTopRationale}"`);
    }
    lines.push("");
    rank++;
  }
  for (const g of supplement) {
    lines.push(`────────────────────────────────────────`);
    lines.push(`#${rank} · ${g.gameLabel} — ${g.market.toUpperCase()}`);
    lines.push(`${formatGameSide(g)} · ${g.rationale}`);
    lines.push("");
    rank++;
  }
  lines.push("Sent automatically at 14:00 CT. View live: /best-bets");
  return lines.join("\n");
}

function renderHtml(
  top: BestBet[],
  supplement: BestGameBet[],
  now: Date,
): string {
  const empty = top.length === 0 && supplement.length === 0;
  const cards: string[] = [];
  let rank = 1;
  for (const b of top) {
    cards.push(renderPlayerCard(b, rank));
    rank++;
  }
  for (const g of supplement) {
    cards.push(renderGameCard(g, rank));
    rank++;
  }

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${BRAND_DARK};color:${BRAND_TEXT};font-family:-apple-system,Segoe UI,Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${BRAND_DARK};">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;">
        <tr><td style="padding-bottom:12px;border-bottom:1px solid ${BRAND_BORDER};">
          <h1 style="font-size:24px;color:${BRAND_ACCENT};margin:0;letter-spacing:3px;font-weight:800;">LFG</h1>
          <p style="font-size:14px;color:${BRAND_MUTED};margin:6px 0 0 0;">Top 3 best bets · ${escapeHtml(formatLongDate(now))}</p>
        </td></tr>
        ${empty ? renderEmptyState() : cards.join("")}
        <tr><td style="padding-top:24px;border-top:1px solid ${BRAND_BORDER};">
          <p style="font-size:12px;color:#6c7691;margin:0;line-height:1.6;">
            Same ranking as the live <span style="color:${BRAND_ACCENT};">Today's Best Bets</span> page —
            picks must clear the strong-edge threshold AND have at least one independent confirmation
            (sharp money or expert agreement). Sent daily at 14:00 Central.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function renderEmptyState(): string {
  return `
    <tr><td style="padding:48px 0;text-align:center;">
      <div style="font-size:44px;margin-bottom:12px;">—</div>
      <h2 style="font-size:18px;color:${BRAND_TEXT};margin:0 0 8px 0;">No bets today</h2>
      <p style="font-size:14px;color:${BRAND_MUTED};margin:0;line-height:1.5;max-width:420px;display:inline-block;">
        No qualifying edges from the model. Either the slate has nothing standout
        or the expert-pick refresh hasn't run yet for tonight's games.
      </p>
    </td></tr>
  `;
}

function renderPlayerCard(b: BestBet, rank: number): string {
  const tierColor =
    b.strengthTier === "strong" ? BRAND_ACCENT :
    b.strengthTier === "moderate" ? "#5a8dff" :
    "#aab1c5";
  const sideColor = b.side === "over" ? "#36c896" : "#ff6b6b";
  const unit = STAT_UNIT[b.stat] ?? b.stat;
  return `
    <tr><td style="padding-top:24px;">
      <div style="background:${BRAND_SURFACE};border:1px solid ${BRAND_BORDER};border-left:4px solid ${tierColor};border-radius:10px;padding:18px 20px;">
        <div style="font-size:13px;color:${BRAND_MUTED};letter-spacing:1.5px;font-weight:700;margin-bottom:6px;">
          #${rank} · ${escapeHtml(b.gameLabel)} · <span style="color:${tierColor};">${b.strengthTier.toUpperCase()}</span>
        </div>
        <div style="font-size:18px;color:${BRAND_TEXT};font-weight:700;margin-bottom:6px;">
          ${escapeHtml(b.playerName)} <span style="font-size:13px;color:${BRAND_MUTED};font-weight:600;">· ${escapeHtml(b.teamAbbr)}</span>
        </div>
        <div style="font-size:15px;margin-bottom:10px;">
          <span style="color:${sideColor};font-weight:800;letter-spacing:0.5px;">${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${escapeHtml(unit)}</span>
          <span style="color:${BRAND_MUTED};font-weight:500;"> · model ${b.modelLow.toFixed(1)}–${b.modelHigh.toFixed(1)} (mid ${b.modelMid.toFixed(1)})</span>
          <span style="color:${BRAND_MUTED};font-weight:500;"> · edge <strong style="color:${sideColor};">${b.edge >= 0 ? "+" : ""}${b.edge.toFixed(1)}</strong></span>
        </div>
        <div style="font-size:12px;color:${BRAND_MUTED};margin-bottom:${b.expertTopRationale ? "8px" : "0"};">
          ${escapeHtml(b.rationale || "model edge")} · line via ${escapeHtml(b.bookSource)}
        </div>
        ${b.expertTopRationale ? `<div style="font-size:13px;color:${BRAND_TEXT};font-style:italic;border-left:2px solid ${BRAND_BORDER};padding-left:10px;margin-top:6px;">&ldquo;${escapeHtml(b.expertTopRationale)}&rdquo;</div>` : ""}
      </div>
    </td></tr>
  `;
}

function renderGameCard(g: BestGameBet, rank: number): string {
  return `
    <tr><td style="padding-top:24px;">
      <div style="background:${BRAND_SURFACE};border:1px solid ${BRAND_BORDER};border-left:4px solid ${BRAND_ACCENT};border-radius:10px;padding:18px 20px;">
        <div style="font-size:13px;color:${BRAND_MUTED};letter-spacing:1.5px;font-weight:700;margin-bottom:6px;">
          #${rank} · ${escapeHtml(g.gameLabel)} · ${g.market.toUpperCase()}
        </div>
        <div style="font-size:16px;color:${BRAND_TEXT};font-weight:700;margin-bottom:6px;">
          ${escapeHtml(formatGameSide(g))}
        </div>
        <div style="font-size:13px;color:${BRAND_MUTED};">
          ${escapeHtml(g.rationale)} · line via ${escapeHtml(g.bookSource)}
        </div>
      </div>
    </td></tr>
  `;
}

function formatGameSide(g: {
  market: "total" | "spread" | "moneyline";
  side: "over" | "under" | "home" | "away";
  bookLine: number;
  modelValue: number;
  edge: number;
}): string {
  if (g.market === "total") {
    return `${g.side.toUpperCase()} ${g.bookLine.toFixed(1)} TOTAL · model ${g.modelValue.toFixed(1)} · edge ${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}`;
  }
  if (g.market === "spread") {
    const sign = g.bookLine >= 0 ? "+" : "";
    return `${g.side.toUpperCase()} ${sign}${g.bookLine.toFixed(1)} SPREAD · model ${g.modelValue.toFixed(1)} margin · edge ${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}`;
  }
  return `${g.side.toUpperCase()} ML · model ${(g.modelValue * 100).toFixed(0)}% vs implied ${(g.bookLine * 100).toFixed(0)}% (edge ${(g.edge * 100).toFixed(1)}%)`;
}

// --------------------------------------------------------------------
// Date / timezone helpers.
// --------------------------------------------------------------------

function formatSubjectDate(d: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(d);
}

function formatLongDate(d: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(d);
}

function centralHourMinute(date: Date): { hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const minute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return { hour: hour === 24 ? 0 : hour, minute };
}

function ymdInCentral(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
