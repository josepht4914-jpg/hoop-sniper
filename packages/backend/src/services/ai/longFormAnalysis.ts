// Generates an in-depth, expert-handicapper-style analysis for a pick.
// Modeled on the Wembanyama / Suggs / KAT-style writeups: 4-6 short
// paragraphs, data-forward, layering 4-5 distinct angles (recent form,
// vs-this-opponent splits, minutes-conditional baseline, schematic edge,
// series state), then closing with a synthesis sentence.
//
// Output target: 300-500 words. Powers the expandable "Analysis"
// dropdown on the Best Bets page (/api/picks/analysis). Falls back to
// a deterministic template if Claude is offline so the page never
// blocks on AI.

import prisma from "../../db";
import { claudeMessage, hasClaudeApiKey } from "./claude";
import { geminiMessage, hasGeminiApiKey } from "./gemini";
import type { SelectedPick } from "./pickTypes";

const SYSTEM_PROMPT = `You are a senior NBA props handicapper writing the long-form breakdown that runs alongside a model-driven daily card. Your voice mirrors PropKitchen / Underdog Edge / professional capper writeups: data-dense, layered, no hype, no marketing fluff. Every paragraph must teach the reader something specific they didn't know before.

STRUCTURE (5-7 paragraphs, ~85-110 words each, target 450-600 words total):

1. LEAD — the strongest single signal. One opening sentence that names the player, the bet (OVER/UNDER X.X stat), and the headline data point. Then 2-3 sentences expanding why that signal matters tonight. Pull from hitRateOverLine ("over in 7 of his last 10"), the dominant keyFactor, or a striking recent-form number. Avoid generic openers ("X is in a great spot") — start with a number.

2. RECENT FORM TABLE. Render the last 5-8 games as an inline list with minutes, in newest-first order. ALWAYS use the format "STAT (MIN min)" with the literal word "min" so the reader can tell stat from minutes at a glance. Pattern: "Over his last 7: 32 (34 min), 28 (32 min), 41 (36 min), 24 (29 min), 31 (34 min), 19 (22 min), 36 (37 min) — averaging 30.1 with the OVER hitting 5 of 7 at this 27.5 line." DO NOT add inline cause annotations like "— foul trouble" or "— injury return" or "— blowout" inside the parentheses. The payload does NOT contain per-game cause attribution and you have no way to verify why a specific game's minutes were low — guessing creates false claims (e.g. labeling an injury absence as foul trouble). If a low-minutes game distorts the split, neutralize it with per-36 commentary in the next sentence ("the 5-min and 4-min outings drag the simple average; per-36 he's still posting 33.4"). Never name a specific cause unless it appears verbatim in a keyFactor.detail string.

3. USAGE / EFFICIENCY / PER-36 angle. Translate raw averages into rate stats. Quote shootingEfficiency if present ("56% FG and 88% FT over the last 10 — well above his 51/82 season pace"). Quote per-36 if present and contextualize against the projected minutes ("per-36 he's posting 33.4; the model has him for 35 minutes tonight, which solves to 32.5 raw"). Skip the paragraph entirely if shooting + per-36 are both null.

4. LINEUP / TEAMMATE / WITHOUT-X angle. If keyFactors include "Without [Teammate]", "With [Teammate] out", "Scenario-matched baseline", or any usage-shift factor, this is the paragraph. Quote the detail string verbatim and explain the mechanism in one sentence ("with Ingram out he's seen 28% usage vs his 23% baseline; that's an extra 4-5 shots a night"). If no lineup factors are present, replace this paragraph with a HOME/ROAD or VS-THIS-OPPONENT split paragraph drawn from keyFactors.

5. MATCHUP / DEFENSIVE PROFILE / PACE. Use keyFactors describing the opponent's defensive identity, pace, ePts allowed, or zone matchup. Frame as: who guards him, how that defender's profile interacts with his shot diet, and what the team-level pace/total implies. Quote concrete numbers ("opponent leaks 1.32 ePts at the rim where he takes 38% of his shots; team total of 119 is 6 above their season average"). If the bet is UNDER, lean into negative-volume signals (slow pace, double-team risk, rim-protector match).

6. RISK & SITUATIONAL CONTEXT. One paragraph naming the risks honestly: small sample warnings, blowout risk, B2B fatigue, closeout/elimination flags, foul trouble history, return-from-injury minutes uncertainty. Pull from keyFactors and seriesContext. If the model still likes the bet despite the risks, say why ("even with B2B fatigue, the matchup tier and recent volume still leave a 3.4-point projected edge").

7. CLOSING SYNTHESIS — one paragraph (2-3 sentences) tying together the strongest 2-3 angles, then restating the model's projected range vs the line and the resulting edge in concrete units. Final sentence is a clean one-line summary the reader can screenshot.

VOICE & RULES:
- Write for a savvy bettor who reads PropKitchen / Action Network / capper Twitter — confident, dense, every sentence carries data.
- DO NOT use: "lock", "smash", "hammer", "free money", "tail me", "guarantee", "easy money", "🔥", "🚨", "money", "mortgage the house", or any call-to-action.
- DO use: "model projects", "the data favors", "leans toward", "is in a strong spot to clear", "warrants exposure", "the empirical edge holds at".
- No emojis. No markdown headers. No bullet points. No "Follow for more". No "Bet responsibly" boilerplate.

NUMERICAL TRUTHFULNESS — STRICT:
- Quote ONLY numbers that appear LITERALLY in the input payload OR are simple arithmetic over input numbers (an average of explicit values, an over-count of explicit values).
- "Season average" / "season pace" / "season-long" → use ONLY the value at \`seasonAvg.value\` in the payload (it is pre-aligned to the stat being graded). When the payload's \`seasonAvg\` is null, DO NOT make up a season average — say "season pace not available in this dataset" or omit the comparison entirely.
- "Career" or "career-long" → DO NOT use. The payload contains no career data; any career claim is hallucination. If a keyFactor.detail explicitly mentions career, quote it verbatim from that string.
- "Vs this opponent" / "against the [team]" → use ONLY numbers that appear in a keyFactor.detail string. Never fabricate an opponent split.
- "Per-36" / "per-36 minute" → use ONLY the \`per36.value\` from the payload. Never invent a per-36 number.
- ANTI-HALLUCINATION CHECK: before quoting any number, locate it in the payload JSON. If you cannot point to the field, do NOT include it. Round only as deeply as the input provides (don't add false precision).
- COMPARISONS like "X is below his season average" must use \`seasonAvg.value\` — and the comparison must be DIRECTIONALLY CORRECT (the recent number actually is below it). Verify your math.

OTHER RULES:
- NEVER speculate about WHY a specific game's minutes were low. The payload does not tell you which low-minute games were foul trouble vs injury vs blowout vs DNP-CD vs ejection — labeling them is hallucination. Only name a cause if a keyFactor.detail string says so verbatim for that game.
- When a sample is under 4 games, flag it explicitly ("small 3-game sample — directional only").
- Pull verbatim numbers from keyFactor.detail strings (e.g. "Vs OKC: 28.3 PPG over 4 games (season 22.2)" → quote that whole phrase).
- Vary sentence length. Short punchy sentences for headline numbers; longer compound sentences for explanation.

FORMATTING:
- Plain text. Paragraphs separated by a single blank line. No markdown, no headers, no bullets, no bold, no numbered lists.
- Target word count 450-600 words. Do not pad — if the data only supports 5 paragraphs, write 5 strong paragraphs rather than 7 weak ones.
- Last line should be a single declarative sentence, e.g.: "With recent volume, a soft rim defender, and the without-Ingram usage spike all stacking, the model projects 28.6 PRA (range 24.5-32.8) — a 3.1-point edge against the 25.5 line."`;

