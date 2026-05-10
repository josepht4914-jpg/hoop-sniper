// Daily reel pipeline orchestrator. Glues together:
//   1. computeBestBets   → pick hero + supporting picks
//   2. renderReelFrame   → 1080×1920 PNG
//   3. encodeReelMp4     → 6-second mp4 with Ken Burns motion
//   4. host as /reels/X  → publicly-accessible URL for Meta to pull
//   5. uploadYouTubeShort
//   6. uploadInstagramReel  (sits at status=skipped until Meta approves)
//   7. uploadThreadsVideo   (same)
//
// Called from the daily 14:00 CT cron in bestBetsEmail.ts, behind
// the ENABLE_VIDEO_PIPELINE feature flag so a broken render or a
// missing ffmpeg binary doesn't take down the email path.

import type { PrismaClient } from "@prisma/client";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { computeBestBets, type BestBet } from "../bestBets/computeBestBets";
import { renderReelFrame, renderGameReelFrame } from "./reelRenderer";
import { encodeReelMp4 } from "./reelEncoder";
import { uploadYouTubeShort } from "./youtubeClient";
import { uploadInstagramReel, uploadThreadsVideo } from "./metaGraphClient";

const REEL_HOST_DIR = path.join(tmpdir(), "propedge-reels");
const REEL_TTL_MS = 60 * 60 * 1000; // 1 hour — long enough for IG transcode

interface Logger {
  info: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export interface DailyReelResult {
  status: "sent" | "skipped" | "failed";
  reelFilename?: string;
  youtubeStatus?: "sent" | "skipped" | "failed";
  youtubeUrl?: string;
  instagramStatus?: "sent" | "skipped" | "failed";
  instagramUrl?: string;
  threadsStatus?: "sent" | "skipped" | "failed";
  reason?: string;
}

export async function runDailyReelPipeline(
  prisma: PrismaClient,
  opts: { now?: Date; logger?: Logger } = {},
): Promise<DailyReelResult> {
  if (process.env.ENABLE_VIDEO_PIPELINE !== "true") {
    return { status: "skipped", reason: "ENABLE_VIDEO_PIPELINE not set" };
  }
  const now = opts.now ?? new Date();
  const logger = opts.logger;
  const slate = ymdInCentral(now);
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
  })
    .format(now)
    .toUpperCase();

  try {
    // 1. Compute tonight's picks.
    const result = await computeBestBets(prisma);
    const heroes = result.data;
    const gameBets = result.gameBets;
    if (heroes.length === 0 && gameBets.length === 0) {
      logger?.info({ dailyReel: "skipped", reason: "no picks today" });
      return { status: "skipped", reason: "no picks today" };
    }

    // 2. Render the keyframe. Player props are preferred (more
    // visually striking — single name centered). Fall back to a
    // game-line reel if no player picks crossed the bar.
    let png: Buffer;
    let caption: string;
    if (heroes.length > 0) {
      png = await renderReelFrame({
        hero: heroes[0],
        supporting: heroes.slice(1, 3),
        dateLabel,
      });
      caption = buildPlayerCaption(heroes);
    } else {
      png = await renderGameReelFrame({
        hero: gameBets[0],
        supporting: gameBets.slice(1, 3),
        dateLabel,
      });
      caption = `Tonight's biggest model edge on the slate. Full breakdown: propedge.app/best-bets`;
    }

    // 3. Encode the mp4 with Ken Burns motion.
    const { mp4Path } = await encodeReelMp4({
      pngBuffer: png,
      filenamePrefix: `propedge-${slate}`,
    });

    // 4. Move the mp4 to the public hosting dir under a stable
    // name so the URL we hand to Meta is predictable. Don't delete
    // the source file's siblings — encodeReelMp4 owns its own
    // PNG/MP4 lifecycle.
    await fs.mkdir(REEL_HOST_DIR, { recursive: true });
    const reelFilename = `${slate}.mp4`;
    const hostedPath = path.join(REEL_HOST_DIR, reelFilename);
    await fs.copyFile(mp4Path, hostedPath);
    const publicUrl = `${publicApiBase()}/reels/${reelFilename}`;

    // 5. Upload to YouTube Shorts (no review needed, runs today).
    const ytTitle = heroes.length > 0
      ? `${heroes[0].playerName} ${heroes[0].side.toUpperCase()} ${heroes[0].bookLine.toFixed(1)} — NBA model pick ${dateLabel} #Shorts`
      : `NBA model picks ${dateLabel} #Shorts`;
    const ytDescription = `${caption}\n\nFull breakdown + nightly model picks: https://propedge.app/best-bets\n\n#NBA #NBAPicks #NBAProps #PropBets #Shorts`;
    const yt = await uploadYouTubeShort({
      videoPath: hostedPath,
      title: ytTitle,
      description: ytDescription,
      tags: ["NBA", "NBA Picks", "NBA Props", "Prop Bets", "Sports Betting", "Shorts"],
    });
    if (yt.status === "sent") logger?.info({ dailyReel: "youtube-sent", url: yt.url });
    else if (yt.status === "failed") logger?.error({ dailyReel: "youtube-failed", reason: yt.reason });
    else logger?.info({ dailyReel: "youtube-skipped", reason: yt.reason });

    // 6. Upload to Instagram Reels (gated by Meta App Review).
    const ig = await uploadInstagramReel({
      videoUrl: publicUrl,
      caption,
    });
    if (ig.status === "sent") logger?.info({ dailyReel: "ig-sent", url: ig.url });
    else if (ig.status === "failed") logger?.error({ dailyReel: "ig-failed", reason: ig.reason });
    else logger?.info({ dailyReel: "ig-skipped", reason: ig.reason });

    // 7. Upload to Threads (gated by Meta App Review).
    const threads = await uploadThreadsVideo({
      videoUrl: publicUrl,
      caption,
    });
    if (threads.status === "sent") logger?.info({ dailyReel: "threads-sent" });
    else if (threads.status === "failed") logger?.error({ dailyReel: "threads-failed", reason: threads.reason });
    else logger?.info({ dailyReel: "threads-skipped", reason: threads.reason });

    // 8. Schedule cleanup of the hosted mp4. Files persist 1h —
    // long enough for any slow IG transcode, then GC'd to keep
    // disk usage flat.
    scheduleDeletion(hostedPath);

    return {
      status: "sent",
      reelFilename,
      youtubeStatus: yt.status,
      youtubeUrl: yt.url,
      instagramStatus: ig.status,
      instagramUrl: ig.url,
      threadsStatus: threads.status,
    };
  } catch (err) {
    logger?.error({ dailyReel: "pipeline-error", err: (err as Error).message });
    return { status: "failed", reason: (err as Error).message };
  }
}

