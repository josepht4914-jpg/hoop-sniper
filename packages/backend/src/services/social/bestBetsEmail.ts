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
  computeBestBets,
  type BestBet,
  type BestGameBet,
} from "../bestBets/computeBestBets";
import { sendEmail } from "./emailClient";
import { postTweet } from "./twitterClient";
import { postBluesky } from "./blueskyClient";
import { postDiscord, type DiscordEmbed } from "./discordClient";
import { generateRedditDrafts } from "./redditDrafts";
import { runDailyReelPipeline } from "./dailyReel";

// Hardcoded inbox per spec. Pull this out of code and into env if/when
// the destination needs to vary.
const BEST_BETS_RECIPIENT = "jtsai9119@gmail.com";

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
  blueskyStatus?: "sent" | "skipped" | "failed";
  blueskyUri?: string;
  discordStatus?: "sent" | "skipped" | "failed";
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
  const result = await computeBestBets(prisma);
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

    // Best-effort social fan-out AFTER the email succeeds. Each
    // channel is independent — a Twitter outage doesn't block
    // Bluesky, a Discord webhook failure doesn't block the email.
    // We run them sequentially (not Promise.all) so the logger
    // output stays interleaved with the parent task in order, and
    // the load on the cron worker stays predictable.
    const tweetText = renderTweet(top, supplementGameBets, now);

    let tweetStatus: "sent" | "skipped" | "failed" = "skipped";
    let tweetId: string | undefined;
    if (tweetText) {
      try {
        const r = await postTweet(tweetText);
        tweetStatus = r.status;
        tweetId = r.tweetId;
        if (r.status === "sent")
          logger?.info({ bestBetsEmail: "tweet-sent", tweetId: r.tweetId });
        else if (r.status === "failed")
          logger?.error({ bestBetsEmail: "tweet-failed", reason: r.reason });
        else logger?.info({ bestBetsEmail: "tweet-skipped", reason: r.reason });
      } catch (twErr) {
        tweetStatus = "failed";
        logger?.error({ bestBetsEmail: "tweet-error", err: (twErr as Error).message });
      }
    } else {
      logger?.info({ bestBetsEmail: "tweet-skipped", reason: "no picks today" });
    }

    // Bluesky — reuses the same tweet text (300-char cap vs 280
    // for X, so it always fits). Tagged with Bluesky-native sports
    // hashtags so it surfaces in the platform's discovery feed.
    let blueskyStatus: "sent" | "skipped" | "failed" = "skipped";
    let blueskyUri: string | undefined;
    if (tweetText) {
      try {
        const r = await postBluesky(tweetText);
        blueskyStatus = r.status;
        blueskyUri = r.uri;
        if (r.status === "sent")
          logger?.info({ bestBetsEmail: "bluesky-sent", uri: r.uri });
        else if (r.status === "failed")
          logger?.error({ bestBetsEmail: "bluesky-failed", reason: r.reason });
        else logger?.info({ bestBetsEmail: "bluesky-skipped", reason: r.reason });
      } catch (bskErr) {
        blueskyStatus = "failed";
        logger?.error({ bestBetsEmail: "bluesky-error", err: (bskErr as Error).message });
      }
    }

    // Reddit drafts — generate pending drafts (NOT auto-post) so
    // the admin sees them in the queue tomorrow and can review +
    // one-click publish. Silent failure mode: a draft-gen error
    // doesn't impact email or the other social posts.
    try {
      const r = await generateRedditDrafts(prisma, { now, logger });
      logger?.info({ bestBetsEmail: "reddit-drafts", ...r });
    } catch (rdErr) {
      logger?.error({
        bestBetsEmail: "reddit-drafts-error",
        err: (rdErr as Error).message,
      });
    }

    // Video pipeline — gated behind ENABLE_VIDEO_PIPELINE=true so
    // ffmpeg-static + resvg native bindings are only exercised when
    // explicitly opted in. Returns "skipped" when the flag isn't
    // set, "sent" when YouTube/IG/Threads at least one succeeded,
    // "failed" on render/encode error. The email path is never
    // affected by any video-pipeline failure mode.
    try {
      const r = await runDailyReelPipeline(prisma, { now, logger });
      logger?.info({ bestBetsEmail: "video-pipeline", ...r });
    } catch (vpErr) {
      logger?.error({
        bestBetsEmail: "video-pipeline-error",
        err: (vpErr as Error).message,
      });
    }

    // Discord — fires a rich embed per pick (team-colored, headshot
    // thumbnail, structured fields). The platform is the right
    // medium for it: longer-form than a tweet, supports reactions
    // and replies natively, becomes a community-discussion hub.
    let discordStatus: "sent" | "skipped" | "failed" = "skipped";
    if (top.length > 0 || supplementGameBets.length > 0) {
      try {
        const embeds = buildDiscordEmbeds(top, supplementGameBets, now);
        const r = await postDiscord({
          content: `**PropEdge model picks · ${formatLongDate(now)}**`,
          embeds,
        });
        discordStatus = r.status;
        if (r.status === "sent")
          logger?.info({ bestBetsEmail: "discord-sent", pickCount });
        else if (r.status === "failed")
          logger?.error({ bestBetsEmail: "discord-failed", reason: r.reason });
        else logger?.info({ bestBetsEmail: "discord-skipped", reason: r.reason });
      } catch (dcErr) {
        discordStatus = "failed";
        logger?.error({ bestBetsEmail: "discord-error", err: (dcErr as Error).message });
      }
    }

    return {
      status: "sent",
      emailId: id,
      pickCount,
      tweetStatus,
      tweetId,
      blueskyStatus,
      blueskyUri,
      discordStatus,
    };
  } catch (err) {
    const message = (err as Error).message;
    logger?.error({ bestBetsEmail: "send-failed", err: message });
    return { status: "failed", reason: message, pickCount: 0 };
  }
}

