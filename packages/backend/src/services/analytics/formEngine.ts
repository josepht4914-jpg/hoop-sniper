// DB-backed recent-form engine. Pulls recent games for a team, decorates with opponent ELO
// and injury notes, runs computeFormStats, then asks Claude (Opus 4.7) for a written summary.
// Falls back to a rule-based template if no Claude API key is configured.

import { PrismaClient } from "@prisma/client";
import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import {
  computeFormStats,
  DEFAULT_FORM_CONFIG,
  FormConfig,
  FormGameInput,
  FormStats,
  templateFormSummary,
} from "./form";

const FORM_SYSTEM_PROMPT = `You are a concise NBA analyst writing one-paragraph form summaries for sports-prediction-market traders.
Output rules:
- 2-4 sentences max. No bullet points, no headings.
- Mention the win-loss split, opponent quality (use "bottom-tier", "mid-tier", "top-tier" if relevant), scoring margin trend, and any injury context provided.
- If the weighted trend diverges from the raw record, call that out explicitly ("but recent games show...").
- Never fabricate stats. Only reference numbers present in the JSON payload.
- Do not give a buy/sell recommendation — the downstream signal engine handles that.`;

export interface FormSummaryResult {
  teamId: string;
  teamName: string;
  asOfDate: Date;
  stats: FormStats;
  injuryNotes: string[];
  summary: string;
  generatedBy: "claude" | "template";
  model?: string;
}

export interface RunFormOptions {
  config?: FormConfig;
  useClaude?: boolean; // default: true if key present
  asOf?: Date; // pretend "today" is this date (useful for backfill/tests)
}

export async function buildTeamFormSummary(
  prisma: PrismaClient,
  teamId: string,
  opts: RunFormOptions = {},
): Promise<FormSummaryResult> {
  const config = opts.config ?? DEFAULT_FORM_CONFIG;
  const asOf = opts.asOf ?? new Date();

  const team = await prisma.team.findUnique({ where: { id: teamId } });
  if (!team) throw new Error(`team ${teamId} not found`);

  const games = await prisma.game.findMany({
    where: {
      AND: [
        { OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }] },
        { homeScore: { not: null } },
        { awayScore: { not: null } },
        { date: { lte: asOf } },
      ],
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: config.windowSize,
    select: {
      id: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
  });

  const oppIds = games.map((g) => (g.homeTeamId === teamId ? g.awayTeamId : g.homeTeamId));
  const oppRatings = await prisma.eloRating.findMany({
    where: { teamId: { in: oppIds } },
    select: { teamId: true, rating: true },
  });
  const ratingMap = new Map(oppRatings.map((r) => [r.teamId, r.rating]));

  const inputs: FormGameInput[] = games.map((g) => {
    const isHome = g.homeTeamId === teamId;
    const oppId = isHome ? g.awayTeamId : g.homeTeamId;
    return {
      gameId: g.id,
      date: g.date,
      opponentTeamId: oppId,
      opponentRating: ratingMap.get(oppId) ?? 1500,
      teamScore: isHome ? g.homeScore! : g.awayScore!,
      opponentScore: isHome ? g.awayScore! : g.homeScore!,
      isHome,
    };
  });

  const stats = computeFormStats(inputs, config);

  // Pull key injury notes (last 7 days, players on this team, status != healthy)
  const since = new Date(asOf);
  since.setDate(since.getDate() - 7);
  const injuries = await prisma.injuryReport.findMany({
    where: {
      reportedAt: { gte: since, lte: asOf },
      player: { teamId },
      status: { in: ["out", "doubtful", "questionable", "day_to_day"] },
    },
    orderBy: { reportedAt: "desc" },
    take: 5,
    include: { player: { select: { firstName: true, lastName: true } } },
  });
  const injuryNotes = injuries.map(
    (i) => `${i.player.firstName} ${i.player.lastName} ${i.status}${i.note ? ` (${i.note})` : ""}`,
  );

  const useClaude = opts.useClaude ?? hasClaudeApiKey();
  let summary: string;
  let generatedBy: "claude" | "template" = "template";
  let model: string | undefined;
  if (useClaude && hasClaudeApiKey() && stats.gamesConsidered > 0) {
    try {
      const payload = {
        team: team.name,
        asOfDate: asOf.toISOString().slice(0, 10),
        stats: {
          record: `${stats.wins}-${stats.losses} in last ${stats.gamesConsidered}`,
          rawWinPct: round(stats.rawWinPct),
          weightedWinPct: round(stats.weightedWinPct),
          avgMargin: round(stats.avgMargin),
          weightedAvgMargin: round(stats.weightedAvgMargin),
          avgOpponentRating: Math.round(stats.avgOpponentRating),
          bottomTierShareOfWins: round(stats.bottomTierOpponentShare),
          topTierShareOfWins: round(stats.topTierOpponentShare),
          tags: stats.tags,
        },
        injuryNotes,
      };
      const res = await claudeMessage(
        `Write the form summary for this NBA team. Data:\n\n${JSON.stringify(payload, null, 2)}`,
        { system: FORM_SYSTEM_PROMPT, cacheSystem: true, maxTokens: 300 },
      );
      summary = res.text.trim();
      generatedBy = "claude";
      model = res.model;
    } catch (err) {
      summary = templateFormSummary(team.name, stats, injuryNotes);
    }
  } else {
    summary = templateFormSummary(team.name, stats, injuryNotes);
  }

  return {
    teamId: team.id,
    teamName: team.name,
    asOfDate: asOf,
    stats,
    injuryNotes,
    summary,
    generatedBy,
    model,
  };
}

export async function persistFormSummary(
  prisma: PrismaClient,
  result: FormSummaryResult,
): Promise<void> {
  const asOfDay = new Date(result.asOfDate);
  asOfDay.setUTCHours(0, 0, 0, 0);
  await prisma.formSummary.upsert({
    where: { teamId_asOfDate: { teamId: result.teamId, asOfDate: asOfDay } },
    create: {
      teamId: result.teamId,
      asOfDate: asOfDay,
      gamesConsidered: result.stats.gamesConsidered,
      wins: result.stats.wins,
      losses: result.stats.losses,
      weightedWinPct: result.stats.weightedWinPct,
      avgMargin: result.stats.avgMargin,
      avgOpponentElo: result.stats.avgOpponentRating,
      summary: result.summary,
      contextNotes: result.injuryNotes.join("\n"),
    },
    update: {
      gamesConsidered: result.stats.gamesConsidered,
      wins: result.stats.wins,
      losses: result.stats.losses,
      weightedWinPct: result.stats.weightedWinPct,
      avgMargin: result.stats.avgMargin,
      avgOpponentElo: result.stats.avgOpponentRating,
      summary: result.summary,
      contextNotes: result.injuryNotes.join("\n"),
    },
  });
}

function round(n: number, digits = 3): number {
  const m = Math.pow(10, digits);
  return Math.round(n * m) / m;
}
