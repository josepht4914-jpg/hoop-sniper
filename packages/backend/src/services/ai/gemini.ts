// Google Gemini API wrapper. Mirrors the claudeMessage interface so the
// callers in tweetCopy/longFormAnalysis/etc. can swap providers with one
// boolean check. Uses the Gemini Generative Language API directly via fetch
// — no SDK dep needed.
//
// Free tier (as of 2026): Gemini 2.0 Flash gets ~15 RPM / 1M TPM / 1500 RPD
// with no credit card. More than enough for 3 daily-digest generations per
// fire (≤6 emails/day = 6-12 calls).
//
// Required env:
//   GEMINI_API_KEY — from https://aistudio.google.com/apikey
//
// Optional:
//   GEMINI_MODEL — defaults to "gemini-2.0-flash" (fastest free model)
//                  Other options: gemini-2.0-flash-thinking, gemini-1.5-flash

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
// gemini-2.5-flash-lite has the most generous free tier (15 RPM, 1500 RPD)
// of the currently-available models. The "-latest" aliases (gemini-flash-
// latest, gemini-pro-latest) have rotated to newer model versions like
// gemini-3-flash that are capped at just 5 requests per DAY on free tier
// — fine for testing but not enough for a daily cron + smoke tests.
// Override via GEMINI_MODEL env if you upgrade to a paid plan.
const DEFAULT_MODEL = "gemini-2.5-flash-lite";

export interface GeminiMessageOpts {
  model?: string;
  maxTokens?: number;
  deadline?: number; // optional absolute deadline shared by one scraper batch
  temperature?: number;
  system?: string;
}

export interface GeminiResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

export function hasGeminiApiKey(): boolean {
  const k = process.env.GEMINI_API_KEY;
  return !!k && k.length > 0;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }>; role?: string };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export async function geminiMessage(
  prompt: string,
  opts: GeminiMessageOpts = {},
): Promise<GeminiResult> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const model = opts.model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODEL;

  // Gemini's request shape: contents[] holds the conversation, with the
  // current user prompt as the only entry. system_instruction is a top-level
  // field (separate from contents) that sets persistent voice/role.
  const body: Record<string, unknown> = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      // Bumped baseline because gemini-flash-latest (2.5-flash family)
      // burns part of maxOutputTokens on internal "thinking" steps before
      // emitting the final answer. Without enough headroom the response
      // gets truncated mid-sentence (we saw "**Wendell Carter Jr. OVER" —
      // the model hadn't gotten to the actual tweet body yet).
      maxOutputTokens: opts.maxTokens ?? 2400,
      temperature: opts.temperature ?? 0.4,
      // Disable the thinking budget for fast structured generation. On
      // gemini-2.5-flash and later models, thinkingBudget=0 removes the
      // internal CoT pre-emit so all output tokens go to the visible answer.
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
  if (opts.system) {
    body.system_instruction = { parts: [{ text: opts.system }] };
  }

  const url = `${API_BASE}/${model}:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, (opts.deadline ?? Infinity) - Date.now()))),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Gemini API ${res.status}: ${errBody.slice(0, 500)}`);
  }
  const json = (await res.json()) as GeminiResponse;
  // First candidate's first text part is the answer. Empty when the model
  // refused or hit a safety block — surface as an error so callers fall back.
  const text = json.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("")
    .trim();
  if (!text || json.candidates?.[0]?.finishReason === "MAX_TOKENS") {
    throw new Error(
      `Incomplete Gemini response: finish=${json.candidates?.[0]?.finishReason ?? "?"}`,
    );
  }
  return {
    text,
    model,
    inputTokens: json.usageMetadata?.promptTokenCount,
    outputTokens: json.usageMetadata?.candidatesTokenCount,
  };
}
