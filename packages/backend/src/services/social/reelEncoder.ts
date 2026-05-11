// Turn a single PNG into a 6-second 1080×1920 mp4 with subtle Ken
// Burns zoom motion. Uses the bundled ffmpeg-static binary so the
// runtime doesn't need apt-get ffmpeg — just `npm install` and the
// binary is on disk.
//
// Why Ken Burns instead of a static image? Reels/Shorts algorithms
// downrank perfectly-still video as low-engagement. A slow zoom
// from 100% → 108% over 6 seconds (visible motion, no jarring)
// gets the platform to treat it as actual video content while
// keeping the design we already rendered.
//
// Output: an mp4 file path on disk. Caller is responsible for
// uploading and cleaning up.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

// ffmpeg-static exports the path to the bundled binary as default.
// The package handles per-platform extraction during npm install.
// Type is `string | null` — null when no binary for the current
// platform exists (e.g. on an unsupported arch). We narrow at use.
import ffmpegStaticImport from "ffmpeg-static";
const ffmpegPath: string | null = ffmpegStaticImport as unknown as string | null;

const REEL_WIDTH = 1080;
const REEL_HEIGHT = 1920;
const REEL_DURATION_SEC = 6;
const REEL_FPS = 30;

export interface EncodeReelOptions {
  // PNG buffer to use as the source frame. Should be 1080×1920 (or
  // it'll get scaled to fit, possibly with letterboxing).
  pngBuffer: Buffer;
  // Optional output filename prefix for debugging. The real path
  // includes a random suffix so concurrent calls don't collide.
  filenamePrefix?: string;
}

export interface EncodeReelResult {
  mp4Path: string;
  cleanup: () => Promise<void>;
}

export async function encodeReelMp4(opts: EncodeReelOptions): Promise<EncodeReelResult> {
  if (!ffmpegPath) {
    throw new Error("ffmpeg-static binary not found — npm install may have failed for this platform");
  }
  // Local non-null alias so the spawn() overload picker sees `string`.
  const ffmpegBin: string = ffmpegPath;

  // Write the PNG to a temp file so ffmpeg can read it. Random
  // suffix to avoid collisions if two reels render simultaneously
  // (cron + admin trigger).
  const suffix = randomBytes(6).toString("hex");
  const tmp = tmpdir();
  const pngPath = path.join(tmp, `propedge-reel-${suffix}.png`);
  const mp4Path = path.join(
    tmp,
    `${opts.filenamePrefix ?? "propedge-reel"}-${suffix}.mp4`,
  );
  await fs.writeFile(pngPath, opts.pngBuffer);

  // ffmpeg invocation breakdown:
  //   -loop 1 -i pngPath        : treat the still as a continuous source
  //   -t 6                      : output duration 6 seconds
  //   -r 30                     : 30 fps
  //   -vf "scale=...,zoompan=" : scale to 1080×1920 + slow Ken Burns zoom
  //   -c:v libx264 -pix_fmt yuv420p : H.264, widely supported pixel format
  //   -movflags +faststart      : metadata at file head so platforms can
  //                              stream/preview without full download
  //   -y                        : overwrite output if it exists
  //
  // The zoompan z='1+0.0008*on' is a 0.08% zoom per output frame.
  // Over 180 frames (6 sec @ 30fps) → ~14% zoom. Subtle but visible
  // — enough for the algorithm to treat as motion video without
  // looking like a glitch.
  const zoom = `1+0.0008*on`;
  const zoomFrames = REEL_DURATION_SEC * REEL_FPS;
  const filter = [
    `scale=${REEL_WIDTH}:${REEL_HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${REEL_WIDTH}:${REEL_HEIGHT}`,
    `zoompan=z='${zoom}':d=${zoomFrames}:s=${REEL_WIDTH}x${REEL_HEIGHT}:fps=${REEL_FPS}`,
  ].join(",");

  const args = [
    "-loop", "1",
    "-i", pngPath,
    "-t", String(REEL_DURATION_SEC),
    "-r", String(REEL_FPS),
    "-vf", filter,
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-preset", "veryfast",
    "-crf", "22",
    "-movflags", "+faststart",
    "-y",
    mp4Path,
  ];

  // Hard wall-clock cap so a stuck ffmpeg can't hang the cron task.
  // A 6-second 1080×1920 video at our preset takes ~3-8s on Azure
  // B1; 60s is ~10x normal — anything past that is genuinely stuck
  // and the right move is SIGKILL + surface the failure.
  const FFMPEG_TIMEOUT_MS = 60_000;
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpegBin, args);
    let stderr = "";
    let killed = false;
    const killTimer = setTimeout(() => {
      killed = true;
      proc.kill("SIGKILL");
    }, FFMPEG_TIMEOUT_MS);
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => {
      clearTimeout(killTimer);
      reject(err);
    });
    proc.on("close", (code: number | null) => {
      clearTimeout(killTimer);
      if (killed) {
        reject(new Error(`ffmpeg killed after ${FFMPEG_TIMEOUT_MS}ms wall-clock timeout`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`));
      }
    });
  });

  const cleanup = async () => {
    await Promise.allSettled([fs.unlink(pngPath), fs.unlink(mp4Path)]);
  };

  return { mp4Path, cleanup };
}
