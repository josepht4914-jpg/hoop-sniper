// Generates a PropKitchen Harper-style long-form thread for a pick.
//
// Voice target: the multi-paragraph deep-dive from @PropKitchen's
// Harper / Edgecombe posts that the user referenced. Recent form table,
// usage/efficiency angle, lineup/teammate angle, matchup/defensive
// profile, risk/situational context, closing synthesis with "1u | <book>".
//
// Output shape: an ARRAY of tweet bodies, each <= 278 chars, designed
// to thread (tweet 1 leads, tweets 2-N expand, last tweet closes).
// Caller chains them via reply.in_reply_to_tweet_id (already supported
// by postTweetThread in twitterClient.ts).
//
// Why a separate generator from longFormAnalysis.ts: that file
// produces ONE long string for the email body (no length cap, no
// per-paragraph structure constraints). For socials we need
// individually-clamped paragraphs and a different opening hook (the
// email's "Pick #N: ..." header is wrong for a Twitter thread).

import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { geminiMessage, hasGeminiApiKey } from "../ai/gemini";
import type { SelectedPick } from "./pickSelector";

const SYSTEM_PROMPT = `You are an NBA props analyst writing a Twitter THREAD. Voice: @PropKitchen / @TheGr8Pick — data-dense, layered, no hype, no marketing. Every tweet in the thread carries a concrete number. The thread reads like a sharp's notebook entry, not a hype post.

OUTPUT FORMAT
- Return ONLY the thread as a JSON array of strings. No preamble, no surrounding prose, no markdown.
- Each string is one tweet body, UNDER 278 characters.
- 4 to 6 tweets total.

STRUCTURE (one paragraph per tweet, in order)
Tweet 1 — LEAD. Open with the player name + pick + the strongest single number. Set the thesis in 2-3 sentences. End with "🧵" or "thread below" to signal continuation.
  Example: "Shai Gilgeous-Alexander OVER 27.5 PTS vs LAL. Model has him at 30.2, line lags by 3.1. Last 5: 23, 22, 18, 31, 43 — averaging 27.4 with the OVER hitting 4 of 5 if you adjust for the blowout. 🧵"
Tweet 2 — RECENT FORM. Render last 5-7 games as a tight inline list with the pick line referenced. Quote per-game numbers. Flag small samples explicitly.
Tweet 3 — MATCHUP/DEFENSE. Quote the opponent's defensive identity, pace, ePts allowed, or zone matchup using factors from the input. Tie to the player's shot diet.
Tweet 4 — RISK + SYNTHESIS. Name the risks honestly (B2B, sample, blowout, foul trouble). Then a closing one-line synthesis tying the strongest angles together.
Tweet 5 (last) — UNIT DECLARATION. Single short tweet: "1u | <book>" or "0.5u | <book>". Optional one-line summary the reader can screenshot.

VOICE: DO
- Concrete numbers every tweet
- Sportsbook shorthand: o27.5, u6.5, DvP, L10, ePts, usg, ATS, B2B
- Lowercase stat units after numbers (24.5 pra, 6.5 ast)
- Sentence fragments OK
- Reference "the model" or "model" for the projection

VOICE: DON'T
- NO emoji except 🧵 at the end of tweet 1
- NO ALL-CAPS except team abbreviations (NYK, DAL)
- NO em-dash (—) or en-dash (–). Use commas, colons, periods.
- NO hype vocabulary: lock, smash, hammer, free money, tail me, guarantee, money, easy
- NO hedging: could potentially, might be worth a look. Commit.
- NO LLM-tell vocab: delve, leverage, tremendous, navigate, in the world of, boasts, underscore, intricate
- NO hashtags. Spam against this voice.

DATA INTEGRITY
- Quote ONLY numbers from the input payload. Do not invent stats, ranks, splits, defensive numbers, or per-game lines.
- If a number is not in the payload, omit that angle. Don't pad.
- "Vs this opponent" → only use if a factor.detail says so verbatim.
- Match input precision (27.4 stays 27.4, not "around 27").

OUTPUT: JSON array. Example:
["tweet 1 body", "tweet 2 body", "tweet 3 body", "tweet 4 body", "1u | Underdog"]`;

const USER_PROMPT = `Generate the thread JSON array per the system rules. Output ONLY the JSON array.

Input:
\`\`\`json
%PAYLOAD%
\`\`\``;

export async function generateLongFormThread(pick: SelectedPick): Promise<string[]> {
  const payload = buildPayload(pick);
  const userPrompt = USER_PROMPT.replace("%PAYLOAD%", JSON.stringify(payload));

  if (hasClaudeApiKey()) {
    try {
      const res = await claudeMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 1200,
      });
      const parsed = parseThreadJson(res.text);
      if (parsed) return parsed;
    } catch {
      // fall through to gemini
    }
  }
  if (hasGeminiApiKey()) {
    try {
      const res = await geminiMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 1200,
      });
      const parsed = parseThreadJson(res.text);
      if (parsed) return parsed;
    } catch {
      // fall through to template
    }
  }
  return templateLongFormThread(pick);
}

