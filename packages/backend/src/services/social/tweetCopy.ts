// Generates the tweet text for a pick.
//
// Path: ask Claude (Haiku) for a punchy, SEO-optimized tweet under 280
// characters that explains why this pick has an edge and includes 1-2
// keyword hashtags. Falls back to a deterministic template when Claude
// isn't configured or the call fails — so the bot never blocks on AI.
//
// SEO target keywords (baked into the system prompt + fallback):
//   #NBAPicks, #NBAProps, #PropBets, #FreePicks
//
// We keep the body data-forward and avoid gambling-instruction language
// ("project", "edge" — not "lock", "smash"). X has been more aggressive
// about flagging promotional gambling content, so the safer voice both
// reads more credibly and reduces takedown risk.

import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { geminiMessage, hasGeminiApiKey } from "../ai/gemini";
import type { SelectedPick } from "./pickSelector";

const SYSTEM_PROMPT = `You are an NBA props analyst writing a tweet for a small data-driven sports analytics account.

Hard rules:
- Output ONLY the tweet body — no preamble, no quotes around the result.
- 240–278 characters total (count carefully — including hashtags).
- 4 short lines, separated by blank lines for readability on X.
- Line 1: bold the pick — "Karl-Anthony Towns OVER 24.5 PRA" — no emoji.
- Line 2: ONE concrete data point that explains the edge in plain English. Quote a specific number from the input data (recent average, vs-opponent split, home/away split, opponent's defensive ranking — pick whichever is strongest).
- Line 3: ONE more supporting reason (a different signal — different stat split, matchup context, injury impact, etc.). Keep it tight.
- Line 4: Two hashtags drawn from this pool — #NBAPicks #NBAProps #PropBets #FreePicks #NBA #NBAModels.

Tone:
- Confident but not promotional. No "lock", "smash", "free money", "tail me".
- Use the word "model" or "projection" — never "guarantee".
- No emoji. No "🚨" headers. No call-to-action like "follow for more".
- No "Read more at link" — the image carries the rest.

Data integrity:
- Use ONLY numbers from the input. Don't invent stats.
- If recent form, vs-opponent, or home/away splits are present, prefer those — they're the highest-signal angles for SEO ("Karl-Anthony Towns vs Knicks" type searches).`;

export async function generateTweetText(pick: SelectedPick): Promise<string> {
  // Build a compact, lossless data summary we hand to Claude. Skipping
  // anything noisy or unhelpful keeps prompt tokens low and stops the
  // model from grasping at irrelevant numbers.
  const factors = (pick.factors ?? [])
    .filter((f) => f.label && f.detail)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 4)
    .map((f) => `${f.label} (${f.delta >= 0 ? "+" : ""}${f.delta.toFixed(1)}): ${f.detail}`);

  const last10Avg =
    pick.recentGames.length > 0
      ? pick.recentGames.reduce((s, g) => s + g.value, 0) / pick.recentGames.length
      : null;
  const overCount = pick.recentGames.filter((g) => g.value >= pick.bookLine).length;

  const payload = {
    player: pick.player.name,
    team: pick.player.teamAbbr,
    matchup: pick.matchup,
    stat: pick.statLabel,
    side: pick.side.toUpperCase(),
    bookLine: pick.bookLine,
    bookSource: pick.bookSource,
    modelMid: pick.modelMid,
    modelRange: `${pick.modelLow.toFixed(1)}-${pick.modelHigh.toFixed(1)}`,
    edge: pick.edge.toFixed(1),
    strengthTier: pick.strengthTier,
    recentForm: {
      last10Avg: last10Avg != null ? last10Avg.toFixed(1) : null,
      last5Avg: pick.last5,
      last3Avg: pick.last3,
      hitsOverLine: `${overCount}/${pick.recentGames.length}`,
    },
    keyFactors: factors,
  };

  // Provider chain: Gemini (free) → Claude (paid) → deterministic template.
  const userPrompt = `Write the tweet using these inputs:\n\n${JSON.stringify(payload, null, 2)}`;

  if (hasGeminiApiKey()) {
    try {
      const res = await geminiMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 800,
        temperature: 0.4,
      });
      const cleaned = cleanTweet(res.text);
      // Soft-trim window: if Gemini comes back 281-340 chars, trim to fit.
      // The content is good — it just exceeded our hard 280 cap by a bit.
      // Reject only when the response is truly garbage (empty or massively
      // over).
      if (cleaned.length > 0 && cleaned.length <= 280) return cleaned;
      if (cleaned.length > 280 && cleaned.length <= 340) {
        return softTrimTweet(cleaned);
      }
      // eslint-disable-next-line no-console
      console.warn(`[tweet] Gemini returned ${cleaned.length} chars (cap 340) — falling through.`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[tweet] Gemini call failed:", (err as Error).message);
    }
  }

  if (hasClaudeApiKey()) {
    try {
      const res = await claudeMessage(userPrompt, {
        model: "claude-haiku-4-5-20251001",
        system: SYSTEM_PROMPT,
        cacheSystem: true,
        maxTokens: 400,
        temperature: 0.4,
      });
      const cleaned = cleanTweet(res.text);
      if (cleaned.length > 0 && cleaned.length <= 280) return cleaned;
    } catch {
      // Fall through.
    }
  }

  return templateTweet(pick, last10Avg, overCount);
}

