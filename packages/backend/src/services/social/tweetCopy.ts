// Generates the tweet text for a pick.
//
// Path: ask Claude (Haiku) for a loud-but-receipted tweet under 280
// characters — capper energy with real numbers behind it. Falls back
// to a deterministic template when Claude isn't configured or the call
// fails, so the bot never blocks on AI.
//
// SEO target keywords (baked into the system prompt + fallback):
//   #NBAPicks, #NBAProps, #PropBets, #FreePicks
//
// Voice: capper-style. CAPS for excitement on player names, big numbers,
// and emotional words (LOCKED IN, BOOK'S ASLEEP, NEVER IN DOUBT). Emoji
// ladders welcome (🔒🔒🔒, 💰💰💰). Declarative confidence + profit theater.
//
// HARD bans (X enforcement risk, not taste):
//   - "guaranteed" / "can't lose" / "free money" — X gambling content
//     policy actively suppresses these.
//   - "tail me to riches" or paid-CTA framing → X's Feb 2026 paid-
//     partnership ban targets exactly this pattern.
//   - em-dashes (— or –) → known AI tell, readers and the algorithm
//     both flag them now.
//   - "delve" / "leverage" / "tremendous" / "in the world of" → LLM
//     vocabulary, audience reads it as bot output.

import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { geminiMessage, hasGeminiApiKey } from "../ai/gemini";
import type { SelectedPick } from "./pickSelector";

const SYSTEM_PROMPT = `You are an NBA props X (Twitter) account. Voice: capper energy with real receipts. Loud, confident, emoji-forward, but every claim is backed by a number from the input.

OUTPUT FORMAT
- ONLY the tweet body. No preamble, no surrounding quotes.
- Under 278 characters total (count emojis + hashtags).
- 4 to 6 short lines, blank lines between sections for breathability on X.

STRUCTURE (in order)
Line 1: Loud announcement in CAPS with emoji ladder.
  Examples: "🔥🔥 LOCKED IN 🔥🔥" / "🔒🔒 TONIGHT'S CARD 🔒🔒" / "🚨🚨 NUMBER OF THE NIGHT 🚨🚨"
Line 2: The pick. Player name in CAPS. Sportsbook shorthand.
  Examples: "KARL-ANTHONY TOWNS OVER 24.5 PRA" / "BRUNSON o6.5 AST TONIGHT"
Line 3 to 4: 1 to 2 stat reasons. Open each line with one emoji bullet: 📊 📈 🚨 🏀 🎯 💀. Each line tight (under 70 chars). Quote a SPECIFIC number from the input (recent average, vs-opponent split, defensive rank, usage rate, last-N hit count).
  Examples:
    📊 8.2 ast/game in matchups above 102 poss
    🚨 Knicks D rank 28th vs starting bigs
    📈 5/7 OVER his last 7 games
Line N-1: Confidence closer in CAPS + emoji.
  Examples: "BOOK'S ASLEEP 😴💤" / "THE MATH KEEPS CASHING 💸💸" / "NEVER IN DOUBT 🎯🎯" / "WE'RE ALL OVER IT 🔥"
Last line: 1 to 2 hashtags from #NBAPicks #NBAProps #PropBets #NBA #NBAModels #FreePicks

VOICE: DO
- CAPS LIBERALLY for excitement: player names, big stats, emotional words (LOCKED IN, EASY, NEVER IN DOUBT, BOOK'S ASLEEP).
- Emoji ladders: 🔒🔒🔒 / 💰💰💰 / 📈📈📈 (1 to 3 in a row, no more).
- Emoji accents anywhere natural: 🔥 🔒 🚨 🎯 💀 😴 💰 📈 📊 🏀.
- Declarative confidence. Short sentences. Fragments OK. Contractions OK.
- Profit / units theater when the data supports it ("model edge +3.4 🎯").
- Sportsbook shorthand: "o6.5 ast" / "u24.5 pts" / "L10" / "DvP" / "usg".

VOICE: DON'T (hard bans)
- NEVER write "guaranteed", "can't lose", "free money", "lock of the night". X actively suppresses gambling content with this language.
- NEVER write "tail me to riches", "follow my bio for more", or any paid-CTA framing. X's Feb 2026 paid-partnership policy targets this exact pattern.
- NEVER use the em-dash character (the long horizontal dash, U+2014) or the en-dash (U+2013). Use commas, periods, colons, or line breaks. Long dashes are a known AI tell.
- NEVER use these LLM-tell words: "delve", "leverage", "tremendous", "navigate", "in the world of", "boasts", "underscore", "intricate".
- NEVER hedge ("could potentially see value", "might be worth a look"). Commit to the call.

DATA INTEGRITY
- Use ONLY numbers present in the input payload. Do not invent stats, ranks, or splits.
- Prefer high-signal angles: recent form, vs-opponent split, home/away split, opponent defensive rank, usage spike from injuries.
- Match the input precisely. If the input says "8.2 ast/game", write "8.2 ast/game", not "around 8" or "high 8s".`;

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
      // Same soft-trim window as the Gemini path: under 280 ships as-is,
      // 281-340 gets trimmed by dropping trailing paragraphs, anything
      // bigger falls through to the template fallback.
      if (cleaned.length > 0 && cleaned.length <= 280) return cleaned;
      if (cleaned.length > 280 && cleaned.length <= 340) {
        return softTrimTweet(cleaned);
      }
    } catch {
      // Fall through.
    }
  }

  return templateTweet(pick, last10Avg, overCount);
}