// Schedule a file for deletion after the TTL. setTimeout unref'd so
// it doesn't keep the process alive at shutdown.
function scheduleDeletion(filePath: string): void {
  const t = setTimeout(() => {
    void fs.unlink(filePath).catch(() => undefined);
  }, REEL_TTL_MS);
  t.unref();
}

function publicApiBase(): string {
  // Where Meta can reach this backend. In prod this is
  // https://api.propedge.app. Falls back to PUBLIC_API_BASE env var
  // for staging deploys.
  const fromEnv = process.env.PUBLIC_API_BASE;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  return "https://api.propedge.app";
}

function ymdInCentral(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function buildPlayerCaption(heroes: BestBet[]): string {
  // Short caption with 3 picks + hashtags. Cap at 2200 chars (IG
  // limit) — each line is one pick, so we're safely under.
  const lines: string[] = ["Tonight's PropEdge model picks:", ""];
  for (const h of heroes.slice(0, 3)) {
    const unit =
      h.stat === "points"
        ? "PTS"
        : h.stat === "rebounds"
          ? "REB"
          : h.stat === "assists"
            ? "AST"
            : h.stat === "threes"
              ? "3PM"
              : h.stat === "pra"
                ? "PRA"
                : h.stat.toUpperCase();
    lines.push(
      `• ${h.playerName} ${h.side.toUpperCase()} ${h.bookLine.toFixed(1)} ${unit} (model ${h.modelMid.toFixed(1)}, edge ${h.edge >= 0 ? "+" : ""}${h.edge.toFixed(1)})`,
    );
  }
  lines.push("");
  lines.push("Full breakdown + factor stack: propedge.app/best-bets");
  lines.push("");
  lines.push("#NBA #NBAPicks #NBAProps #PropBets #Reels");
  return lines.join("\n");
}
