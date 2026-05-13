// Generates the per-slide content for an educational slideshow given a
// topic from slideshowTopics.ts.
//
// Path: ask Gemini (free) or Claude (paid) for a strict-JSON slide deck
// matching the SlideshowContent schema below. Falls back to a deterministic
// template built from the topic's outline when neither AI is configured.
//
// Voice: same loud-but-receipted rules as tweetCopy.ts. CAPS for slide
// titles, emoji ladders welcome, declarative confidence. Bans the
// X-suppressed gambling language ("guaranteed", "can't lose", "tail
// me to riches") and the AI tells (em-dashes, "delve", "leverage").
//
// Schema is locked: { headline, slides[], caption, hashtags[] }. Anything
// off-schema gets rejected and we fall through to the next provider.

import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { geminiMessage, hasGeminiApiKey } from "../ai/gemini";
import type { SlideshowTopic } from "./slideshowTopics";
import { SITE_HOST } from "./brand";

export type SlideKind = "hook" | "teach" | "apply" | "cta";

export type VizSpec =
  | { type: "none" }
  | { type: "stat-callout"; value: string; label: string }
  | {
      type: "comparison";
      left: { label: string; value: string };
      right: { label: string; value: string };
    };

export interface SlideContent {
  kind: SlideKind;
  title: string;
  body: string;
  viz: VizSpec;
}

export interface SlideshowContent {
  topicSlug: string;
  headline: string;
  slides: SlideContent[];
  caption: string;
  hashtags: string[];
}

const SYSTEM_PROMPT = `You are a sports-betting educator writing a TikTok / IG carousel slideshow that teaches NBA prop betting concepts. Voice: loud-but-receipted capper energy. CAPS for slide titles. Confident, declarative, with real numbers backing every claim.

OUTPUT: a single JSON object. No markdown, no preamble, no commentary. The very first character must be { and the very last must be }.

SCHEMA (every field required, no extras):
{
  "topicSlug": "<the topic slug from input>",
  "headline": "<LOUD CAPS hook headline, max 50 chars>",
  "slides": [
    { "kind": "hook" | "teach" | "apply" | "cta", "title": "<max 60 chars>", "body": "<1-2 sentences, max 180 chars>", "viz": <VizSpec> }
  ],
  "caption": "<2-3 short paragraphs for the social post body, max 500 chars>",
  "hashtags": ["#NBA", "#NBABetting", ...]
}

VizSpec is ONE of:
  { "type": "none" }
  { "type": "stat-callout", "value": "<short bold number/text, max 12 chars>", "label": "<descriptive label, max 60 chars>" }
  { "type": "comparison", "left":  { "label": "<max 24 chars>", "value": "<max 18 chars>" }, "right": { "label": "<max 24 chars>", "value": "<max 18 chars>" } }

SLIDESHOW STRUCTURE (in this exact order):
  Slide 1 (kind="hook"): The LOUD opener. Echo the input headline. Punchy 1-line body. viz="stat-callout" with the most surprising number from the outline.
  Slides 2 through 5 or 6 (kind="teach"): One outline point per slide, expanded into a sharp title and tight body. Mix viz types: at least one "stat-callout" and at least one "comparison" or "none". Don't put viz on every slide; let some breathe.
  Slide N-1 (kind="apply"): The Hoop Sniper bridge. Use the topic's closer language. Tell the viewer how Hoop Sniper applies the concept for them. viz="none" usually; the brand bridge is the message.
  Slide N (kind="cta"): The download prompt. Title: "DOWNLOAD HOOP SNIPER 🔒". Body: short value-prop line plus URL "${SITE_HOST}". viz="none". This slide is the ENTIRE point. Make it land.

TOTAL: 6 to 8 slides. 7 is the sweet spot.

VOICE: DO
- CAPS on slide titles. Mixed case OK for body text, but lean on CAPS for emphasis ("BOOKS DON'T MOVE FAST ENOUGH" mid-sentence).
- Emoji ladders are welcome (🔒🔒 / 🔥🔥 / 💰💰) at the start or end of slide titles. 1 to 3 emoji max per spot.
- Accent emojis anywhere natural: 🔥 🔒 🚨 🎯 💀 😴 💰 📈 📊 🏀 💸.
- Concrete numbers from the outline. Quote them verbatim if the outline has them.
- Declarative claims. "Books don't move fast enough" not "books might be slow to adjust".
- Contractions, short sentences, fragments OK.

VOICE: DON'T (hard bans)
- NEVER write "guaranteed", "can't lose", "free money", "lock of the night". X actively suppresses gambling content with this language.
- NEVER write "tail me to riches" or paid-CTA framing. X's Feb 2026 paid-partnership policy targets this exact pattern.
- NEVER use the em-dash character (the long horizontal dash, U+2014) or the en-dash (U+2013). Use commas, periods, colons, or line breaks. Long dashes are a known AI tell.
- NEVER use these AI-tell words: "delve", "leverage", "tremendous", "navigate", "in the world of", "boasts", "underscore", "intricate".
- NEVER hedge ("could potentially see value"). Commit to the claim.
- NEVER invent player names, team names, or game results. Stay conceptual unless the outline gives you specifics.

DATA INTEGRITY:
- Use ONLY numbers and concepts from the input outline. Numbers in vizs should be plausible and ROUND (52%, 3%, 1.5 points), not weirdly specific (52.347%).
- The closer line on the apply slide is your bridge to Hoop Sniper. Use the topic's closer text as a starting point.
- The caption (post body) should preview slides 1 and 2 then invite the swipe ("Swipe →"). Keep it under 500 chars.

If you can't satisfy a constraint, output a slightly shorter slideshow rather than break the schema.`;