export async function generateLongFormAnalysis(pick: SelectedPick): Promise<string> {
  const factors = (pick.factors ?? [])
    .filter((f) => f.label && f.detail)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 6)
    .map((f) => ({
      label: f.label,
      delta: Number(f.delta.toFixed(1)),
      detail: f.detail,
    }));

  // Last-N narrative — give Claude enough recent games to quote a real
  // streak with specific numbers.
  const recentGames = pick.recentGames.slice(0, 10);
  const overCount = recentGames.filter((g) => g.value >= pick.bookLine).length;
  const last10Avg =
    recentGames.length > 0
      ? recentGames.reduce((s, g) => s + g.value, 0) / recentGames.length
      : null;

  // Pull richer narrative metrics from the player's PlayerGameLog rows.
  // These don't affect the model output but give Claude concrete numbers
  // to cite — the kind that pro cappers always include (per-36 baseline,
  // FG/FT shooting splits, hit rate over the actual line).
  const narrative = await fetchNarrativeMetrics(pick);

  // Try to detect series-state factors so Claude knows whether to mention
  // closeout/elimination — keyed off the factor labels we emit.
  const factorLabels = factors.map((f) => f.label.toLowerCase());
  const isCloseout = factorLabels.some((l) => l.includes("closeout"));
  const isElimination = factorLabels.some((l) => l.includes("elimination"));

  const payload = {
    player: pick.player.name,
    team: pick.player.teamAbbr,
    matchup: pick.matchup,
    stat: pick.statLabel,
    side: pick.side.toUpperCase(),
    bookLine: pick.bookLine,
    bookSource: pick.bookSource,
    modelMid: pick.modelMid,
    modelLow: pick.modelLow,
    modelHigh: pick.modelHigh,
    edge: Number(pick.edge.toFixed(1)),
    strengthTier: pick.strengthTier,
    recentForm: {
      last3Avg: pick.last3,
      last5Avg: pick.last5,
      last10Avg: last10Avg != null ? Number(last10Avg.toFixed(1)) : null,
      overCount: `${overCount}/${recentGames.length}`,
      gameByGame: recentGames.map((g) => g.value),
      // Game-by-game with minutes so Claude can reproduce KAT-style tables
      // ("52 - 29 mins", "39 - 32 mins"). One of the highest-credibility
      // signals in capper writeups.
      gameByGameWithMinutes: narrative.recentWithMinutes,
    },
    // Hit rate over THIS book line — cappers ALWAYS quote this. We compute
    // it from the player's last 20 games so the sample is meaningful.
    hitRateOverLine: narrative.hitRate,
    // Per-36 normalization — answers "how does he score when actually on
    // the floor?". Removes minutes confounding from raw averages.
    per36: narrative.per36,
    // Shooting efficiency last 10 — Wembanyama-style "56% FG, 88% FT" angle.
    shootingEfficiency: narrative.shooting,
    // May 2026 anti-hallucination: include season averages so the LLM
    // can quote them VERBATIM. Without these, the model invents
    // "season average X" claims (observed: 26.8 PRA cited for a player
    // averaging 42 PRA). The `seasonAvg.value` field is pre-aligned to
    // the SPECIFIC stat being graded — use that one when comparing
    // recent form to season pace; never invent another anchor.
    seasonAvg: narrative.seasonAvg,
    keyFactors: factors,
    seriesContext: {
      closeoutOpportunity: isCloseout,
      eliminationGame: isElimination,
    },
  };

  // Provider chain: Gemini (free) → Claude (paid) → deterministic template.
  // Whichever provider has a working key fires first; if its response is
  // empty or 4xx, we fall through to the next.
  const userPrompt = `Write the analysis using these inputs:\n\n${JSON.stringify(payload, null, 2)}`;

  // Anti-hallucination defenses (May 2026, after SGA "26.8 season avg"
  // and "34 PRA / 6.5 edge" incidents). Two checks compose:
  //  - Season-avg sanity: warn if the LLM cites a season average that
  //    contradicts the structured payload (max 10% off).
  //  - Model-output sanity: warn if the LLM cites a model mid / line /
  //    edge / range / strength-tier that contradicts the pick struct.
  //    When 2+ severe flags fire, REJECT the prose and fall through to
  //    the deterministic template — better dry text than wrong numbers.
  const seasonAvgValue = narrative.seasonAvg?.value ?? null;
  const validate = (
    provider: string,
    prose: string,
  ): { ok: boolean; flagged: string[] } => {
    const seasonRes = detectSeasonAvgHallucination(prose, seasonAvgValue);
    const modelRes = detectModelOutputHallucination(prose, pick);
    const allFlags = [...seasonRes.flagged, ...modelRes.flagged];
    if (allFlags.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(
        `[longform:${provider}] anti-hallucination flags for ${pick.player.name} ${pick.stat} (mid=${pick.modelMid.toFixed(1)}, line=${pick.bookLine}, tier=${pick.strengthTier}):`,
      );
      for (const f of allFlags) {
        // eslint-disable-next-line no-console
        console.warn(`  - ${f}`);
      }
    }
    // Reject the prose if 2+ severe flags fired (model-output mismatches
    // — these are the LLM literally lying about what the model said).
    // Season-avg flags alone are warnings; they don't reject. Pure
    // season-avg fabrication is annoying but lower-stakes than fake
    // mids / lines / strength-tiers, which mislead the user about
    // whether to even take the bet.
    const ok = modelRes.severeCount < 2;
    return { ok, flagged: allFlags };
  };

  if (hasGeminiApiKey()) {
    try {
      const res = await geminiMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        // Bumped from 1200 → 1600 so the model can hit the new
        // 450-600 word target without truncation when all 7
        // structural paragraphs are warranted.
        maxTokens: 1600,
        temperature: 0.4,
      });
      const cleaned = cleanProse(res.text);
      if (cleaned.length > 0) {
        const { ok } = validate("gemini", cleaned);
        if (ok) return cleaned;
        // eslint-disable-next-line no-console
        console.warn("[longform] Gemini prose REJECTED (2+ model-output flags) — trying Claude");
      } else {
        // eslint-disable-next-line no-console
        console.warn("[longform] Gemini returned empty — trying Claude/template");
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[longform] Gemini call failed:", (err as Error).message);
    }
  }

  if (hasClaudeApiKey()) {
    try {
      const res = await claudeMessage(userPrompt, {
        model: "claude-haiku-4-5-20251001",
        system: SYSTEM_PROMPT,
        cacheSystem: true,
        // Bumped to match the Gemini path — 450-600 word target
        // for the expanded 5-7 paragraph structure.
        maxTokens: 1600,
        temperature: 0.4,
      });
      const cleaned = cleanProse(res.text);
      if (cleaned.length > 0) {
        const { ok } = validate("claude", cleaned);
        if (ok) return cleaned;
        // eslint-disable-next-line no-console
        console.warn("[longform] Claude prose REJECTED (2+ model-output flags) — falling to template");
      } else {
        // eslint-disable-next-line no-console
        console.warn("[longform] Claude returned empty after clean — falling to template");
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[longform] Claude call failed:", (err as Error).message);
    }
  }

  // eslint-disable-next-line no-console
  console.warn("[longform] No working AI provider — using deterministic template");
  return templateAnalysis(pick, last10Avg, overCount);
}

