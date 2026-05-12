// Generates the analytical-voice tweet body for a pick.
//
// Voice target: @PropKitchen / @TheGr8Pick — concrete numbers stacked
// tightly, sportsbook shorthand, no emoji, no caps. Reads like a sharp's
// notebook entry, not a hype tweet. Closes with the "1u | <book>" unit
// declaration so it lands like a real bet, not a stat curiosity.
//
// Path: ask Claude (Haiku) with the structured payload + the system
// prompt below; falls back to a deterministic template when Claude
// isn't configured or the call fails so the bot never blocks on AI.
//
// Why a separate file from tweetCopy.ts: the system prompts are wildly
// different and the failure-mode templates differ too. Keeping them
// separated makes archetype selection a single import swap, not a
// branching mess inside one generator.

import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { geminiMessage, hasGeminiApiKey } from "../ai/gemini";
import type { SelectedPick } from "./pickSelector";

const SYSTEM_PROMPT = `You are an NBA props analyst posting on X. Voice mirrors @PropKitchen and @TheGr8Pick: tight, data-forward, no marketing fluff. Every sentence carries a number. Closes with a real unit declaration.

OUTPUT FORMAT
- ONLY the tweet body. No preamble, no surrounding quotes.
- Under 278 characters total.
- 4 to 6 short lines, blank lines between sections for breathability on X.

STRUCTURE (in order)
Line 1: Player name + pick, no emoji. Sportsbook shorthand only.
  Example: "Karl-Anthony Towns o24.5 PRA vs NYK"
  Example: "Brunson o6.5 ast tonight"
Line 2 to 4: 2 or 3 stat lines, each opens with a colon-prefixed label and a concrete number. Pull from recent form, vs-opponent split, defensive rank, usage. NO emoji. Sentence fragments OK.
  Example: "L10: 27.4 PRA/g, OVER hit 7/10 at this line"
  Example: "Vs MIN: 28.3 PRA over 4 games (season 22.2)"
  Example: "MIN defense allows 1.32 ePts at the rim, he takes 38% of shots there"
Line N-1: One-sentence synthesis tying the angles together. Direct, committal.
  Example: "Volume up, matchup soft, line lags the model by 3.1."
Last line: Unit declaration. Format: "1u | <book>" or "0.5u | <book>".
  Example: "1u | Underdog"
  Example: "1u | DK"

VOICE: DO
- Concrete numbers, every line.
- Sportsbook shorthand: o24.5, u6.5, DvP, L10, ePts, usg, ATS, B2B.
- Lowercase for stat units after numbers: 24.5 pra, 6.5 ast, 3 pts.
- Concise sentence fragments.
- The phrase "the model" or "model" to refer to the projection.

VOICE: DON'T (hard bans)
- NO emoji. None.
- NO ALL-CAPS except for team abbreviations (NYK, DAL) and player initials inside names. Player names are normal case.
- NO em-dash (— U+2014) or en-dash (– U+2013). Use commas, colons, periods, line breaks.
- NO hype vocabulary: "lock", "smash", "hammer", "free money", "tail me", "guarantee", "money", "easy".
- NO hedging: "could potentially see value", "might be worth a look". Commit.
- NO LLM-tell vocab: "delve", "leverage", "tremendous", "navigate", "in the world of", "boasts", "underscore", "intricate".
- NO hashtags. They look like spam against this voice.

DATA INTEGRITY
- Quote ONLY numbers from the input payload. Don't invent stats, ranks, or splits.
- If a number is not in the payload, omit that angle entirely. Better to ship 4 lines that are all true than 6 lines half of which you guessed.
- Match input precision. If input says "27.4", write "27.4", not "around 27".`;

const SECONDARY_PROMPT = `Generate ONE tweet body following the system rules. Output only the tweet, nothing else.`;

