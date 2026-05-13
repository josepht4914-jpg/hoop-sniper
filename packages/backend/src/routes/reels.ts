// Public hosting route for generated Reels. Lives at /reels/:file.mp4
// so Meta's transcode servers can pull the video by URL (they don't
// support file uploads — they fetch from a public URL we pass to
// them in the create-container call).
//
// Files live in os.tmpdir()/hoopsniper-reels and are auto-deleted ~1h
// after creation by dailyReel.ts. Path is path.basename-filtered so
// callers can't escape with `../../etc/passwd` or similar.

import { FastifyInstance } from "fastify";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const REEL_DIR = path.join(tmpdir(), "hoopsniper-reels");

export async function reelHostingRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { filename: string } }>("/reels/:filename", async (req, reply) => {
    // Strict allowlist: only .mp4, no path traversal, max 64 chars.
    const requested = path.basename(req.params.filename);
    if (!/^[a-z0-9_-]{1,60}\.mp4$/i.test(requested)) {
      reply.code(400);
      return { error: "bad filename" };
    }
    const fullPath = path.join(REEL_DIR, requested);
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) {
        reply.code(404);
        return { error: "not found" };
      }
      // Stream the file. Fastify accepts a Buffer or stream; for a
      // ~1MB mp4 a single read is fine and avoids the stream-leak
      // edge cases. CDN-cacheable: the same date-keyed URL holds
      // the same content all day.
      const buf = await fs.readFile(fullPath);
      reply
        .type("video/mp4")
        .header("Content-Length", String(buf.length))
        .header("Cache-Control", "public, max-age=3600");
      return buf;
    } catch {
      reply.code(404);
      return { error: "not found" };
    }
  });
}
