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

export interface EncodeMultiSceneOptions {
  // One PNG per scene, in playback order. Each gets `durations[i]`
  // seconds on screen.
  scenes: { png: Buffer; durationSec: number }[];
  // Crossfade duration in seconds between consecutive scenes.
  // Default 0.5s — long enough to feel polished, short enough that
  // each scene still gets most of its on-screen time.
  crossfadeSec?: number;
  // Optional output filename prefix for debugging.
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
  const pngPath = path.join(tmp, `hoopsniper-reel-${suffix}.png`);
  const mp4Path = path.join(
    tmp,
    `${opts.filenamePrefix ?? "hoopsniper-reel"}-${suffix}.mp4`,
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

// Multi-scene encoder. Concatenates N PNGs into one mp4 with xfade
// crossfade transitions between consecutive scenes. Each scene gets
// `durationSec` of on-screen time PLUS the crossfade overlap with
// neighbors.
//
// ffmpeg trick: instead of building N intermediate mp4s and concat'ing,
// we feed all PNGs as -loop 1 inputs and use a chained xfade filter.
// This is one ffmpeg invocation (faster + no temp file proliferation)
// at the cost of a longer filter_complex string.
export async function encodeMultiSceneMp4(
  opts: EncodeMultiSceneOptions,
): Promise<EncodeReelResult> {
  if (!ffmpegPath) {
    throw new Error("ffmpeg-static binary not found");
  }
  const ffmpegBin: string = ffmpegPath;
  if (opts.scenes.length === 0) {
    throw new Error("encodeMultiSceneMp4: scenes array is empty");
  }
  if (opts.scenes.length === 1) {
    // Degenerate case — fall back to the single-scene encoder which
    // does the right thing (Ken Burns zoom on one frame).
    return encodeReelMp4({
      pngBuffer: opts.scenes[0].png,
      filenamePrefix: opts.filenamePrefix,
    });
  }

  const crossfade = opts.crossfadeSec ?? 0.5;
  const tmp = tmpdir();
  const runId = randomBytes(6).toString("hex");

  // Write each PNG to disk so ffmpeg can read it.
  const pngPaths: string[] = [];
  for (let i = 0; i < opts.scenes.length; i++) {
    const p = path.join(tmp, `hoopsniper-scene-${runId}-${i}.png`);
    await fs.writeFile(p, opts.scenes[i].png);
    pngPaths.push(p);
  }
  const mp4Path = path.join(
    tmp,
    `${opts.filenamePrefix ?? "hoopsniper-reel"}-${runId}.mp4`,
  );

  // Build the ffmpeg args. For each scene, we need:
  //   -loop 1 -t <duration+crossfade> -i scene.png
  // The "+crossfade" is because xfade trims the input from both sides
  // of the transition, so each scene needs extra footage to overlap.
  //
  // The filter_complex chain pads first scene to 1080×1920 via scale,
  // then xfades sequentially. offset = cumulative time at which each
  // crossfade should begin.
  const args: string[] = [];
  const scenes = opts.scenes;
  for (let i = 0; i < scenes.length; i++) {
    // Each input plays for its duration + crossfade (the trailing
    // overlap), except the last which doesn't need the trailing pad.
    const inputDur =
      i === scenes.length - 1
        ? scenes[i].durationSec
        : scenes[i].durationSec + crossfade;
    args.push("-loop", "1", "-t", String(inputDur), "-i", pngPaths[i]);
  }

  // Build the filter graph:
  //   [0]scale=1080:1920,setsar=1[v0];
  //   [1]scale=1080:1920,setsar=1[v1];
  //   ...
  //   [v0][v1]xfade=transition=fade:duration=0.5:offset=2.5[x1];
  //   [x1][v2]xfade=transition=fade:duration=0.5:offset=6[x2];
  //   ...
  // Final label is the last [xN] OR [v0] for the single-scene case.
  const filterParts: string[] = [];
  for (let i = 0; i < scenes.length; i++) {
    filterParts.push(
      `[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v${i}]`,
    );
  }
  let cumulativeOffset = 0;
  let lastLabel = "v0";
  for (let i = 1; i < scenes.length; i++) {
    cumulativeOffset += scenes[i - 1].durationSec;
    // xfade offset is when the crossfade BEGINS — the previous scene
    // should display for its full duration, then the crossfade
    // overlaps the start of the next scene.
    const offset = (cumulativeOffset - crossfade).toFixed(2);
    const outLabel = i === scenes.length - 1 ? "vout" : `x${i}`;
    filterParts.push(
      `[${lastLabel}][v${i}]xfade=transition=fade:duration=${crossfade}:offset=${offset}[${outLabel}]`,
    );
    lastLabel = outLabel;
  }
  // If we only had 2 scenes, the loop runs once and writes [vout].
  // If only 1, we'd have returned at the top.

  // Total reel length: sum of all scene durations minus the
  // crossfade overlaps (each crossfade "eats" `crossfade` seconds).
  const totalDur =
    scenes.reduce((a, b) => a + b.durationSec, 0) -
    crossfade * (scenes.length - 1);

  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    `[${lastLabel === "v0" ? "v0" : "vout"}]`,
    "-t",
    totalDur.toFixed(2),
    "-r",
    "30",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
    "-crf",
    "22",
    "-movflags",
    "+faststart",
    "-y",
    mp4Path,
  );

  // Same 60s wall-clock kill as the single-frame encoder. Multi-scene
  // takes longer than single but should still finish well inside 60s
  // on Azure B1 for 4-5 scenes.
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
        reject(
          new Error(
            `ffmpeg multi-scene killed after ${FFMPEG_TIMEOUT_MS}ms timeout`,
          ),
        );
      } else if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `ffmpeg multi-scene exited ${code}: ${stderr.slice(-500)}`,
          ),
        );
      }
    });
  });

  const cleanup = async () => {
    await Promise.allSettled([
      ...pngPaths.map((p) => fs.unlink(p)),
      fs.unlink(mp4Path),
    ]);
  };

  return { mp4Path, cleanup };
}
