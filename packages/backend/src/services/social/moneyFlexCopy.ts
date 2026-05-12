// Generates a "proof-of-profit" post when yesterday's picks landed.
//
// Voice target: @PropsEdgeAI's "$75 in, $1,875 out, 6/6 picks hit" template.
// Receipts-first. No analysis, no model talk. The whole post is "we said
// these, they hit, here's the math." Acts as social proof for new
// followers and a brag-loop for existing ones.
//
// Eligibility (HARD gate): must have >= 2 picks emailed yesterday that
// landed (player's actual stat crossed the line in our direction). If
// fewer than 2 hits, returns null and the archetype rotation falls back
// to loud-capper. A money-flex post with 1/3 or 0/3 hits is anti-marketing
// — never fire it.
//
// Data path:
//   daily_picks (status="sent", emailed_at = yesterday)
//   JOIN player_game_logs (gameId, playerId) for the actual stat value
//   filter to picks where (side=over AND actual>line) OR (side=under AND actual<line)

import type { PrismaClient } from "@prisma/client";

const STAT_SHORT: Record<string, string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3pm",
  pra: "pra",
};

// Stat-to-PlayerGameLog-field mapping. PRA = points + rebounds + assists
// computed at query time. Other stats map 1:1 to a log field.
function statToLogField(stat: string): string | null {
  switch (stat.toLowerCase()) {
    case "points":
      return "points";
    case "rebounds":
      return "rebounds";
    case "assists":
      return "assists";
    case "threes":
      return "threes";
    case "pra":
      return "PRA"; // synthetic, computed in code
    default:
      return null;
  }
}

interface GradedHit {
  player: string;
  stat: string;
  side: "over" | "under";
  bookLine: number;
  actual: number;
}

export interface MoneyFlexPayload {
  hits: GradedHit[];
  totalGraded: number; // hits + misses (excludes DNPs / ungraded)
  // Bet size we assumed when bragging. $25 default — easy to swap.
  unitSize: number;
  // Estimated payout. We don't actually run plays so we synthesize from
  // typical PrizePicks 3-pick / 4-pick power-play multipliers.
  estimatedPayout: number;
}

// Tries to build a money-flex post for the given fire date. Returns null
// when fewer than 2 hits landed yesterday — the caller falls back to a
// different archetype in that case.
export async function tryGenerateMoneyFlex(
  prisma: PrismaClient,
  fireDate: Date,
  opts: { unitSize?: number } = {},
): Promise<{ text: string; payload: MoneyFlexPayload } | null> {
  // "Yesterday" in Central time, since the cron and email follow CT.
  const yYmd = ymdInCentral(addDays(fireDate, -1));
  const yStart = new Date(`${yYmd}T00:00:00-06:00`);
  const yEnd = new Date(`${yYmd}T23:59:59-06:00`);

  // Pull yesterday's sent picks. Excluding "skipped" / "failed" so we only
  // brag about plays we publicly committed to.
  let yesterdaysPicks: Array<{
    id: string;
    playerId: string;
    gameId: string;
    stat: string;
    bookLine: number;
    bookSide: string;
    player: { name: string };
  }> = [];
  try {
    const rows = await prisma.dailyPick.findMany({
      where: {
        emailedAt: { gte: yStart, lte: yEnd },
        status: "sent",
      },
      include: { player: { select: { firstName: true, lastName: true } } },
    });
    yesterdaysPicks = rows.map((r) => ({
      id: r.id,
      playerId: r.playerId,
      gameId: r.gameId,
      stat: r.stat,
      bookLine: r.bookLine,
      bookSide: r.bookSide,
      player: { name: `${r.player.firstName} ${r.player.lastName}` },
    }));
  } catch {
    // If the table is missing or the query errors, we have no history
    // to brag about — bail and let the caller fall back.
    return null;
  }
  if (yesterdaysPicks.length < 2) return null;

  const hits: GradedHit[] = [];
  let totalGraded = 0;

  for (const p of yesterdaysPicks) {
    const actual = await getActualStat(prisma, p.gameId, p.playerId, p.stat);
    if (actual === null) continue; // DNP, no log, ungradable
    totalGraded++;

    const side = (p.bookSide === "over" ? "over" : "under") as "over" | "under";
    const hit =
      (side === "over" && actual > p.bookLine) ||
      (side === "under" && actual < p.bookLine);
    if (hit) {
      hits.push({
        player: p.player.name,
        stat: p.stat,
        side,
        bookLine: p.bookLine,
        actual,
      });
    }
  }

  if (hits.length < 2) return null;

  const unitSize = opts.unitSize ?? 25;
  const payout = estimatePayout(unitSize, hits.length, totalGraded);

  const payload: MoneyFlexPayload = {
    hits,
    totalGraded,
    unitSize,
    estimatedPayout: payout,
  };
  return {
    text: renderFlexPost(payload),
    payload,
  };
}

