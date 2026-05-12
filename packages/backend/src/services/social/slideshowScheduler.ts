// Educational slideshow scheduler.
//
// Wakes every 60s. Fires once per day at the configured Central-time hour
// (default 1 PM CT), but only on configured days of week (default
// Mon/Wed/Fri). The MWF cadence gives ~3 posts/week across a 10-topic
// rotation, so the same topic doesn't repeat for ~3 weeks. Daily would
// burn through topics in 10 days and start to feel repetitive.
//
// Disabled by default. Enable explicitly with SLIDESHOW_SCHEDULER_ENABLED=true.
// (Auto-firing AI generation is irreversible cost — enable when you've
// vetted the voice + the schema is pushed.)
//
// Env knobs:
//   SLIDESHOW_SCHEDULER_ENABLED  : "true" to enable. Default: disabled.
//   SLIDESHOW_HOUR_CT            : 0-23, fire hour in America/Chicago. Default: 13.
//   SLIDESHOW_DAYS_CT            : CSV of weekday indexes (0=Sun..6=Sat).
//                                  Default: "1,3,5" (Mon, Wed, Fri).
//
// Dedupe is two-layer, same pattern as emailScheduler.ts:
//   1. In-memory Set — won't fire twice in one process lifetime.
//   2. DB check on daily_slideshows — won't fire if a row already exists
//      for today (so a process restart mid-day doesn't double-fire).
//
// Posting is NOT done by this scheduler. TikTok / IG carousel APIs need
// platform-app approvals that we don't have yet, so this just generates
// + persists the PNG assets to daily_slideshows. The operator pulls them
// from the admin queue and posts manually until those approvals land.

import type { PrismaClient } from "@prisma/client";
import { fireDailySlideshow } from "./dailySlideshow";

const DEFAULT_HOUR_CT = 13;
const DEFAULT_DAYS_CT = "1,3,5";

export interface SchedulerHandle {
  cancel: () => void;
}

export function startSlideshowScheduler(
  prisma: PrismaClient,
  logger?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): SchedulerHandle {
  // Default OFF because each fire spends AI credits and (once schema is
  // pushed) ships a permanent DB row. Operator opts in explicitly.
  if (process.env.SLIDESHOW_SCHEDULER_ENABLED !== "true") {
    logger?.info({ slideshow: "scheduler-disabled" });
    return { cancel: () => undefined };
  }

  const hourCt = parseHour(process.env.SLIDESHOW_HOUR_CT, DEFAULT_HOUR_CT);
  const daysCt = parseDays(process.env.SLIDESHOW_DAYS_CT, DEFAULT_DAYS_CT);
  const firedThisProcess = new Set<string>();
  const TICK_MS = 60_000;

  logger?.info({
    slideshow: "scheduler-armed",
    hourCt,
    daysCt: [...daysCt].sort((a, b) => a - b),
  });

  const handle = setInterval(async () => {
    try {
      const now = new Date();
      const ct = centralWeekdayHourMinute(now);
      // Hour window: fire any time inside the chosen hour. Minute > 2
      // is the same 2-minute tolerance the email scheduler uses so the
      // 60s tick can't miss a fire due to clock drift.
      if (ct.hour !== hourCt || ct.minute > 2) return;
      if (!daysCt.has(ct.weekday)) return;

      const dateKey = ymdInCentral(now);
      if (firedThisProcess.has(dateKey)) return;
      firedThisProcess.add(dateKey);

      // Cross-process dedupe: did the table already see a row today?
      // Defensive — if the table doesn't exist yet (schema not pushed),
      // the query throws and we treat it as "no prior fire" so the
      // operator can still test fire via /slideshow/fire while the
      // schema migration is pending. fireDailySlideshow will then
      // report the missing-table error in its own return value.
      const dayStart = startOfCentralDay(now);
      const dayEnd = new Date(dayStart);
      dayEnd.setDate(dayEnd.getDate() + 1);
      let alreadyFired = false;
      try {
        const existing = await prisma.dailySlideshow.findFirst({
          where: { generatedAt: { gte: dayStart, lt: dayEnd } },
          select: { id: true },
        });
        alreadyFired = existing !== null;
      } catch (err) {
        logger?.error({
          slideshow: "scheduler-dedupe-failed",
          err: (err as Error).message,
          note: "proceeding to fire — has `prisma db push` been run?",
        });
      }
      if (alreadyFired) {
        logger?.info({ slideshow: "skip", reason: "already-fired-today" });
        return;
      }

      logger?.info({ slideshow: "tick", hourCt, weekday: ct.weekday });
      const result = await fireDailySlideshow(prisma, { logger });
      logger?.info({
        slideshow: "fired",
        status: result.status,
        topic: result.topicSlug,
        slideshowId: result.slideshowId,
        slideCount: result.slideCount,
      });
    } catch (err) {
      logger?.error({ slideshow: "scheduler-error", err: (err as Error).message });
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

// Parse a CSV of weekday indexes (0-6, 0=Sunday). Returns a Set so the
// hot path uses constant-time membership. Falls back to the default
// "1,3,5" (Mon/Wed/Fri) on any parse error.
function parseDays(raw: string | undefined, fallback: string): Set<number> {
  const source = raw && raw.length > 0 ? raw : fallback;
  const parts = source.split(",").map((p) => p.trim());
  const out = new Set<number>();
  for (const p of parts) {
    const n = parseInt(p, 10);
    if (Number.isFinite(n) && n >= 0 && n <= 6) out.add(n);
  }
  if (out.size === 0) {
    // All-empty / all-invalid input falls back to the default rather
    // than producing a scheduler that never fires.
    for (const p of fallback.split(",")) {
      const n = parseInt(p.trim(), 10);
      if (Number.isFinite(n)) out.add(n);
    }
  }
  return out;
}

function centralWeekdayHourMinute(date: Date): {
  hour: number;
  minute: number;
  weekday: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const minute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  const wkShort = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  const WK: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    hour: hour === 24 ? 0 : hour,
    minute,
    weekday: WK[wkShort] ?? 0,
  };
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
  // Same approximation as emailScheduler.ts. Walks the current Date back
  // by the elapsed CT hours+minutes of the day to land approximately on
  // the local-day boundary. Used only as a query bound for findFirst,
  // which tolerates ±1 hour easily — no DST-perfect math required.
  const ct = centralWeekdayHourMinute(date);
  const ms = date.getTime() - (ct.hour * 3600 + ct.minute * 60) * 1000;
  const d = new Date(ms);
  d.setSeconds(0, 0);
  return d;
}