// --------------------------------------------------------------------
// Tweet rendering — terse 280-char digest of the top picks. Tone is
// data-forward (no "🔒 LOCK", no "free money") to align with X's
// stricter gambling-promotion policy. Returns null when there are
// no picks to share — we'd rather skip the tweet entirely than fire
// a "no picks today" tweet that just adds noise to the timeline.
// --------------------------------------------------------------------

function renderTweet(
  top: BestBet[],
  supplement: BestGameBet[],
  now: Date,
): string | null {
  if (top.length === 0 && supplement.length === 0) return null;

  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
  }).format(now);

  const lines: string[] = [`PropEdge model picks · ${dateLabel}`, ""];

  // Lead with player props (most differentiated content), backfill
  // with game lines if we have fewer than 2 player picks. Cap at 3
  // total lines so we stay safely under 280 chars.
  const slots: string[] = [];
  for (const b of top) {
    if (slots.length >= 3) break;
    const unit = STAT_UNIT[b.stat] ?? b.stat;
    slots.push(
      `${b.playerName} ${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${unit} (model ${b.modelMid.toFixed(1)})`,
    );
  }
  for (const g of supplement) {
    if (slots.length >= 3) break;
    if (g.market === "total") {
      slots.push(`${g.gameLabel} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)}`);
    } else if (g.market === "spread") {
      const sign = g.bookLine >= 0 ? "+" : "";
      slots.push(`${g.gameLabel} ${g.side.toUpperCase()} ${sign}${g.bookLine.toFixed(1)}`);
    } else {
      slots.push(`${g.gameLabel} ${g.side.toUpperCase()} ML`);
    }
  }
  lines.push(...slots);
  lines.push("");
  lines.push("Full breakdown: propedge.app/best-bets");
  lines.push("#NBAPicks #NBAProps");

  let tweet = lines.join("\n");

  // Belt-and-suspenders truncation — drop the hashtag line first if
  // we're over budget, then the URL line, never the picks.
  if (tweet.length > 278) {
    tweet = lines.slice(0, -1).join("\n");
  }
  if (tweet.length > 278) {
    tweet = lines.slice(0, -2).join("\n");
  }
  return tweet.length > 278 ? tweet.slice(0, 277) + "…" : tweet;
}

// --------------------------------------------------------------------
// Discord embed builder. Returns up to 10 embeds (Discord's per-
// message cap) — one per pick, in the same rank order as the email.
// Embed color tracks the strength tier (cyan = strong, blue =
// moderate, gray = lean). PropEdge brand color (cyan) matches the
// frontend accent.
// --------------------------------------------------------------------

function buildDiscordEmbeds(
  top: BestBet[],
  supplement: BestGameBet[],
  now: Date,
): DiscordEmbed[] {
  const embeds: DiscordEmbed[] = [];
  let rank = 1;
  for (const b of top) {
    if (embeds.length >= 10) break;
    const color =
      b.strengthTier === "strong"
        ? 0x22d3ee
        : b.strengthTier === "moderate"
          ? 0x5a8dff
          : 0xaab1c5;
    const unit = STAT_UNIT[b.stat] ?? b.stat;
    embeds.push({
      title: `#${rank} · ${b.playerName} (${b.teamAbbr})`,
      url: `https://propedge.app/best-bets`,
      description: `**${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${unit}** · model ${b.modelLow.toFixed(1)}–${b.modelHigh.toFixed(1)} (mid ${b.modelMid.toFixed(1)})`,
      color,
      fields: [
        {
          name: "Edge",
          value: `${b.edge >= 0 ? "+" : ""}${b.edge.toFixed(1)}`,
          inline: true,
        },
        {
          name: "Tier",
          value: b.strengthTier.toUpperCase(),
          inline: true,
        },
        {
          name: "Game",
          value: b.gameLabel,
          inline: true,
        },
        ...(b.expertTopRationale
          ? [{ name: "Expert", value: `*"${b.expertTopRationale.slice(0, 200)}"*` }]
          : []),
      ],
      footer: { text: `via ${b.bookSource}` },
      timestamp: now.toISOString(),
    });
    rank++;
  }
  for (const g of supplement) {
    if (embeds.length >= 10) break;
    embeds.push({
      title: `#${rank} · ${g.gameLabel} — ${g.market.toUpperCase()}`,
      url: `https://propedge.app/best-bets`,
      description: `**${formatGameSide(g)}**`,
      color: 0x22d3ee,
      fields: [{ name: "Rationale", value: g.rationale.slice(0, 200) }],
      footer: { text: `via ${g.bookSource}` },
      timestamp: now.toISOString(),
    });
    rank++;
  }
  return embeds;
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