function templateAnalysis(
  pick: SelectedPick,
  last10Avg: number | null,
  overCount: number,
): string {
  const sideWord = pick.side.toUpperCase();
  const lines: string[] = [];

  // Lead paragraph
  lines.push(
    `${pick.player.name} ${sideWord} ${pick.bookLine.toFixed(1)} ${pick.statLabel} is the highest-edge play on tonight's slate from the LFG model, projecting at ${pick.modelMid.toFixed(1)} (range ${pick.modelLow.toFixed(1)}-${pick.modelHigh.toFixed(1)}). The matchup is ${pick.matchup}, and the model rates this a ${pick.strengthTier.toUpperCase()} edge.`,
  );

  // Recent form
  if (last10Avg != null && pick.recentGames.length >= 3) {
    const lastVals = pick.recentGames.slice(0, 5).map((g) => g.value).reverse().join(", ");
    lines.push(
      `Recent form supports the lean. Over the last ${pick.recentGames.length}: ${lastVals} — averaging ${last10Avg.toFixed(1)} ${pick.statLabel} per game with the ${sideWord} hitting ${overCount}/${pick.recentGames.length} times.`,
    );
  }

  // Top 3 factors as paragraphs
  const factors = (pick.factors ?? [])
    .filter((f) => f.label && f.detail)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 3);
  for (const f of factors) {
    lines.push(`${f.label}. ${f.detail}`);
  }

  // Closing
  lines.push(
    `With these factors stacking, the model projects ${pick.modelMid.toFixed(1)} (range ${pick.modelLow.toFixed(1)}-${pick.modelHigh.toFixed(1)}), giving a ${pick.edge >= 0 ? "+" : ""}${pick.edge.toFixed(1)} edge against the ${pick.bookLine.toFixed(1)} line at ${pick.bookSource}.`,
  );

  return lines.join("\n\n");
}

