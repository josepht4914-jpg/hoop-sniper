// Expandable projection analysis. When providers are offline or contradict
// the pick, return a deterministic summary computed from the same data.

import prisma from "../../db";
import { claudeMessage, hasClaudeApiKey } from "./claude";
import { geminiMessage, hasGeminiApiKey } from "./gemini";
import type { SelectedPick } from "./pickTypes";

const SYSTEM_PROMPT = `Write a concise NBA player projection analysis in 2 to 4 plain-text paragraphs. Use only the supplied evidence. Start with the player, stat, line and projection. Explain the most relevant factors and one limitation. Describe the projection as an estimate, never as advice or a guarantee.
Use exact supplied numbers for the projection, range, edge, and line. A value equal to the line is a push. Distinguish over from under counts. Mention samples below four games as small. Omit absent metrics. Never invent a split, cause of missed minutes, ranking, or confidence level. Do not claim a best pick or a strongest edge. Avoid headings, lists and filler.`;

export async function generateLongFormAnalysis(pick: SelectedPick): Promise<{
  text: string;
  provider: "gemini" | "claude" | "template";
}> {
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
  const overCount = recentGames.filter((g) => g.value > pick.bookLine).length;
  const last10Avg =
    recentGames.length > 0
      ? recentGames.reduce((s, g) => s + g.value, 0) / recentGames.length
      : null;

  // Pull richer narrative metrics from the player's PlayerGameLog rows.
  // These don't affect the model output but give Claude concrete numbers
  // to cite — the kind that pro cappers always include (per-36 baseline,
  // FG/FT shooting splits, hit rate over the actual line).
  if (!hasGeminiApiKey() && !hasClaudeApiKey()) {
    return { text: templateAnalysis(pick, last10Avg, overCount), provider: "template" };
  }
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
      overCount,
      underCount: recentGames.filter(g => g.value < pick.bookLine).length,
      pushes: recentGames.filter(g => g.value === pick.bookLine).length,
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
    const ok = modelRes.severeCount === 0 && seasonRes.flagged.length === 0;
    return { ok, flagged: allFlags };
  };

  if (hasGeminiApiKey() && Date.now() < +pick.gameDate) {
    try {
      const res = await geminiMessage(userPrompt, {
        system: SYSTEM_PROMPT,
        maxTokens: 800,
        temperature: 0.4,
      });
      const cleaned = cleanProse(res.text);
      if (cleaned.length > 0) {
        const { ok } = validate("gemini", cleaned);
        if (ok) return { text: cleaned, provider: "gemini" };
        // eslint-disable-next-line no-console
        console.warn("[longform] Gemini prose REJECTED (unsupported numerical claim) — trying Claude");
      } else {
        // eslint-disable-next-line no-console
        console.warn("[longform] Gemini returned empty — trying Claude/template");
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[longform] Gemini call failed:", (err as Error).message);
    }
  }

  if (hasClaudeApiKey() && Date.now() < +pick.gameDate) {
    try {
      const res = await claudeMessage(userPrompt, {
        model: "claude-haiku-4-5-20251001",
        system: SYSTEM_PROMPT,
        cacheSystem: true,
        maxTokens: 800,
        temperature: 0.4,
      });
      const cleaned = cleanProse(res.text);
      if (cleaned.length > 0) {
        const { ok } = validate("claude", cleaned);
        if (ok) return { text: cleaned, provider: "claude" };
        // eslint-disable-next-line no-console
        console.warn("[longform] Claude prose REJECTED (unsupported numerical claim) — falling to template");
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
  return { text: templateAnalysis(pick, last10Avg, overCount), provider: "template" };
}

function templateAnalysis(
  pick: SelectedPick,
  last10Avg: number | null,
  overCount: number,
): string {
  const lines: string[] = [];

  lines.push(
    `${pick.player.name} · ${pick.matchup}. The model projects ${pick.modelMid.toFixed(1)} ${pick.statLabel} (range ${pick.modelLow.toFixed(1)}–${pick.modelHigh.toFixed(1)}) against a line of ${pick.bookLine} at ${pick.bookSource}.`,
  );
  if (last10Avg != null) {
    const games = pick.recentGames.slice(0, 10);
    const under = games.filter(g => g.value < pick.bookLine).length;
    const pushes = games.length - overCount - under;
    lines.push(
      `Across ${games.length} recent games, the average was ${last10Avg.toFixed(1)} ${pick.statLabel}. ${overCount} finished above this line, ${under} below and ${pushes} exactly on it.`,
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

  return lines.join("\n\n");
}

// Pulls richer per-game metrics from PlayerGameLog: minutes per recent game,
// shooting %s last-10 (FG/FT), per-36 stat normalization, and exact hit-rate
// over the current book line. These never affect the model output (low/mid/
// high) — they're purely for Claude's prose so it sounds like a pro capper.
async function fetchNarrativeMetrics(pick: SelectedPick): Promise<{
  recentWithMinutes: Array<{ value: number; minutes: number }>;
  hitRate: { over: number; under: number; pushes: number; total: number } | null;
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
  const cutoff = new Date(Math.min(Date.now(), pick.gameDate.getTime()));
  const since = new Date(+cutoff - 75 * 86_400_000);
  const logs = await prisma.playerGameLog.findMany({
    where: {
      playerId: pick.player.id,
      minutes: { gt: 0 },
      game: { date: { gte: since, lt: cutoff }, homeScore: { not: null }, awayScore: { not: null } },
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
  // Never describe an older season as the current one when the new feed is empty.
  const start = pick.gameDate.getUTCFullYear() - (pick.gameDate.getUTCMonth() < 9 ? 1 : 0);
  const season = `${start}-${String(start + 1).slice(-2)}`;
  const seasonRow = await prisma.playerStats.findFirst({
    where: { playerId: pick.player.id, scope: "season", season, fetchedAt: { lt: cutoff } },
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
  const over = logs.filter(l => valueOf(l) > pick.bookLine).length;
  const under = logs.filter(l => valueOf(l) < pick.bookLine).length;
  const hitRate = { over, under, pushes: logs.length - over - under, total: logs.length };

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
  const sentences = prose.split(/(?<=[.!?])\s+/);
  if (expectedSeasonAvg == null || !Number.isFinite(expectedSeasonAvg)) {
    // No season evidence. Still permit e.g. a numerical recent-game average.
    const season = /\bseason(?:[\s-]+long)?\b/i;
    const average = /\b(?:averag(?:e[sd]?|ing)|avg|pace|per game|ppg|rpg|apg)\b/i;
    return { flagged: sentences.filter(s => /\d/.test(s) && season.test(s) && average.test(s))
      .map(s => "No season average available for " + s.trim().slice(0, 200)) };
  }
  const flagged: string[] = [];
  // Match phrases like "season average of 26.8", "season-long 26.8",
  // "season pace of 26.8", "his season 26.8", etc. Decimal-only.
  const claims = [
    /\bseason(?:[\s-]long)?[\s-]+(?:average|avg|pace|ppg|rpg|apg)\b[^\d.]{0,30}(\d{1,3}(?:\.\d+)?)\b/i,
    /\b(?:averag(?:es?|ed|ing)|posting)\s+(\d{1,3}(?:\.\d+)?)\b[^.]{0,45}\bseason\b/i,
    /\b(\d{1,3}(?:\.\d+)?)\s+(?:ppg|rpg|apg|points per game|pra)\b[^.]{0,38}\bseason\b/i,
    /\bseason\b[^.]{0,30}?\b(\d{1,3}\.\d+)\b/i,
  ];
  const tolerance = Math.max(1.5, expectedSeasonAvg * 0.10);
  for (const sentence of sentences) {
    for (const pattern of claims) {
      const number = pattern.exec(sentence)?.[1];
      if (number && Math.abs(Number(number) - expectedSeasonAvg) > tolerance) {
        flagged.push("Unsupported season average " + number + " in " + sentence.trim().slice(0, 200));
        break;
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
  const edgeDecimals = findDecimals(/\bedge of (\d{1,2}(?:\.\d+)?)\b/gi);
  const edgeDecimals2 = findDecimals(/\b(\d{1,2}(?:\.\d+)?)(?:[\s-]?(?:point|pt))?[\s-]edge\b/gi);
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

  // A single prop has no slate-wide ranking data.
  if (/\b(strongest play|highest[\s-]edge play|biggest edge tonight)\b/i.test(prose)) {
    flagged.push("Unsupported slate-wide ranking");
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