export async function generateAnalyticalTweetText(pick: SelectedPick): Promise<string> {
  const payload = buildPayload(pick);

  const userPrompt = `${SECONDARY_PROMPT}\n\nInput:\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;

  if (hasClaudeApiKey()) {
    try {
      const res = await claudeMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 320,
      });
      const cleaned = cleanOutput(res.text);
      if (cleaned && cleaned.length <= 278) return cleaned;
    } catch {
      // fall through to gemini
    }
  }
  if (hasGeminiApiKey()) {
    try {
      const res = await geminiMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 320,
      });
      const cleaned = cleanOutput(res.text);
      if (cleaned && cleaned.length <= 278) return cleaned;
    } catch {
      // fall through to template
    }
  }
  return templateAnalytical(pick);
}

// Deterministic template — the safety net when AI is offline OR returns
// output we can't trust. Hand-builds the same shape from the SelectedPick
// fields directly, no model call.
export function templateAnalytical(pick: SelectedPick): string {
  const sideLetter = pick.side === "over" ? "o" : "u";
  const statShort = STAT_SHORT[pick.statLabel.toLowerCase()] ?? pick.statLabel.toLowerCase();
  const lines: string[] = [];

  // Line 1: name + pick, opponent
  lines.push(`${pick.player.name} ${sideLetter}${pick.bookLine.toFixed(1)} ${statShort} vs ${opponentOf(pick)}`);
  lines.push("");

  // Line 2: L10 if we have it
  const recent = pick.recentGames.slice(0, 10);
  if (recent.length >= 3) {
    const avg = recent.reduce((s, g) => s + g.value, 0) / recent.length;
    const direction = pick.side === "over" ? recent.filter((g) => g.value >= pick.bookLine).length : recent.filter((g) => g.value <= pick.bookLine).length;
    lines.push(`L${recent.length}: ${avg.toFixed(1)} ${statShort}/g, ${pick.side.toUpperCase()} hit ${direction}/${recent.length} at this line`);
  }

  // Line 3: model edge
  const edgeSign = pick.modelMid > pick.bookLine ? "+" : "";
  const edgeAbs = Math.abs(pick.modelMid - pick.bookLine);
  lines.push(`Model: ${pick.modelMid.toFixed(1)}, line lags by ${edgeSign}${edgeAbs.toFixed(1)}`);

  // Line 4: opponent / matchup angle. Prefer a factor whose label or
  // detail mentions the matchup or defense, so the post reads like a
  // PropKitchen Harper post (which always includes the opponent
  // context). Falls back to the highest-magnitude factor when no
  // matchup-specific factor is present.
  const factors = (pick.factors ?? []).filter((f) => f.detail && Math.abs(f.delta) > 0.3);
  const matchupFactor = factors.find((f) =>
    /matchup|defense|vs |allows|opponent|rim|paint|zone/i.test(`${f.label} ${f.detail}`),
  );
  const topFactor = matchupFactor ?? factors.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
  if (topFactor) {
    // Normalize em-dash/en-dash + surrounding whitespace into a clean
    // ", " separator. Previous version replaced just the dash and left
    // its flanking spaces, producing " , " which read as a typo.
    const detail = topFactor.detail.replace(/\s*[—–]\s*/g, ", ");
    lines.push(detail.length > 100 ? detail.slice(0, 99) + "." : detail);
  }

  lines.push("");
  lines.push(`1u | ${shortBook(pick.bookSource ?? "DK")}`);

  let text = lines.join("\n");
  if (text.length > 278) text = text.slice(0, 277) + "…";
  return text;
}

const STAT_SHORT: Record<string, string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3pm",
  pra: "pra",
};

function opponentOf(pick: SelectedPick): string {
  // matchup is shaped like "BOS @ PHI" or "DET vs CLE". Pull the team
  // that ISN'T the player's team.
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
  // Same payload shape as longFormAnalysis — concrete fields the model
  // is allowed to quote. No prose, no context strings beyond keyFactor
  // detail. Keeps the model honest with respect to numerical truth.
  const recent = pick.recentGames.slice(0, 10);
  const overCount = recent.filter((g) => g.value >= pick.bookLine).length;
  const underCount = recent.filter((g) => g.value <= pick.bookLine).length;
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
      .slice(0, 5)
      .map((f) => ({ label: f.label, delta: Number(f.delta.toFixed(1)), detail: f.detail })),
  };
}

function cleanOutput(raw: string): string {
  // Strip surrounding code fences / quote marks the model sometimes
  // wraps the output in. Replace em/en-dashes with periods as a hard
  // safety net since they're banned in the prompt.
  let out = raw.trim();
  if (out.startsWith("```")) out = out.replace(/^```[a-z]*\n?/, "").replace(/```$/, "");
  if (out.startsWith('"') && out.endsWith('"')) out = out.slice(1, -1);
  out = out.replace(/—/g, ".").replace(/–/g, "-");
  return out.trim();
}
