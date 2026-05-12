// Daily educational slideshow pipeline. Picks a topic from the rotation,
// generates slide content via Claude/Gemini, renders each slide as a
// 1080×1920 PNG, and persists everything to daily_slideshows /
// slideshow_slides for the admin queue + manual posting to TikTok / IG.
//
// Mirrors the dailyDigest.ts contract: a single `fireDailySlideshow`
// function with dryRun + logger options. Caller (cron or admin /fire
// endpoint) is responsible for idempotency — same day calls produce
// duplicate rows.
//
// Why no auto-posting yet: TikTok Content Posting API requires a
// production-app review approval (weeks to obtain). Meta Graph API
// requires App Review for IG carousels (similar 2-4 week timeline).
// Until those land, the pipeline produces ready-to-post assets that
// a human grabs from the admin tab and uploads to the platforms.

import type { PrismaClient } from "@prisma/client";
import { pickNextTopic } from "./slideshowTopics";
import {
  generateSlideshowContent,
  type SlideshowContent,
} from "./educationalSlideshow";
import { renderSlide, type SlideRenderContext } from "./slideRenderer";

export interface FireSlideshowResult {
  status: "sent" | "skipped" | "failed";
  reason?: string;
  slideshowId?: string;
  topicSlug?: string;
  topicTitle?: string;
  slideCount?: number;
  headline?: string;
  caption?: string;
  hashtags?: string[];
}

const DEDUPE_WINDOW_DAYS = 7;