interface ProviderResponse {
  text: string;
  provider: "gemini" | "claude" | "template";
}

export async function generateSlideshowContent(
  topic: SlideshowTopic,
): Promise<SlideshowContent> {
  const userPrompt = `Generate the slideshow JSON for this topic:

topicSlug: ${topic.slug}
headline: ${topic.headline}
tone: ${topic.tone}
setup: ${topic.setup}
outline:
${topic.outline.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}
closer: ${topic.closer}

Output ONLY the JSON object. Begin with { and end with }.`;

  // Provider chain: Gemini (free, gets first crack) → Claude (paid backup)
  // → deterministic template (always available).
  const responses: ProviderResponse[] = [];

  if (hasGeminiApiKey()) {
    try {
      const res = await geminiMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 3000,
        temperature: 0.5,
      });
      responses.push({ text: res.text, provider: "gemini" });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[slideshow] Gemini failed:", (err as Error).message);
    }
  }

  if (hasClaudeApiKey()) {
    try {
      const res = await claudeMessage(userPrompt, {
        model: "claude-haiku-4-5-20251001",
        system: SYSTEM_PROMPT,
        cacheSystem: true,
        maxTokens: 3000,
        temperature: 0.5,
      });
      responses.push({ text: res.text, provider: "claude" });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[slideshow] Claude failed:", (err as Error).message);
    }
  }

  for (const r of responses) {
    const parsed = parseAndValidate(r.text, topic);
    if (parsed) return parsed;
    // eslint-disable-next-line no-console
    console.warn(`[slideshow] ${r.provider} returned invalid JSON — trying next provider`);
  }

  // Fallback to deterministic template.
  return templateSlideshow(topic);
}

// Length caps for slide content. Enforced by parseAndValidate so an AI
// response that runs long doesn't break the renderer's text wrapping.
// Numbers here match what slideRenderer.ts can reasonably wrap inside
// the title / body bands at 1080x1920.
const HEADLINE_MAX = 60;
const SLIDE_TITLE_MAX = 80;
const SLIDE_BODY_MAX = 220;
const CAPTION_MAX = 500;
const VIZ_VALUE_MAX = 16;
const VIZ_LABEL_MAX = 70;