// Pull the actual stat value from the player's game log. Returns null
// when the player DNP'd, the game isn't final, or no log exists.
async function getActualStat(
  prisma: PrismaClient,
  gameId: string,
  playerId: string,
  stat: string,
): Promise<number | null> {
  const field = statToLogField(stat);
  if (!field) return null;
  let log: { points: number; rebounds: number; assists: number; threesMade: number } | null = null;
  try {
    log = await prisma.playerGameLog.findFirst({
      where: { gameId, playerId },
      select: { points: true, rebounds: true, assists: true, threesMade: true },
    });
  } catch {
    return null;
  }
  if (!log) return null;
  if (field === "PRA") {
    return log.points + log.rebounds + log.assists;
  }
  if (field === "threes") return log.threesMade;
  const value = (log as unknown as Record<string, number | null>)[field];
  return typeof value === "number" ? value : null;
}

// PrizePicks-style payout estimate. We don't actually run plays so we
// synthesize using their standard power-play multipliers (3-pick 6x,
// 4-pick 10x, 5-pick 20x, 6-pick 35x). This is brag math — the operator
// can override the unit size if they want.
function estimatePayout(unitSize: number, hits: number, total: number): number {
  if (hits < 2 || total < 2) return unitSize;
  // Use the actual hits-to-total ratio. If 6/6 cleared, multiplier is
  // 35x; if 4/4, 10x; if 3/3, 6x; if 2/2 ~ 3x; if a 4-pick parlay went
  // 3/4 (one loss), 0 payout in PrizePicks power-play (insurance is a
  // diff product). We brag only on the all-hits ratio.
  if (hits === total) {
    const m = hits === 2 ? 3 : hits === 3 ? 6 : hits === 4 ? 10 : hits === 5 ? 20 : 35;
    return unitSize * m;
  }
  // Partial hit days — quote unit-style "1u per hit, won X" instead of
  // a parlay payout. Use 0.91 ROI per win, 1u loss per miss; net.
  const misses = total - hits;
  const winnings = hits * unitSize * 0.91;
  const losses = misses * unitSize;
  return Math.max(0, winnings - losses);
}

function renderFlexPost(p: MoneyFlexPayload): string {
  const lines: string[] = [];
  const isClean = p.hits.length === p.totalGraded;
  const dollarsIn = `$${p.unitSize.toFixed(0)}`;
  const dollarsOut = `$${p.estimatedPayout.toFixed(0)}`;

  // Hook: payout headline
  if (isClean) {
    lines.push(`${dollarsIn} in, ${dollarsOut} out, ${p.hits.length}/${p.totalGraded} cleared.`);
  } else {
    lines.push(`Yesterday: ${p.hits.length}/${p.totalGraded} hit. Net ${dollarsOut} on ${dollarsIn} units.`);
  }
  lines.push("");

  // Hit list, one per line, with the receipts
  for (const h of p.hits.slice(0, 4)) {
    const short = STAT_SHORT[h.stat.toLowerCase()] ?? h.stat.toLowerCase();
    const direction = h.side === "over" ? "o" : "u";
    lines.push(
      `${checkmark()} ${h.player} ${direction}${h.bookLine.toFixed(1)} ${short} (final: ${h.actual.toFixed(1)})`,
    );
  }
  lines.push("");

  // Closer — receipts-only, no CTA so the post doesn't trip X's paid-
  // partnership spam filter.
  lines.push(`Tonight's card drops at 2pm CT.`);

  let text = lines.join("\n");
  if (text.length > 278) text = text.slice(0, 277) + "…";
  return text;
}

// Plain text checkmark — emoji-free per the analytical-voice rules.
// Tried both "✓" U+2713 and "[W]" — the unicode mark renders crisply on
// X and Bluesky and stays under the no-emoji bar (it's a math symbol).
function checkmark(): string {
  return "✓";
}

function ymdInCentral(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + n);
  return out;
}