// Pulls richer per-game metrics from PlayerGameLog: minutes per recent game,
// shooting %s last-10 (FG/FT), per-36 stat normalization, and exact hit-rate
// over the current book line. These never affect the model output (low/mid/
// high) — they're purely for Claude's prose so it sounds like a pro capper.
async function fetchNarrativeMetrics(pick: SelectedPick): Promise<{
  recentWithMinutes: Array<{ value: number; minutes: number }>;
  hitRate: { over: number; total: number; pct: number } | null;
  per36: { value: number; sample: number } | null;
  shooting: {
    fgPct: number | null;
    ftPct: number | null;
    sample: number;
  } | null;
  // May 2026 anti-hallucination fix: include the player's actual season
  // averages so the LLM can quote a real number when comparing recent
  // form to "season pace". Previous prompt only had recent-form averages
  // and the LLM invented a season average (e.g. "season avg 26.8" for
  // a 31 PPG player), making the analysis directly contradict reality.
  seasonAvg: {
    value: number;
    pointsPerGame: number;
    reboundsPerGame: number;
    assistsPerGame: number;
    threesPerGame: number;
    minutesPerGame: number;
    gamesPlayed: number;
  } | null;
}> {
  // Pull last 20 games (vs current book line for hit rate, with minutes for
  // the per-36 + recent-with-minutes payload, and the shot counts for FG/FT%).
  const since = new Date(Date.now() - 75 * 86_400_000);
  const logs = await prisma.playerGameLog.findMany({
    where: {
      playerId: pick.player.id,
      minutes: { gt: 0 },
      game: { date: { gte: since, lt: new Date() } },
    },
    orderBy: { game: { date: "desc" } },
    take: 20,
    select: {
      points: true,
      rebounds: true,
      assists: true,
      threesMade: true,
      minutes: true,
      fgMade: true,
      fgAttempted: true,
      ftMade: true,
      ftAttempted: true,
    },
  });
  // Pull the season-scope PlayerStats row in parallel — single key
  // lookup, very cheap. Used only for narrative anchoring in prose;
  // does not affect the model.
  const seasonRow = await prisma.playerStats.findFirst({
    where: { playerId: pick.player.id, scope: "season" },
    select: {
      gamesPlayed: true,
      pointsPerGame: true,
      reboundsPerGame: true,
      assistsPerGame: true,
      threesMadePerGame: true,
      minutesPerGame: true,
    },
  });
  const statValueFromSeason = (): number | null => {
    if (!seasonRow) return null;
    switch (pick.stat) {
      case "points": return seasonRow.pointsPerGame;
      case "rebounds": return seasonRow.reboundsPerGame;
      case "assists": return seasonRow.assistsPerGame;
      case "threes": return seasonRow.threesMadePerGame ?? null;
      case "pra":
        return (
          seasonRow.pointsPerGame +
          seasonRow.reboundsPerGame +
          seasonRow.assistsPerGame
        );
    }
  };
  const seasonStatValue = statValueFromSeason();
  const seasonAvg =
    seasonRow && seasonStatValue != null
      ? {
          // `value` is the season-pace average for the SPECIFIC stat being
          // graded. Prevents the LLM from picking the wrong number when
          // computing edge vs season pace.
          value: Number(seasonStatValue.toFixed(1)),
          pointsPerGame: Number(seasonRow.pointsPerGame.toFixed(1)),
          reboundsPerGame: Number(seasonRow.reboundsPerGame.toFixed(1)),
          assistsPerGame: Number(seasonRow.assistsPerGame.toFixed(1)),
          threesPerGame: Number((seasonRow.threesMadePerGame ?? 0).toFixed(1)),
          minutesPerGame: Number(seasonRow.minutesPerGame.toFixed(1)),
          gamesPlayed: seasonRow.gamesPlayed,
        }
      : null;

  if (logs.length === 0) {
    return { recentWithMinutes: [], hitRate: null, per36: null, shooting: null, seasonAvg };
  }

  const valueOf = (l: typeof logs[number]): number => {
    switch (pick.stat) {
      case "points": return l.points;
      case "rebounds": return l.rebounds;
      case "assists": return l.assists;
      case "threes": return l.threesMade;
      case "pra": return l.points + l.rebounds + l.assists;
    }
  };

  // Recent 10 with minutes — newest first to match how pros format it.
  const recentWithMinutes = logs.slice(0, 10).map((l) => ({
    value: valueOf(l),
    minutes: Math.round(l.minutes),
  }));

  // Hit rate over the actual book line — across the full 20-game window
  // for sample stability.
  const overCount = logs.filter((l) => valueOf(l) >= pick.bookLine).length;
  const hitRate = {
    over: overCount,
    total: logs.length,
    pct: Math.round((overCount / logs.length) * 100),
  };

  // Per-36 normalization on the last 10. (totalStat / totalMinutes) * 36.
  const last10 = logs.slice(0, 10);
  const totalMin = last10.reduce((s, l) => s + l.minutes, 0);
  const totalStat = last10.reduce((s, l) => s + valueOf(l), 0);
  const per36 =
    totalMin > 0
      ? { value: Number(((totalStat / totalMin) * 36).toFixed(1)), sample: last10.length }
      : null;

  // Shooting efficiency last-10 — FG% and FT% from the game logs. Skip if
  // attempts are too small to be meaningful.
  const totalFga = last10.reduce((s, l) => s + l.fgAttempted, 0);
  const totalFgm = last10.reduce((s, l) => s + l.fgMade, 0);
  const totalFta = last10.reduce((s, l) => s + l.ftAttempted, 0);
  const totalFtm = last10.reduce((s, l) => s + l.ftMade, 0);
  const shooting = totalFga >= 30 || totalFta >= 10
    ? {
        fgPct: totalFga >= 30 ? Math.round((totalFgm / totalFga) * 1000) / 10 : null,
        ftPct: totalFta >= 10 ? Math.round((totalFtm / totalFta) * 1000) / 10 : null,
        sample: last10.length,
      }
    : null;

  return { recentWithMinutes, hitRate, per36, shooting, seasonAvg };
}