export async function fireDailySlideshow(
  prisma: PrismaClient,
  opts: {
    // Force a specific topic. Otherwise the orchestrator picks the
    // least-recently-used topic from slideshowTopics.ts.
    topicSlug?: string;
    // If true, builds slides + renders PNGs but doesn't persist.
    // Useful for previewing voice changes without polluting the queue.
    dryRun?: boolean;
    logger?: {
      info: (...a: unknown[]) => void;
      error: (...a: unknown[]) => void;
    };
  } = {},
): Promise<FireSlideshowResult> {
  // 1. Choose topic (rotation + dedupe).
  const recentSlugs = await fetchRecentTopicSlugs(prisma, opts.logger);
  const topic = pickNextTopic(recentSlugs, opts.topicSlug);
  opts.logger?.info({ slideshow: "topic-picked", slug: topic.slug });

  // 2. Generate slide content via AI (or template fallback).
  let content: SlideshowContent;
  try {
    content = await generateSlideshowContent(topic);
  } catch (err) {
    opts.logger?.error({ slideshow: "content-failed", err: (err as Error).message });
    return { status: "failed", reason: `content generation: ${(err as Error).message}` };
  }

  // 3. Render each slide as a 1080×1920 PNG. Sequential rather than
  // parallel: each render is CPU-bound (resvg native + libpng encode)
  // and a Promise.all over 8 slides spikes every core, risking OOM on
  // small App Service plans. Sequential keeps memory steady at ~1-2x
  // the cost of one render and avoids race conditions with the resvg
  // native binding's thread-local state.
  const ctx: Omit<SlideRenderContext, "slot"> = {
    total: content.slides.length,
    topicLabel: topic.slug.replace(/-/g, " "),
  };
  const rendered: Array<{ slide: typeof content.slides[number]; slot: number; png: Buffer | null; error: string | null }> = [];
  for (let slot = 0; slot < content.slides.length; slot++) {
    const slide = content.slides[slot];
    try {
      const png = await renderSlide(slide, { ...ctx, slot });
      rendered.push({ slide, slot, png, error: null });
    } catch (err) {
      opts.logger?.error({
        slideshow: "render-failed",
        slot,
        err: (err as Error).message,
      });
      rendered.push({ slide, slot, png: null, error: (err as Error).message });
    }
  }

  // 4. Persist (unless dry-run).
  if (opts.dryRun) {
    opts.logger?.info({
      slideshow: "dry-run",
      topic: topic.slug,
      slideCount: rendered.length,
    });
    return {
      status: "skipped",
      reason: "dry-run",
      topicSlug: topic.slug,
      topicTitle: topic.headline,
      slideCount: rendered.length,
      headline: content.headline,
      caption: content.caption,
      hashtags: content.hashtags,
    };
  }

  // Defensive: if the daily_slideshows table doesn't exist yet (schema
  // not pushed), we can't persist but we still have the rendered slides
  // in memory. Log + return a failure with the content so the caller
  // can still preview it via the /preview endpoint.
  //
  // The persisted row's `status` is "queued" (not "sent"): a slideshow
  // is just an asset queue entry, not a platform post. Auto-posting to
  // TikTok / IG / X carousel happens out-of-band once those APIs are
  // wired. "failed" means a slide render errored; "queued" means assets
  // are ready for download.
  try {
    const renderHadErrors = rendered.some((r) => r.png === null);
    const slideshow = await prisma.dailySlideshow.create({
      data: {
        topicSlug: topic.slug,
        topicTitle: topic.headline,
        headline: content.headline,
        caption: content.caption,
        hashtagsCsv: content.hashtags.join(","),
        status: renderHadErrors ? "failed" : "queued",
        error: rendered.find((r) => r.error)?.error ?? null,
        slides: {
          create: rendered.map((r) => ({
            slot: r.slot,
            kind: r.slide.kind,
            title: r.slide.title,
            body: r.slide.body,
            vizType: r.slide.viz.type,
            vizData: r.slide.viz.type === "none" ? null : JSON.stringify(r.slide.viz),
            imagePng: r.png
              ? (r.png as unknown as Uint8Array<ArrayBuffer>)
              : null,
          })),
        },
      },
    });
    opts.logger?.info({
      slideshow: "persisted",
      id: slideshow.id,
      topic: topic.slug,
      slideCount: rendered.length,
      status: renderHadErrors ? "failed" : "queued",
    });
    return {
      status: renderHadErrors ? "failed" : "sent",
      reason: renderHadErrors ? "one or more slides failed to render" : undefined,
      slideshowId: slideshow.id,
      topicSlug: topic.slug,
      topicTitle: topic.headline,
      slideCount: rendered.length,
      headline: content.headline,
      caption: content.caption,
      hashtags: content.hashtags,
    };
  } catch (err) {
    opts.logger?.error({
      slideshow: "persist-failed",
      err: (err as Error).message,
    });
    return {
      status: "failed",
      reason: `persist failed (schema pushed?): ${(err as Error).message}`,
      topicSlug: topic.slug,
      topicTitle: topic.headline,
      slideCount: rendered.length,
      headline: content.headline,
      caption: content.caption,
      hashtags: content.hashtags,
    };
  }
}

// Pull the topic slugs used in the last DEDUPE_WINDOW_DAYS days. Returns
// them in most-recent-first order so pickNextTopic can prioritize the
// oldest topic in the window. Defensive against the table not existing
// yet (returns empty array so a fresh deploy still produces content).
async function fetchRecentTopicSlugs(
  prisma: PrismaClient,
  logger?: { error: (...a: unknown[]) => void },
): Promise<string[]> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - DEDUPE_WINDOW_DAYS);
  try {
    const rows = await prisma.dailySlideshow.findMany({
      where: { generatedAt: { gte: cutoff } },
      orderBy: { generatedAt: "desc" },
      select: { topicSlug: true },
    });
    return rows.map((r) => r.topicSlug);
  } catch (err) {
    // Table missing or DB issue — log once and proceed with no dedupe.
    // pickNextTopic will fall back to first-topic-in-declaration-order.
    logger?.error({
      slideshow: "dedupe-query-failed",
      err: (err as Error).message,
      note: "proceeding without dedupe — has `prisma db push` been run?",
    });
    return [];
  }
}