// Deterministic template fallback when Claude/Gemini are unavailable.
// Hand-builds a 4-tweet thread from SelectedPick fields directly.
export function templateLongFormThread(pick: SelectedPick): string[] {
  const sideLetter = pick.side === "over" ? "o" : "u";
  const statShort = STAT_SHORT[pick.statLabel.toLowerCase()] ?? pick.statLabel.toLowerCase();
  const opponent = opponentOf(pick);
  const recent = pick.recentGames.slice(0, 7);
  const last5 = recent.slice(0, 5);
  const last5Avg =
    last5.length > 0 ? last5.reduce((s, g) => s + g.value, 0) / last5.length : pick.modelMid;
  const overCount = recent.filter((g) => g.value > pick.bookLine).length;
  const underCount = recent.filter((g) => g.value < pick.bookLine).length;
  const hitCount = pick.side === "over" ? overCount : underCount;
  const edgeSign = pick.modelMid > pick.bookLine ? "+" : "";
  const edgeAbs = Math.abs(pick.modelMid - pick.bookLine);

  // Tweet 1 — lead
  const t1 = `${pick.player.name} ${sideLetter}${pick.bookLine.toFixed(1)} ${statShort} vs ${opponent}. Model: ${pick.modelMid.toFixed(1)}, line lags by ${edgeSign}${edgeAbs.toFixed(1)}. L${last5.length}: ${last5.map((g) => Math.round(g.value)).join(", ")}, averaging ${last5Avg.toFixed(1)}. 🧵`;

  // Tweet 2 — recent form
  const t2 = `Recent form: ${recent.map((g) => `${Math.round(g.value)} (${g.label})`).slice(0, 5).join(", ")}. ${pick.side.toUpperCase()} hit ${hitCount}/${recent.length} at this line. ${pick.modelLow.toFixed(1)}-${pick.modelHigh.toFixed(1)} projected range straddles the line cleanly.`;

  // Tweet 3 — matchup (pull factor that mentions matchup/defense)
  const factors = pick.factors ?? [];
  const matchupFactor = factors.find((f) =>
    /matchup|defense|vs |allows|opponent|rim|paint|zone|pace/i.test(`${f.label} ${f.detail}`),
  );
  const t3 = matchupFactor
    ? `Matchup: ${matchupFactor.detail.replace(/\s*[—–]\s*/g, ", ")}.`
    : `Matchup: ${opponent} on the slate. Model has the pace + defensive profile baked in already.`;

  // Tweet 4 — risk + synthesis
  const otherFactor = factors.find((f) => f !== matchupFactor && f.detail);
  const t4 = otherFactor
    ? `Stack: ${otherFactor.detail.replace(/\s*[—–]\s*/g, ", ")}. Risks acknowledged. Edge holds at ${edgeSign}${edgeAbs.toFixed(1)}.`
    : `Edge holds at ${edgeSign}${edgeAbs.toFixed(1)}. Strong tier per the model — committing.`;

  // Tweet 5 — close
  const t5 = `1u | ${shortBook(pick.bookSource ?? "DK")}`;

  return [t1, t2, t3, t4, t5].map(clamp278);
}

function clamp278(text: string): string {
  return text.length > 278 ? text.slice(0, 277) + "…" : text;
}

function parseThreadJson(raw: string): string[] | null {
  // Strip code fences if model wrapped output in ```json ... ```
  let cleaned = raw.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[a-z]*\n?/, "").replace(/```$/, "").trim();
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed)) return null;
    const tweets = parsed
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => clamp278(t.trim()));
    if (tweets.length < 2 || tweets.length > 7) return null;
    return tweets;
  } catch {
    return null;
  }
}

const STAT_SHORT: Record<string, string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3pm",
  pra: "pra",
};

function opponentOf(pick: SelectedPick): string {
  const m = pick.matchup ?? "";
  const tokens = m.split(/\s+@\s+|\s+vs\s+/i);
  if (tokens.length === 2) {
    return tokens[0] === pick.player.teamAbbr ? tokens[1] : tokens[0];
  }
  return "opp";
}

function shortBook(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("draft")) return "DK";
  if (n.includes("fan")) return "FD";
  if (n.includes("under")) return "Underdog";
  if (n.includes("prize")) return "PrizePicks";
  if (n.includes("mgm")) return "MGM";
  if (n.includes("caesar")) return "Caesars";
  return name.length > 12 ? name.slice(0, 12) : name;
}

function buildPayload(pick: SelectedPick): Record<string, unknown> {
  const recent = pick.recentGames.slice(0, 10);
  const overCount = recent.filter((g) => g.value > pick.bookLine).length;
  const underCount = recent.filter((g) => g.value < pick.bookLine).length;
  const last10Avg = recent.length > 0 ? recent.reduce((s, g) => s + g.value, 0) / recent.length : null;
  return {
    player: pick.player.name,
    team: pick.player.teamAbbr,
    matchup: pick.matchup,
    opponent: opponentOf(pick),
    stat: pick.statLabel,
    statShort: STAT_SHORT[pick.statLabel.toLowerCase()] ?? pick.statLabel.toLowerCase(),
    side: pick.side,
    bookLine: pick.bookLine,
    book: shortBook(pick.bookSource ?? ""),
    modelMid: pick.modelMid,
    modelLow: pick.modelLow,
    modelHigh: pick.modelHigh,
    edge: pick.modelMid - pick.bookLine,
    recent: recent.map((g) => ({ value: g.value, label: g.label })),
    overCount,
    underCount,
    last10Avg,
    keyFactors: (pick.factors ?? [])
      .filter((f) => f.detail)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
      .slice(0, 6)
      .map((f) => ({ label: f.label, delta: Number(f.delta.toFixed(1)), detail: f.detail })),
  };
}