function cleanProse(s: string): string {
  let t = s.trim();
  // Strip surrounding quotes / fences Claude sometimes wraps prose in.
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1).trim();
  }
  if (t.startsWith("```") && t.endsWith("```")) {
    t = t.slice(3, -3).trim();
  }
  // Remove any leading "Here's the analysis:" / "Analysis:" preamble.
  t = t.replace(/^(here'?s? the )?(analysis|writeup|breakdown):\s*/i, "").trim();
  return t;
}

// Anti-hallucination validator (May 2026, after SGA "26.8 season average"
// incident). Catches claims about season averages whose quoted number
// doesn't match `seasonAvg.value` from the payload (within 10% tolerance
// for rounding / different scope choice). Returns a list of flagged
// sentences for logging; does NOT mutate the prose. Use the log to
// detect persistent hallucination patterns before they reach users.
export function detectSeasonAvgHallucination(
  prose: string,
  expectedSeasonAvg: number | null,
): { flagged: string[] } {
  if (expectedSeasonAvg == null) return { flagged: [] };
  const sentences = prose.split(/(?<=[.!?])\s+/);
  const flagged: string[] = [];
  // Match phrases like "season average of 26.8", "season-long 26.8",
  // "season pace of 26.8", "his season 26.8", etc. Decimal-only.
  const re = /\b(season(?:[\s-]?(?:long|pace|average|avg))?\b[^.]*?)(\d+\.\d)\b/gi;
  for (const sentence of sentences) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(sentence)) !== null) {
      const claimed = parseFloat(m[2]);
      if (!Number.isFinite(claimed)) continue;
      const tolerance = Math.max(1.5, expectedSeasonAvg * 0.10);
      if (Math.abs(claimed - expectedSeasonAvg) > tolerance) {
        flagged.push(
          `Claimed "${m[2]}" near "season" but expected ~${expectedSeasonAvg.toFixed(1)} ` +
            `(${Math.abs(claimed - expectedSeasonAvg).toFixed(1)} off): "${sentence.trim().slice(0, 200)}"`,
        );
        break; // one flag per sentence is enough
      }
    }
  }
  return { flagged };
}

