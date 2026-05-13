// Daily reel + carousel pipeline. Produces THREE outputs from the
// same set of picks, fired in parallel where possible:
//
//   1. Multi-scene mp4 reel (1080×1920, ~15s, 4-5 scenes with
//      crossfade transitions). Uploaded to YouTube Shorts, Instagram
//      Reels, and Threads.
//   2. IG carousel (1080×1080 square slides — same content as the
//      reel scenes, but as a still-image slideshow). Uploaded to
//      Instagram feed as a CAROUSEL_ALBUM.
//   3. Square PNGs for Twitter + Bluesky multi-image posts (re-uses
//      the carousel slides since they're already 1080×1080).
//
// Called from the daily 14:00 CT cron in bestBetsEmail.ts, gated by
// ENABLE_VIDEO_PIPELINE=true so resvg + ffmpeg are only exercised
// when explicitly opted in.

import type { PrismaClient } from "@prisma/client";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { computeBestBets, type BestBet } from "../bestBets/computeBestBets";
import { SITE_BEST_BETS_HOST_PATH } from "./brand";
import { buildStoryboard } from "./reelStoryboard";
import { renderScene, renderSceneSquare } from "./reelMultiFrame";
import { encodeMultiSceneMp4 } from "./reelEncoder";
import { uploadYouTubeShort } from "./youtubeClient";
import {
  uploadInstagramReel,
  uploadInstagramCarousel,
  uploadThreadsVideo,
} from "./metaGraphClient";

const REEL_HOST_DIR = path.join(tmpdir(), "hoopsniper-reels");
const REEL_TTL_MS = 60 * 60 * 1000; // 1h — long enough for IG transcode