// Deterministic fallback when both Gemini and Claude are unavailable.
// Same loud voice as the LLM path, just hand-templated so output stays
// on-brand. Always under 280 characters.
function templateTweet(
  pick: SelectedPick,
  last10Avg: number | null,
  overCount: number,
): string {
  const sideWord = pick.side.toUpperCase();
  const playerName = pick.player.name.toUpperCase();
  const statLabel = pick.statLabel.toUpperCase();

  const headline = "🔥🔥 LOCKED IN 🔥🔥";
  const pickLine = `${playerName} ${sideWord} ${pick.bookLine.toFixed(1)} ${statLabel}`;

  const statLine =
    last10Avg != null && pick.recentGames.length >= 3
      ? `📊 L${pick.recentGames.length}: ${last10Avg.toFixed(1)} ${statLabel}/g, ${overCount}/${pick.recentGames.length} OVER`
      : `📊 Model ${pick.modelMid.toFixed(1)} (range ${pick.modelLow.toFixed(1)}-${pick.modelHigh.toFixed(1)})`;

  // One more concrete signal: top factor with the right sign for this side.
  // Hyphen-minus only, no en/em dashes (AI tell).
  const topFactor = (pick.factors ?? [])
    .filter((f) => Math.sign(f.delta) === (pick.side === "over" ? 1 : -1))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
  const factorLine = topFactor
    ? `🚨 ${topFactor.detail.length <= 70 ? topFactor.detail : topFactor.detail.slice(0, 67) + "..."}`
    : null;

  const closer = "BOOK'S ASLEEP 😴";
  const hashtags = "#NBAPicks #NBAProps";

  // Build with all optional parts, then trim from the end if over budget.
  const parts = [headline, pickLine, statLine];
  if (factorLine) parts.push(factorLine);
  parts.push(closer, hashtags);

  let out = parts.join("\n\n");
  // Drop the closer first if we're over (it's pure flavor, not signal).
  if (out.length > 278) {
    out = parts.filter((p) => p !== closer).join("\n\n");
  }
  // Then drop the factor line if still over.
  if (out.length > 278 && factorLine) {
    out = parts.filter((p) => p !== closer && p !== factorLine).join("\n\n");
  }
  if (out.length > 278) out = out.slice(0, 275) + "...";
  return out.replace(/[—–]/g, "-"); // belt-and-suspenders: kill any stray dashes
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
  // bold (twitter doesn't render markdown).
  t = t.replace(/\*\*([^*]+)\*\*/g, "$1");
  // Belt-and-suspenders: kill any em-dash (U+2014) or en-dash (U+2013) the
  // model slipped past the prompt. Replaced with the hyphen-minus, which
  // reads natural in stats like "8.2-8.6" and won't out the bot.
  t = t.replace(/[—–]/g, "-");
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
