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
  deadline?: number; // optional absolute deadline shared by one scraper batch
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
  signal: AbortSignal,
): Promise<AnthropicResponse> {
  const res = await fetch(API_URL, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey(),
      "anthropic-version": API_VERSION,
    },
    body: JSON.stringify({ ...body, model }),
  });
  if (res.status === 429 || res.status >= 500) {
    if (attempt < 3) {
      await res.body?.cancel();
      await sleep(500 * Math.pow(2, attempt), undefined, { signal });
      return postOnce(body, model, attempt + 1, signal);
    }
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 500)}`);
  }
  return (await res.json()) as AnthropicResponse;
}

// A fallback-model retry only helps when the failure is about the
// requested MODEL itself (retired id, no access on this key). Rate
// limits, overload, billing exhaustion, and network failures are
// account/host-wide — retrying them on another model doubles the
// doomed call, and for cheap-model callers (haiku extraction) it
// silently re-runs the request on a pricier model.
function isModelUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = msg.match(/^Anthropic API (\d{3}):/)?.[1];
  if (!status) return false; // network / non-API failure
  if (status === "404") return msg.includes("not_found_error");
  if (status === "400" || status === "403") return /model/i.test(msg);
  return false;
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

  // Share one deadline across retries, body streaming and model fallback.
  const signal = AbortSignal.timeout(Math.max(1, Math.min(12_000, (opts.deadline ?? Infinity) - Date.now())));
  let response: AnthropicResponse;
  try {
    response = await postOnce(body, model, 0, signal);
  } catch (err) {
    // Fall back to sonnet ONLY when the requested model is the problem
    // (unknown id, access). Everything else rethrows for the caller's
    // own error handling (billing short-circuits, provider chains).
    if (model !== FALLBACK_MODEL && isModelUnavailableError(err)) {
      // eslint-disable-next-line no-console
      console.warn(
        `[claude] model ${model} unavailable, retrying on ${FALLBACK_MODEL}: ${(err as Error).message.slice(0, 200)}`,
      );
      response = await postOnce(body, FALLBACK_MODEL, 0, signal);
    } else {
      throw err;
    }
  }

  const text = response.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("");

  if (!text.trim() || response.stop_reason === "max_tokens") throw new Error("Incomplete Anthropic response");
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