// Deterministic fallback. Always under 280 characters.
function templateTweet(
  pick: SelectedPick,
  last10Avg: number | null,
  overCount: number,
): string {
  const sideWord = pick.side.toUpperCase();
  const lines: string[] = [];
  lines.push(`${pick.player.name} ${sideWord} ${pick.bookLine.toFixed(1)} ${pick.statLabel}`);
  if (last10Avg != null && pick.recentGames.length >= 3) {
    lines.push(
      `Last ${pick.recentGames.length}: ${last10Avg.toFixed(1)} ${pick.statLabel} per game · ${overCount}/${pick.recentGames.length} over ${pick.bookLine.toFixed(1)}.`,
    );
  } else {
    lines.push(`Model projects ${pick.modelMid.toFixed(1)} (range ${pick.modelLow.toFixed(1)}–${pick.modelHigh.toFixed(1)}).`);
  }
  // One more concrete signal — top factor if it has the right sign.
  const topFactor = (pick.factors ?? [])
    .filter((f) => Math.sign(f.delta) === (pick.side === "over" ? 1 : -1))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
  if (topFactor) lines.push(topFactor.detail.length <= 90 ? topFactor.detail : topFactor.detail.slice(0, 87) + "...");
  lines.push(`#NBAPicks #NBAProps`);
  let out = lines.join("\n\n");
  if (out.length > 278) out = out.slice(0, 275) + "...";
  return out;
}

function cleanTweet(s: string): string {
  // Strip surrounding quotes / backticks / common preambles models sometimes
  // emit even with explicit instructions.
  let t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1).trim();
  }
  if (t.startsWith("```") && t.endsWith("```")) {
    t = t.slice(3, -3).trim();
  }
  // Remove "Tweet:" / "Output:" preambles.
  t = t.replace(/^(tweet|output|response|here'?s the tweet):\s*/i, "").trim();
  // Strip markdown bold (Gemini likes to wrap the headline in **...**).
  // Asterisk pairs around words read as literal characters in a tweet, not
  // bold — twitter doesn't render markdown.
  t = t.replace(/\*\*([^*]+)\*\*/g, "$1");
  return t;
}

// When a model returns 281-340 chars, trim the LAST line (usually the
// hashtag line is shortest, so we trim before it). Falls back to a hard
// truncation with ellipsis if no clean cut point exists.
function softTrimTweet(s: string): string {
  const target = 278; // safety margin under 280
  if (s.length <= target) return s;
  // Try dropping trailing paragraphs first — split on blank lines and drop
  // the last paragraph if removing it leaves us with at least 200 chars
  // (so we keep the headline + body).
  const paragraphs = s.split(/\n\n+/);
  while (paragraphs.length > 1) {
    const candidate = paragraphs.slice(0, -1).join("\n\n");
    if (candidate.length >= 200 && candidate.length <= target) return candidate;
    if (candidate.length > target) {
      paragraphs.pop();
      continue;
    }
    break;
  }
  // Hard truncation as a last resort.
  return s.slice(0, target - 1) + "…";
}