// Banned vocabulary checked AFTER stripAiTells. Two buckets:
//   - PLATFORM_BANS: phrases that get the X account flagged by gambling
//     content moderation (Feb 2026 enforcement). Cannot ship.
//   - LLM_TELLS:     vocabulary that audiences and detection models read
//     as obviously AI-written. Looks bad even if it's compliant.
// Any hit on either pattern rejects the entire AI response and we fall
// through to the next provider (or the template fallback).
const PLATFORM_BANS = /\b(guaranteed|can'?t lose|free money|lock of the night|tail me to riches|follow my bio)\b/i;
const LLM_TELLS = /\b(delve|leverage|tremendous|navigate|boasts|underscore|intricate|in the world of)\b/i;

function violatesBans(s: string): boolean {
  return PLATFORM_BANS.test(s) || LLM_TELLS.test(s);
}

// Strict-mode parser. Rejects anything off-schema so a malformed AI
// response doesn't pollute the rendered output. Strips a leading
// ```json fence if the model added one despite being told not to.
// Also rejects responses that contain banned vocabulary AFTER cleanup,
// so a slip-through doesn't ship to socials.
function parseAndValidate(
  raw: string,
  topic: SlideshowTopic,
): SlideshowContent | null {
  let cleaned = raw.trim();
  // Strip ```json ... ``` fences if present.
  const fence = /^```(?:json)?\n?([\s\S]*?)\n?```$/i.exec(cleaned);
  if (fence) cleaned = fence[1].trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.headline !== "string" || !obj.headline) return null;
  if (typeof obj.caption !== "string" || !obj.caption) return null;
  if (!Array.isArray(obj.hashtags)) return null;
  if (obj.hashtags.length === 0) return null;
  if (!Array.isArray(obj.slides)) return null;
  // Tighter than the previous 4-10 range; the prompt asks for 6-8 with
  // an extra slot of slack on each end.
  if (obj.slides.length < 5 || obj.slides.length > 9) return null;

  const headlineClean = stripAiTells(obj.headline);
  if (headlineClean.length === 0 || headlineClean.length > HEADLINE_MAX) return null;
  const captionClean = stripAiTells(obj.caption);
  if (captionClean.length === 0 || captionClean.length > CAPTION_MAX) return null;
  if (violatesBans(headlineClean) || violatesBans(captionClean)) return null;

  const slides: SlideContent[] = [];
  let sawApply = false;
  for (let i = 0; i < obj.slides.length; i++) {
    const s = obj.slides[i];
    if (!s || typeof s !== "object") return null;
    const slideObj = s as Record<string, unknown>;
    const kind = slideObj.kind;
    if (kind !== "hook" && kind !== "teach" && kind !== "apply" && kind !== "cta") {
      return null;
    }
    if (typeof slideObj.title !== "string" || typeof slideObj.body !== "string") {
      return null;
    }
    const viz = parseViz(slideObj.viz);
    if (!viz) return null;
    const titleClean = stripAiTells(slideObj.title);
    const bodyClean = stripAiTells(slideObj.body);
    if (titleClean.length === 0 || titleClean.length > SLIDE_TITLE_MAX) return null;
    if (bodyClean.length === 0 || bodyClean.length > SLIDE_BODY_MAX) return null;
    if (violatesBans(titleClean) || violatesBans(bodyClean)) return null;
    if (!vizPassesBans(viz)) return null;
    if (kind === "apply") sawApply = true;
    slides.push({ kind, title: titleClean, body: bodyClean, viz });
  }

  // Required structural shape: first slide hook, last slide cta, at
  // least one apply slide in between (the apply slide is the Hoop Sniper
  // bridge and the entire monetization point). An all-teach deck with
  // a cta tail is structurally valid JSON but skips the bridge.
  if (slides[0].kind !== "hook") return null;
  if (slides[slides.length - 1].kind !== "cta") return null;
  if (!sawApply) return null;

  const hashtags = obj.hashtags
    .filter((h): h is string => typeof h === "string")
    .map((h) => (h.startsWith("#") ? h : `#${h}`));

  return {
    topicSlug: topic.slug,
    headline: headlineClean,
    slides,
    caption: captionClean,
    hashtags,
  };
}

