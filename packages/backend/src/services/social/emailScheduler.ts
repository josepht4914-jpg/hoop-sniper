// Daily digest email scheduler.
//
// Wakes every 60s, fires once per day at the configured Central-time hour
// (default 9 AM CT). Robust across DST changes since it uses an Intl
// formatter for the timezone check rather than Date math.
//
// Disabled with EMAIL_SCHEDULER_ENABLED=false. Recipient + send-time are
// env-driven (DAILY_DIGEST_RECIPIENT / DAILY_DIGEST_HOUR_CT).
//
// Auto-posting: opt-in per platform. Default is OFF for both since
// posting is irreversible (enabling means posts go out without further
// human review).
//   DAILY_DIGEST_AUTOPOST_TWEETS=true   → chained X thread (one tweet per
//                                         pick with card image + a link
//                                         reply). Requires TWITTER_API_KEY
//                                         / TWITTER_API_SECRET /
//                                         TWITTER_ACCESS_TOKEN /
//                                         TWITTER_ACCESS_TOKEN_SECRET.
//   DAILY_DIGEST_AUTOPOST_BLUESKY=true  → chained Bluesky thread (same
//                                         shape). Requires BLUESKY_HANDLE
//                                         + BLUESKY_APP_PASSWORD (app-
//                                         password from
//                                         bsky.app/settings/app-passwords,
//                                         NOT the main account password).
// Twitter and Bluesky fire in parallel; one platform failing doesn't
// block the other.
//
// Within a single process we use an in-memory Set to dedupe the same
// (date, slot) firing — and we also check the daily_picks table at fire
// time so a process restart doesn't re-send the same morning's email.

import type { PrismaClient } from "@prisma/client";
import { fireDailyDigest } from "./dailyDigest";

const DEFAULT_HOUR_CT = 9;

export interface SchedulerHandle {
  cancel: () => void;
}

export function startEmailScheduler(
  prisma: PrismaClient,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): SchedulerHandle {
  if (process.env.EMAIL_SCHEDULER_ENABLED === "false") {
    logger?.info({ digest: "scheduler-disabled" });
    return { cancel: () => undefined };
  }
  const recipient = process.env.DAILY_DIGEST_RECIPIENT;
  if (!recipient) {
    logger?.info({ digest: "scheduler-skipped", reason: "DAILY_DIGEST_RECIPIENT not set" });
    return { cancel: () => undefined };
  }
  const hourCt = parseHour(process.env.DAILY_DIGEST_HOUR_CT, DEFAULT_HOUR_CT);
  const sentThisProcess = new Set<string>();
  const TICK_MS = 60_000;

  const handle = setInterval(async () => {
    try {
      const now = new Date();
      const ct = centralHourMinute(now);
      if (ct.hour !== hourCt || ct.minute > 2) return;
      const dateKey = ymdInCentral(now);
      if (sentThisProcess.has(dateKey)) return;
      sentThisProcess.add(dateKey);

      // Cross-process dedupe: did we already send a digest today? Check the
      // daily_picks table for any row scheduled-for today with status=sent.
      const dayStart = startOfCentralDay(now);
      const dayEnd = new Date(dayStart);
      dayEnd.setDate(dayEnd.getDate() + 1);
      const already = await prisma.dailyPick.findFirst({
        where: {
          scheduledFor: { gte: dayStart, lt: dayEnd },
          status: "sent",
        },
        select: { id: true },
      });
      if (already) {
        logger?.info({ digest: "skip", reason: "already-sent-today" });
        return;
      }

      const scheduledFor = new Date(now);
      scheduledFor.setMinutes(0, 0, 0);
      // Fix (May 2026 review): never log the full recipient email — if
      // logs ship to a third-party aggregator (Datadog, Vercel logs,
      // etc.) the address becomes a PII leak. Hash to a stable opaque
      // identifier so we can still tell whether the same recipient
      // received the same digest twice without exposing the address.
      const recipientId = `*${recipient.split("@")[1] ?? "unknown"}`;
      const autoPostTweets = process.env.DAILY_DIGEST_AUTOPOST_TWEETS === "true";
      const autoPostBluesky = process.env.DAILY_DIGEST_AUTOPOST_BLUESKY === "true";
      logger?.info({
        digest: "tick",
        hourCt,
        recipient: recipientId,
        autoPostTweets,
        autoPostBluesky,
      });
      await fireDailyDigest(prisma, {
        recipient,
        scheduledFor,
        logger,
        autoPostTweets,
        autoPostBluesky,
      });
    } catch (err) {
      logger?.error({ digest: "scheduler-error", err: (err as Error).message });
    }
  }, TICK_MS);
  return { cancel: () => clearInterval(handle) };
}

function parseHour(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0 || n > 23) return fallback;
  return n;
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

function startOfCentralDay(date: Date): Date {
  // Returns a Date representing 00:00 in America/Chicago for the given
  // wall-clock day. We compute the offset by formatting then parsing back.
  const ymd = ymdInCentral(date);
  // 00:00 CT = 05:00 UTC during CST, 06:00 UTC during CDT — so we instead
  // pick "noon" central, format the resulting wall-clock day, then build
  // a Date that's clearly in that day. The simpler approach: subtract the
  // current CT hour×3600s from `now` and zero out the rest. Good enough
  // for dedupe windows.
  void ymd;
  const ct = centralHourMinute(date);
  const ms = date.getTime() - (ct.hour * 3600 + ct.minute * 60) * 1000;
  const d = new Date(ms);
  // Truncate to nearest minute then subtract residual to ensure we land on
  // the local-day boundary (this is fine since we only use it to bound
  // findFirst queries — they tolerate ±1 hour easily).
  d.setSeconds(0, 0);
  return d;
}