interface Logger {
  info: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export interface DailyReelResult {
  status: "sent" | "skipped" | "failed";
  reelFilename?: string;
  carouselFilenames?: string[];
  // Captioned image buffers for Twitter/Bluesky multi-image posts.
  // Not transferred over the network — the caller pulls them and
  // passes to postTweetWithImages / postBlueskyWithImages.
  // (NOT serialized in the JSON response — see returnedAssetBuffers
  // below for the actual return shape.)
  youtubeStatus?: "sent" | "skipped" | "failed";
  youtubeUrl?: string;
  instagramReelStatus?: "sent" | "skipped" | "failed";
  instagramReelUrl?: string;
  instagramCarouselStatus?: "sent" | "skipped" | "failed";
  instagramCarouselUrl?: string;
  threadsStatus?: "sent" | "skipped" | "failed";
  reason?: string;
  // Square PNG buffers (one per slide) so the caller can attach them
  // to Twitter / Bluesky image posts. Truncated to the first 4 since
  // both platforms cap at 4 images per post.
  squareImageBuffers?: Buffer[];
}

export async function runDailyReelPipeline(
  prisma: PrismaClient,
  opts: { now?: Date; logger?: Logger; force?: boolean } = {},
): Promise<DailyReelResult> {
  // Two ways to enable: env flag (default cron path) or force flag
  // (admin "fire now" path). Force bypass lets us test the pipeline
  // on demand from the admin tab.
  if (!opts.force && process.env.ENABLE_VIDEO_PIPELINE !== "true") {
    return { status: "skipped", reason: "ENABLE_VIDEO_PIPELINE not set" };
  }
  const now = opts.now ?? new Date();
  const logger = opts.logger;
  const slate = ymdInCentral(now);

  try {
    // 1. Compute tonight's picks + build storyboard.
    const result = await computeBestBets(prisma);
    const heroes = result.data;
    const gameBets = result.gameBets;
    if (heroes.length === 0 && gameBets.length === 0) {
      logger?.info({ dailyReel: "skipped", reason: "no picks today" });
      return { status: "skipped", reason: "no picks today" };
    }
    const storyboard = buildStoryboard({
      top: heroes,
      gameBets,
      now,
    });

    // 2. Render each scene as 1080×1920 PNG (for reel) + 1080×1080
    // PNG (for carousel/image attachments). Render in parallel since
    // each is an independent resvg invocation.
    const [verticalPngs, squarePngs] = await Promise.all([
      Promise.all(storyboard.scenes.map((s) => renderScene(s))),
      Promise.all(storyboard.scenes.map((s) => renderSceneSquare(s))),
    ]);

    // 3. Encode the multi-scene mp4.
    const { mp4Path } = await encodeMultiSceneMp4({
      scenes: verticalPngs.map((png, i) => ({
        png,
        durationSec: storyboard.durations[i],
      })),
      filenamePrefix: `hoopsniper-${slate}`,
    });

    // 4. Host the mp4 + carousel slides at /reels/<filename> so
    // Meta's transcode pipeline can pull them by URL.
    await fs.mkdir(REEL_HOST_DIR, { recursive: true });
    const reelFilename = `${slate}.mp4`;
    const hostedMp4 = path.join(REEL_HOST_DIR, reelFilename);
    await fs.copyFile(mp4Path, hostedMp4);

    const carouselFilenames: string[] = [];
    const carouselUrls: string[] = [];
    for (let i = 0; i < squarePngs.length; i++) {
      const fn = `${slate}-slide-${i + 1}.png`;
      await fs.writeFile(path.join(REEL_HOST_DIR, fn), squarePngs[i]);
      carouselFilenames.push(fn);
      carouselUrls.push(`${publicApiBase()}/reels/${fn}`);
    }
    const publicMp4Url = `${publicApiBase()}/${reelFilename.startsWith("/") ? reelFilename.slice(1) : `reels/${reelFilename}`}`;

    // 5. Build the caption used across all platforms.
    const caption = buildCaption(heroes, gameBets);

    // 6. Upload to all platforms in PARALLEL — each is independent
    // and platform failures are contained to their own status field.
    // YouTube Shorts gets the mp4. Instagram gets BOTH the Reels mp4
    // (one post) AND the carousel (a separate post). Threads gets
    // the mp4.
    const [yt, igReel, igCarousel, threads] = await Promise.allSettled([
      uploadYouTubeShort({
        videoPath: hostedMp4,
        title: buildYoutubeTitle(heroes, now),
        description: `${caption}\n\n#NBA #NBAPicks #NBAProps #PropBets #Shorts`,
        tags: ["NBA", "NBA Picks", "NBA Props", "Prop Bets", "Sports Betting", "Shorts"],
      }),
      uploadInstagramReel({
        videoUrl: publicMp4Url,
        caption,
      }),
      uploadInstagramCarousel({
        imageUrls: carouselUrls,
        caption,
      }),
      uploadThreadsVideo({
        videoUrl: publicMp4Url,
        caption,
      }),
    ]);

    // 7. Schedule cleanup of the hosted files.
    scheduleDeletion(hostedMp4);
    for (const fn of carouselFilenames) {
      scheduleDeletion(path.join(REEL_HOST_DIR, fn));
    }

    // Pull out statuses + log each.
    const ytRes =
      yt.status === "fulfilled"
        ? yt.value
        : { status: "failed" as const, reason: (yt.reason as Error)?.message };
    const igReelRes =
      igReel.status === "fulfilled"
        ? igReel.value
        : { status: "failed" as const, reason: (igReel.reason as Error)?.message };
    const igCarRes =
      igCarousel.status === "fulfilled"
        ? igCarousel.value
        : { status: "failed" as const, reason: (igCarousel.reason as Error)?.message };
    const threadsRes =
      threads.status === "fulfilled"
        ? threads.value
        : { status: "failed" as const, reason: (threads.reason as Error)?.message };

    logger?.info({ dailyReel: "youtube", ...ytRes });
    logger?.info({ dailyReel: "ig-reel", ...igReelRes });
    logger?.info({ dailyReel: "ig-carousel", ...igCarRes });
    logger?.info({ dailyReel: "threads", ...threadsRes });

    return {
      status: "sent",
      reelFilename,
      carouselFilenames,
      youtubeStatus: ytRes.status,
      youtubeUrl: ytRes.status === "sent" ? ("url" in ytRes ? ytRes.url : undefined) : undefined,
      instagramReelStatus: igReelRes.status,
      instagramReelUrl: igReelRes.status === "sent" ? ("url" in igReelRes ? igReelRes.url : undefined) : undefined,
      instagramCarouselStatus: igCarRes.status,
      instagramCarouselUrl: igCarRes.status === "sent" ? ("url" in igCarRes ? igCarRes.url : undefined) : undefined,
      threadsStatus: threadsRes.status,
      // Cap to 4 images so X / Bluesky can use them directly without
      // worrying about platform limits at call time.
      squareImageBuffers: squarePngs.slice(0, 4),
    };
  } catch (err) {
    logger?.error({ dailyReel: "pipeline-error", err: (err as Error).message });
    return { status: "failed", reason: (err as Error).message };
  }
}

function buildCaption(heroes: BestBet[], _gameBets: unknown[]): string {
  const STAT_UNIT: Record<string, string> = {
    points: "PTS",
    rebounds: "REB",
    assists: "AST",
    threes: "3PM",
    pra: "PRA",
  };
  const lines: string[] = ["Tonight's Hoop Sniper model picks:", ""];
  for (const h of heroes.slice(0, 3)) {
    const unit = STAT_UNIT[h.stat] ?? h.stat.toUpperCase();
    lines.push(
      `• ${h.playerName} ${h.side.toUpperCase()} ${h.bookLine.toFixed(1)} ${unit} (model ${h.modelMid.toFixed(1)}, edge ${h.edge >= 0 ? "+" : ""}${h.edge.toFixed(1)})`,
    );
  }
  lines.push("");
  lines.push(`Full breakdown + factor stack: ${SITE_BEST_BETS_HOST_PATH}`);
  lines.push("");
  lines.push("#NBA #NBAPicks #NBAProps #PropBets #Reels");
  return lines.join("\n");
}

function buildYoutubeTitle(heroes: BestBet[], now: Date): string {
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
  })
    .format(now)
    .toUpperCase();
  if (heroes.length === 0) {
    return `NBA model picks ${dateLabel} #Shorts`;
  }
  const top = heroes[0];
  const STAT_UNIT: Record<string, string> = {
    points: "PTS",
    rebounds: "REB",
    assists: "AST",
    threes: "3PM",
    pra: "PRA",
  };
  const unit = STAT_UNIT[top.stat] ?? top.stat;
  return `${top.playerName} ${top.side.toUpperCase()} ${top.bookLine.toFixed(1)} ${unit} — NBA model pick ${dateLabel} #Shorts`;
}

function scheduleDeletion(filePath: string): void {
  const t = setTimeout(() => {
    void fs.unlink(filePath).catch(() => undefined);
  }, REEL_TTL_MS);
  t.unref();
}

function publicApiBase(): string {
  const fromEnv = process.env.PUBLIC_API_BASE;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  return "https://api.hoopsniper.app";
}

function ymdInCentral(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