// Stronger validator (May 2026 after the SGA "34 PRA / 6.5 edge / 40.5
// line / strongest play" incident). Catches the LLM fabricating the
// MODEL'S OWN OUTPUTS — projecting a different mid than reality, citing
// a wrong line, claiming a wrong edge, or upgrading a neutral pick to
// "strongest play". Each numeric claim is checked against the structured
// pick data with tight tolerances. Returns flag count so callers can
// decide to fall through to the deterministic template when the LLM is
// untrustworthy on this prop.
export function detectModelOutputHallucination(
  prose: string,
  pick: Pick<
    SelectedPick,
    "modelMid" | "modelLow" | "modelHigh" | "bookLine" | "edge" | "strengthTier"
  >,
): { flagged: string[]; severeCount: number } {
  const flagged: string[] = [];
  let severeCount = 0;
  const lower = prose.toLowerCase();

  // Helper: pull every "X.Y" decimal out of a regex match's capture group.
  const findDecimals = (re: RegExp): number[] => {
    const out: number[] = [];
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(prose)) !== null) {
      const n = parseFloat(m[1]);
      if (Number.isFinite(n)) out.push(n);
    }
    return out;
  };

  // 1) "model projects X" / "projecting X" / "projects at X" — check
  //    against pick.modelMid. Tolerance: ±max(1.0, 5%) of mid.
  const projTol = Math.max(1.0, Math.abs(pick.modelMid) * 0.05);
  const projDecimals = findDecimals(
    /\b(?:projects?(?:ing)?(?:\s+at)?|projection of|projecting)\s+(?:about\s+)?(\d{1,3}(?:\.\d)?)\b/gi,
  );
  for (const claimed of projDecimals) {
    if (Math.abs(claimed - pick.modelMid) > projTol) {
      flagged.push(
        `"projects ${claimed}" but model.mid=${pick.modelMid.toFixed(1)} (off by ${Math.abs(claimed - pick.modelMid).toFixed(1)})`,
      );
      severeCount++;
    }
  }

  // 2) "X-point edge" / "X.X edge" / "edge of X" — pick.edge is signed,
  //    prose typically uses absolute. Tolerance: ±0.8.
  const edgeAbs = Math.abs(pick.edge);
  const edgeDecimals = findDecimals(
    /\b(?:edge of|(\d{1,2}(?:\.\d)?)[\s-]?(?:point|pt)[\s-]edge)\b/gi,
  );
  // Also try "X.X-point edge" pattern:
  const edgeDecimals2 = findDecimals(
    /\b(\d{1,2}(?:\.\d)?)[\s-]?(?:point|pt)[\s-]edge\b/gi,
  );
  for (const claimed of [...edgeDecimals, ...edgeDecimals2]) {
    if (Math.abs(claimed - edgeAbs) > 0.8) {
      flagged.push(
        `"${claimed} edge" but actual |edge|=${edgeAbs.toFixed(1)} (off by ${Math.abs(claimed - edgeAbs).toFixed(1)})`,
      );
      severeCount++;
    }
  }

  // 3) "the X.X line" / "against X.X" / "X.X line" — pick.bookLine must
  //    appear. If a different decimal is presented as "the line", flag.
  //    Tolerance: ±0.5 (book lines move on half-points).
  const lineDecimals = findDecimals(
    /\b(?:the\s+)?(\d{1,3}(?:\.\d)?)\s+line\b/gi,
  );
  for (const claimed of lineDecimals) {
    if (Math.abs(claimed - pick.bookLine) > 0.5) {
      flagged.push(
        `"${claimed} line" but bookLine=${pick.bookLine.toFixed(1)} (off by ${Math.abs(claimed - pick.bookLine).toFixed(1)})`,
      );
      severeCount++;
    }
  }

  // 4) "range X-Y" or "(X.X-Y.Y)" — check against modelLow/modelHigh.
  //    Tolerance: ±1.5 each side (range computation has rounding +
  //    band asymmetry).
  const rangeRe = /\b(?:range\s+)?\(?(\d{1,3}(?:\.\d)?)\s*[-–]\s*(\d{1,3}(?:\.\d)?)\)?/g;
  let rm: RegExpExecArray | null;
  while ((rm = rangeRe.exec(prose)) !== null) {
    const lowClaim = parseFloat(rm[1]);
    const highClaim = parseFloat(rm[2]);
    if (!Number.isFinite(lowClaim) || !Number.isFinite(highClaim)) continue;
    if (highClaim - lowClaim < 4 || highClaim - lowClaim > 60) continue; // not a stat range
    const lowOff = Math.abs(lowClaim - pick.modelLow);
    const highOff = Math.abs(highClaim - pick.modelHigh);
    if (lowOff > 1.5 || highOff > 1.5) {
      flagged.push(
        `"range ${lowClaim}-${highClaim}" but model=[${pick.modelLow.toFixed(1)}, ${pick.modelHigh.toFixed(1)}] (low off ${lowOff.toFixed(1)}, high off ${highOff.toFixed(1)})`,
      );
      severeCount++;
      break; // one range claim per prose is enough
    }
  }

  // 5) Strength-tier claims: "strongest play" / "STRONG" / "highest-edge"
  //    require pick.strengthTier === "strong". A "lean" / "neutral" pick
  //    being called "strongest" is the SGA pattern.
  if (
    /\b(strongest play|highest[\s-]edge play|biggest edge tonight)\b/i.test(prose) &&
    pick.strengthTier !== "strong"
  ) {
    flagged.push(
      `Prose claims "strongest play" but pick.strengthTier="${pick.strengthTier}"`,
    );
    severeCount++;
  }
  if (/\bstrong\s+(?:under|over|edge|lean)\b/i.test(lower) && pick.strengthTier !== "strong") {
    flagged.push(
      `Prose says "strong ..." but pick.strengthTier="${pick.strengthTier}"`,
    );
    severeCount++;
  }

  return { flagged, severeCount };
}
