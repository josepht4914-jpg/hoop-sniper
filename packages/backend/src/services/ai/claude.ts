// Minimal Anthropic Messages API client — no SDK dependency.
// Used for: drift writeups, matchup analysis, recent-form summaries.
//
// Uses prompt caching on the system prompt (static) so repeat calls with the same
// prompt schema only pay for the user-facing portion on each call.

import { setTimeout as sleep } from "node:timers/promises";

const DEFAULT_MODEL = process.env.CLAUDE_MODEL || "claude-opus-4-7";
const FALLBACK_MODEL = "claude-sonnet-4-6";
const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

export interface ClaudeMessageOpts {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  system?: string | { text: string; cache?: boolean }[];
  cacheSystem?: boolean; // add cache_control breakpoint to system prompt
}

export interface ClaudeResult {
  text: string;
  model: string;
  stopReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export function hasClaudeApiKey(): boolean {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY);
}

function apiKey(): string {
  const key = process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY (or CLAUDE_API_KEY) is not set");
  return key;
}

interface AnthropicResponse {
  id: string;
  content: { type: string; text?: string }[];
  model: string;
  stop_reason?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

async function postOnce(
  body: Record<string, unknown>,
  model: string,
  attempt: number,
): Promise<AnthropicResponse> {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey(),
      "anthropic-version": API_VERSION,
    },
    body: JSON.stringify({ ...body, model }),
  });
  if (res.status === 429 || res.status >= 500) {
    if (attempt < 3) {
      await sleep(500 * Math.pow(2, attempt));
      return postOnce(body, model, attempt + 1);
    }
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 500)}`);
  }
  return (await res.json()) as AnthropicResponse;
}

export async function claudeMessage(
  userPrompt: string,
  opts: ClaudeMessageOpts = {},
): Promise<ClaudeResult> {
  const model = opts.model ?? DEFAULT_MODEL;
  const maxTokens = opts.maxTokens ?? 1024;
  const temperature = opts.temperature ?? 0.4;

  const systemBlocks = buildSystemBlocks(opts);

  const body: Record<string, unknown> = {
    max_tokens: maxTokens,
    temperature,
    messages: [{ role: "user", content: userPrompt }],
  };
  if (systemBlocks) body.system = systemBlocks;

  let response: AnthropicResponse;
  try {
    response = await postOnce(body, model, 0);
  } catch (err) {
    // Fall back to sonnet if opus request fails (unknown model, access, etc.)
    if (model !== FALLBACK_MODEL) {
      response = await postOnce(body, FALLBACK_MODEL, 0);
    } else {
      throw err;
    }
  }

  const text = response.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("");

  return {
    text,
    model: response.model,
    stopReason: response.stop_reason,
    inputTokens: response.usage?.input_tokens,
    outputTokens: response.usage?.output_tokens,
    cacheReadTokens: response.usage?.cache_read_input_tokens,
    cacheCreationTokens: response.usage?.cache_creation_input_tokens,
  };
}

function buildSystemBlocks(opts: ClaudeMessageOpts): unknown {
  if (!opts.system) return undefined;
  if (typeof opts.system === "string") {
    if (opts.cacheSystem) {
      return [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }];
    }
    return opts.system;
  }
  return opts.system.map((block) => ({
    type: "text",
    text: block.text,
    ...(block.cache ? { cache_control: { type: "ephemeral" } } : {}),
  }));
}
