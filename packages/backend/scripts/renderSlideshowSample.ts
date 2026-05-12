// Ad-hoc rendering script — runs the full slideshow pipeline against
// the deterministic template fallback (no AI key required) and writes
// the PNGs to <repoRoot>/tmp/slideshow-sample/ so a human can preview
// the visual output without hitting the database or the AI APIs.
//
// Usage from packages/backend:
//   npx tsx scripts/renderSlideshowSample.ts [topicSlug]
//
// Default topicSlug is "line-shopping". Pass another slug from
// slideshowTopics.ts to render a different deck.

import { promises as fs } from "node:fs";
import path from "node:path";
import { SLIDESHOW_TOPICS } from "../src/services/social/slideshowTopics";
import { generateSlideshowContent } from "../src/services/social/educationalSlideshow";
import { renderSlide } from "../src/services/social/slideRenderer";

async function main(): Promise<void> {
  const slugArg = process.argv[2] ?? "line-shopping";
  const topic = SLIDESHOW_TOPICS.find((t) => t.slug === slugArg);
  if (!topic) {
    // eslint-disable-next-line no-console
    console.error(`Unknown topic "${slugArg}". Available:`, SLIDESHOW_TOPICS.map((t) => t.slug).join(", "));
    process.exit(1);
  }

  const content = await generateSlideshowContent(topic);
  const outDir = path.resolve(__dirname, "..", "..", "..", "tmp", "slideshow-sample");
  await fs.mkdir(outDir, { recursive: true });

  const ctx = {
    total: content.slides.length,
    topicLabel: topic.slug.replace(/-/g, " "),
  };

  // eslint-disable-next-line no-console
  console.log(`Rendering ${content.slides.length} slides for "${topic.slug}" → ${outDir}`);

  for (let i = 0; i < content.slides.length; i++) {
    const slide = content.slides[i];
    const png = await renderSlide(slide, { ...ctx, slot: i });
    const file = path.join(outDir, `slide-${String(i + 1).padStart(2, "0")}-${slide.kind}.png`);
    await fs.writeFile(file, png);
    // eslint-disable-next-line no-console
    console.log(`  ${file} (${(png.length / 1024).toFixed(0)} kB) | title="${slide.title}"`);
  }

  // eslint-disable-next-line no-console
  console.log("\nHeadline:", content.headline);
  // eslint-disable-next-line no-console
  console.log("\nCaption:\n" + content.caption);
  // eslint-disable-next-line no-console
  console.log("\nHashtags:", content.hashtags.join(" "));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
