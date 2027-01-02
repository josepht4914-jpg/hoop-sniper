// DB-backed recent-form engine. Pulls recent games for a team, decorates with opponent ELO
// and injury notes, runs computeFormStats, then asks Claude (Opus 4.7) for a written summary.
// Falls back to a rule-based template if no Claude API key is configured.

import { PrismaClient } from "@prisma/client";
import { claudeMessage, hasClaudeApiKey } from "../ai/claude";
import { priorFinals } from "./scoreEligibility";
import { isEloFinal } from "./eloEngine";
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
  const asOf = new Date(Math.min(+(opts.asOf ?? new Date()), Date.now()));

  const team = await prisma.team.findUnique({ where: { id: teamId }, select: { id:true, name:true } });
  if (!team) throw new Error(`team ${teamId} not found`);

  const recent = await prisma.game.findMany({
    where: {
      AND: [
        { OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }] },
        { homeScore: { gte: 50 } },
        { awayScore: { gte: 50 } },
        priorFinals(asOf),
        { NOT: ["nbagame_001","nbagame_003","nba_001","nba_003","001","003"]
          .map(startsWith => ({ externalId: { startsWith } })) },
      ],
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: config.windowSize + 1,
    select: {
      id: true,
      externalId: true,
      date: true,
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
    },
  });

  const games = recent.filter(isEloFinal).slice(0, config.windowSize);
  // Opponent strength must come from the pregame row for THIS meeting.
  // Today's rating already includes the result plus every later game.
  const oppRatings = games.length ? await prisma.eloHistory.findMany({
    where: { teamId, gameId: { in: games.map(g => g.id) } },
    select: { gameId: true, opponentRating: true },
  }) : [];
  const ratingMap = new Map(oppRatings.map(r => [r.gameId, r.opponentRating]));

  const inputs: FormGameInput[] = games.map((g) => {
    const isHome = g.homeTeamId === teamId;
    const oppId = isHome ? g.awayTeamId : g.homeTeamId;
    return {
      gameId: g.id,
      date: g.date,
      opponentTeamId: oppId,
      opponentRating: ratingMap.get(g.id) ?? 1500,
      teamScore: isHome ? g.homeScore! : g.awayScore!,
      opponentScore: isHome ? g.awayScore! : g.homeScore!,
      isHome,
    };
  });

  const stats = computeFormStats(inputs, config);

  // Choose the latest report first, including a clearance. Filtering
  // to injuries first resurrects stale statuses and repeats names.
  const since = new Date(+asOf - 7 * 86_400_000);
  const roster = await prisma.player.findMany({
    where: { teamId },
    select: {
      firstName: true, lastName: true,
      injuryReports: {
        where: { reportedAt: { gte: since, lte: asOf } },
        orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        take: 1,
        select: { status: true, note: true, reportedAt: true },
      },
    },
  });
  const injuryNotes = roster.flatMap(({ firstName, lastName, injuryReports: [latest] }) =>
    latest && ["out", "doubtful", "questionable", "day_to_day"].includes(latest.status)
      ? [{ ...latest, firstName, lastName }] : [])
    .sort((a, b) => +b.reportedAt - +a.reportedAt).slice(0, 5)
    .map(i => `${i.firstName} ${i.lastName} ${i.status}${i.note ? ` (${i.note})` : ""}`);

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
      generatedAt: new Date(),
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
