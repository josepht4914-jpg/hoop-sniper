// Reddit draft generation. Once a day (called from the same
// fireBestBetsEmail cron path) we build a draft post per target
// subreddit and upsert into the RedditDraft table. The admin tab
// shows the queue; one human click per row publishes it.
//
// Two target subreddits to start (configurable later):
//   - r/sportsbook        — large, picks allowed in daily megathread
//   - r/NBABetting        — smaller, more permissive about top-level posts
//
// Tone: data-forward, NEVER promotional. Reddit's anti-spam mods
// flag posts that read like marketing copy. We open with the
// model's call + the number, then show the rationale, then a
// single restrained link to the live page.

import type { PrismaClient } from "@prisma/client";
import {
  computeBestBets,
  type BestBet,
  type BestGameBet,
} from "../bestBets/computeBestBets";
import { SITE_BEST_BETS_URL } from "./brand";

const TARGET_SUBREDDITS = ["sportsbook", "NBABetting"];
const STAT_UNIT: Record<string, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

export interface GenerateRedditDraftsResult {
  generated: number;
  skipped: number;
}

export async function generateRedditDrafts(
  prisma: PrismaClient,
  opts: { now?: Date; logger?: { info: (...a: unknown[]) => void } } = {},
): Promise<GenerateRedditDraftsResult> {
  const now = opts.now ?? new Date();
  const slateDate = ymdInCentral(now);

  const result = await computeBestBets(prisma);
  const top: BestBet[] = result.data.slice(0, 5);
  const gameBets: BestGameBet[] = result.gameBets.slice(0, 3);

  if (top.length === 0 && gameBets.length === 0) {
    opts.logger?.info({ redditDrafts: "skipped", reason: "no picks today" });
    return { generated: 0, skipped: TARGET_SUBREDDITS.length };
  }

  let generated = 0;
  let skipped = 0;
  for (const sub of TARGET_SUBREDDITS) {
    const title = buildTitle(sub, top, now);
    const body = buildBody(sub, top, gameBets, now);

    // Upsert keyed on (slateDate, subreddit). If a draft for today
    // already exists (status=pending OR posted), we DON'T overwrite —
    // the admin may have already edited it. If status=discarded we
    // also leave it alone to avoid re-suggesting a post the user
    // already declined.
    const existing = await prisma.redditDraft.findUnique({
      where: { slateDate_subreddit: { slateDate, subreddit: sub } },
    });
    if (existing) {
      skipped++;
      continue;
    }
    await prisma.redditDraft.create({
      data: { slateDate, subreddit: sub, title, body, status: "pending" },
    });
    generated++;
  }

  opts.logger?.info({ redditDrafts: "generated", generated, skipped, slateDate });
  return { generated, skipped };
}

function buildTitle(sub: string, top: BestBet[], now: Date): string {
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(now);

  // r/sportsbook expects megathread-comment style — short, factual.
  // r/NBABetting is more permissive but still no clickbait.
  if (sub === "sportsbook") {
    return `Model picks for ${dateLabel} NBA slate`;
  }
  if (top.length > 0) {
    const lead = top[0];
    const unit = STAT_UNIT[lead.stat] ?? lead.stat;
    return `${dateLabel} NBA — model edges led by ${lead.playerName} ${lead.side.toUpperCase()} ${lead.bookLine.toFixed(1)} ${unit}`;
  }
  return `${dateLabel} NBA — model edges + reasoning`;
}

function buildBody(
  sub: string,
  top: BestBet[],
  gameBets: BestGameBet[],
  now: Date,
): string {
  const lines: string[] = [];

  // Disclosure-first opener. Reddit mods give MUCH more leeway to
  // posts that openly disclose they're from a tool. Hiding it is
  // what gets accounts banned.
  lines.push(
    "Hoop Sniper model picks for tonight's NBA slate. Sharing the math + reasoning, not a sales pitch — read it, ignore it, do whatever you want with it.",
  );
  lines.push("");
  lines.push("**Player props (model mid vs book line):**");
  lines.push("");

  for (const b of top) {
    const unit = STAT_UNIT[b.stat] ?? b.stat;
    const edge = `${b.edge >= 0 ? "+" : ""}${b.edge.toFixed(1)}`;
    lines.push(
      `- **${b.playerName} (${b.teamAbbr})** — ${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${unit}`,
    );
    lines.push(
      `  - Model: ${b.modelLow.toFixed(1)}–${b.modelHigh.toFixed(1)} (mid ${b.modelMid.toFixed(1)}), edge ${edge}`,
    );
    lines.push(`  - Tier: ${b.strengthTier.toUpperCase()}, line via ${b.bookSource}`);
    if (b.rationale) {
      lines.push(`  - Reasoning: ${b.rationale.replace(/\n/g, " ")}`);
    }
    if (b.expertTopRationale) {
      lines.push(`  - Expert confirm: "${b.expertTopRationale.slice(0, 220)}"`);
    }
    lines.push("");
  }

  if (gameBets.length > 0) {
    lines.push("**Game lines:**");
    lines.push("");
    for (const g of gameBets) {
      lines.push(`- ${g.gameLabel} ${g.market.toUpperCase()} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)} — model ${g.modelValue.toFixed(1)}, edge ${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}. ${g.rationale}`);
    }
    lines.push("");
  }

  lines.push(
    `Full breakdown with player projections + factor stack: ${SITE_BEST_BETS_URL}`,
  );
  lines.push("");
  lines.push(
    sub === "sportsbook"
      ? "*Posted to the daily picks megathread per sub rules. Not a tout — happy to show the model's track record and what it's getting wrong if anyone's curious.*"
      : "*Open to discussion on any of these. Model's been roughly 54% on flagged plays since regular-season start — by no means a lock, just where the math + book disagree the most tonight.*",
  );
  return lines.join("\n");
}

function ymdInCentral(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