function vizPassesBans(viz: VizSpec): boolean {
  if (viz.type === "none") return true;
  if (viz.type === "stat-callout") {
    if (viz.value.length > VIZ_VALUE_MAX || viz.label.length > VIZ_LABEL_MAX) return false;
    return !violatesBans(viz.value) && !violatesBans(viz.label);
  }
  if (viz.type === "comparison") {
    const fields = [viz.left.label, viz.left.value, viz.right.label, viz.right.value];
    if (fields.some((f) => f.length > VIZ_LABEL_MAX)) return false;
    return !fields.some((f) => violatesBans(f));
  }
  return true;
}

function parseViz(raw: unknown): VizSpec | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (v.type === "none") return { type: "none" };
  if (v.type === "stat-callout") {
    if (typeof v.value !== "string" || typeof v.label !== "string") return null;
    return { type: "stat-callout", value: v.value, label: v.label };
  }
  if (v.type === "comparison") {
    const left = v.left as Record<string, unknown> | undefined;
    const right = v.right as Record<string, unknown> | undefined;
    if (!left || !right) return null;
    if (
      typeof left.label !== "string" ||
      typeof left.value !== "string" ||
      typeof right.label !== "string" ||
      typeof right.value !== "string"
    ) {
      return null;
    }
    return {
      type: "comparison",
      left: { label: left.label, value: left.value },
      right: { label: right.label, value: right.value },
    };
  }
  return null;
}

// Belt-and-suspenders cleanup. Even with explicit prompt instructions,
// models occasionally slip an em-dash or markdown into the output. We
// scrub them here so the rendered slide doesn't out the bot.
//
// Note: replaces em/en-dashes with hyphen-minus rather than comma so
// number ranges like "8.2-8.6" survive intact (commas would split them
// visually). Matches the tweetCopy.ts cleanTweet behavior.
//
// Banned vocabulary is NOT rewritten here, since context determines what
// the right replacement is. Instead, parseAndValidate calls violatesBans
// after stripAiTells runs and rejects the whole AI response so the
// pipeline falls through to the next provider or the template fallback.
function stripAiTells(s: string): string {
  return s
    .replace(/[—–]/g, "-")
    .replace(/\s*\*\*([^*]+)\*\*\s*/g, "$1") // markdown bold
    .replace(/\s+/g, " ")
    .trim();
}

// Deterministic fallback. Builds a slideshow directly from the topic
// outline. Same loud voice as the AI path; the structure is just
// hand-templated. Always produces a valid slideshow even with no AI
// keys configured.
function templateSlideshow(topic: SlideshowTopic): SlideshowContent {
  const slides: SlideContent[] = [];

  // 1. Hook.
  slides.push({
    kind: "hook",
    title: topic.headline,
    body: topic.setup,
    viz: { type: "stat-callout", value: "MOST BETTORS", label: "GET THIS WRONG" },
  });

  // 2..N-2. Teach — one slide per outline point, up to 5.
  const teachPoints = topic.outline.slice(0, 5);
  for (let i = 0; i < teachPoints.length; i++) {
    const point = teachPoints[i];
    slides.push({
      kind: "teach",
      title: `RULE #${i + 1}`,
      body: point,
      viz: { type: "none" },
    });
  }

  // N-1. Apply.
  slides.push({
    kind: "apply",
    title: "HOW HOOP SNIPER DOES IT",
    body: topic.closer,
    viz: { type: "none" },
  });

  // N. CTA.
  slides.push({
    kind: "cta",
    title: "DOWNLOAD HOOP SNIPER 🔒",
    body: `Plays you can defend at the bar. ${SITE_HOST}`,
    viz: { type: "none" },
  });

  const caption = `${topic.headline} 🔥\n\n${topic.setup}\n\nSwipe through ${slides.length} slides for the breakdown. Full factor stack on every pick at ${SITE_HOST}`;

  return {
    topicSlug: topic.slug,
    headline: topic.headline,
    slides,
    caption,
    hashtags: ["#NBA", "#NBABetting", "#NBAPicks", "#PropBets", "#SportsBetting"],
  };
}
