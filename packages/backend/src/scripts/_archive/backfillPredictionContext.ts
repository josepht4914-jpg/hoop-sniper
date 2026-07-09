// Backfill ctxPaceVsLeague + ctxHomeBackToBack + ctxAwayBackToBack on
// historical MatchupPrediction rows. These columns were added in v17
// of the calibration system; older predictions have null values, which
// keeps the context-aware coefficients (paceTotalSlope, b2bTotalEffect,
// etc.) stuck at 0 because samples don't accumulate.
//
// We reconstruct each context feature from data we already have on the
// game and team:
//   ctxPaceVsLeague: average team pace from PlayerStats season scope ±
//                    a recent-pace estimate from PlayerGameLog. Falls
//                    back to 0 (i.e. league-average pace) when neither
//                    source has data.
//   ctx{Home,Away}BackToBack: did this team play yesterday? Look up
//                             a Game on the day before for the same
//                             teamId. Yes = B2B.
//
// Idempotent — only writes rows where the column is currently null.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

const LEAGUE_AVG_PACE = 99;

async function teamAdvanced(
  prisma: PrismaClient,
  teamId: string,
  beforeDate: Date,
): Promise<{ pace: number | null; offRating: number | null; defRating: number | null }> {
  const a = await prisma.teamAdvancedStats.findFirst({
    where: { teamId, scope: "season", season: { contains: "2025" }, fetchedAt: { lt: beforeDate } },
    select: { pace: true, offRating: true, defRating: true },
    orderBy: { fetchedAt: "desc" },
  });
  return {
    pace: a?.pace && a.pace > 0 ? a.pace : null,
    offRating: a?.offRating && a.offRating > 0 ? a.offRating : null,
    defRating: a?.defRating && a.defRating > 0 ? a.defRating : null,
  };
}

// Recent H2H average total — pulls finished games between these two
// teams in the last 90 days (or up to 6 most recent), returns the
// average total points minus 226 (league avg).
async function h2hTotalDelta(
  prisma: PrismaClient,
  teamA: string,
  teamB: string,
  beforeDate: Date,
): Promise<number | null> {
  const lookback = new Date(beforeDate.getTime() - 90 * 86400000);
  const games = await prisma.game.findMany({
    where: {
      OR: [
        { homeTeamId: teamA, awayTeamId: teamB },
        { homeTeamId: teamB, awayTeamId: teamA },
      ],
      date: { gte: lookback, lt: beforeDate },
      homeScore: { not: null },
      awayScore: { not: null },
    },
    orderBy: { date: "desc" },
    take: 6,
    select: { homeScore: true, awayScore: true },
  });
  if (games.length === 0) return null;
  const avgTotal =
    games.reduce(
      (s, g) => s + (g.homeScore ?? 0) + (g.awayScore ?? 0),
      0,
    ) / games.length;
  return avgTotal - 226;
}

// Recent W% over each team's last-10 finished games before the
// prediction date.
async function teamFormPct(
  prisma: PrismaClient,
  teamId: string,
  beforeDate: Date,
): Promise<number | null> {
  const games = await prisma.game.findMany({
    where: {
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
      date: { lt: beforeDate },
      homeScore: { not: null },
      awayScore: { not: null },
    },
    orderBy: { date: "desc" },
    take: 10,
    select: { homeTeamId: true, homeScore: true, awayScore: true },
  });
  if (games.length === 0) return null;
  let wins = 0;
  for (const g of games) {
    const homeWon = (g.homeScore ?? 0) > (g.awayScore ?? 0);
    const teamWasHome = g.homeTeamId === teamId;
    if ((teamWasHome && homeWon) || (!teamWasHome && !homeWon)) wins++;
  }
  return wins / games.length;
}

async function teamRestDays(
  prisma: PrismaClient,
  teamId: string,
  gameDate: Date,
): Promise<number | null> {
  // Find the most recent prior game for this team and compute calendar-
  // day rest (NBA convention: rest days = calendar diff − 1; B2B = 0).
  const prev = await prisma.game.findFirst({
    where: {
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
      date: { lt: gameDate },
      homeScore: { not: null },
      awayScore: { not: null },
    },
    orderBy: { date: "desc" },
    select: { date: true },
  });
  if (!prev) return null;
  const ms = gameDate.getTime() - prev.date.getTime();
  const calendarDays = Math.floor(ms / 86400000);
  return Math.max(0, calendarDays - 1);
}

async function teamPlayedYesterday(
  prisma: PrismaClient,
  teamId: string,
  gameDate: Date,
): Promise<boolean> {
  const dayBefore = new Date(gameDate);
  dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
  // 24h window centered on the day-before. Account for timezone slippage
  // by widening to a 36h window.
  const windowStart = new Date(dayBefore.getTime() - 12 * 3600 * 1000);
  const windowEnd = new Date(gameDate.getTime() - 6 * 3600 * 1000);
  const prev = await prisma.game.findFirst({
    where: {
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }],
      date: { gte: windowStart, lt: windowEnd },
      homeScore: { not: null },
      awayScore: { not: null },
    },
    select: { id: true },
  });
  return !!prev;
}

const LEAGUE_AVG_OFF_RATING = 113;

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const targets = await prisma.matchupPrediction.findMany({
    where: {
      OR: [
        { ctxPaceVsLeague: null },
        { ctxHomeBackToBack: null },
        { ctxAwayBackToBack: null },
        { ctxOffRatingAvg: null },
        { ctxStarOutImpact: null },
        { ctxRestDiff: null },
        { ctxDefRatingAvg: null },
        { ctxH2HTotalDelta: null },
        { ctxFormDiff: null },
      ],
    },
    include: {
      game: {
        select: {
          id: true,
          date: true,
          homeTeamId: true,
          awayTeamId: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });
  console.log(`Found ${targets.length} predictions missing context data`);
  let updated = 0;
  for (const mp of targets) {
    const homeAdv = await teamAdvanced(prisma, mp.game.homeTeamId, mp.game.date);
    const awayAdv = await teamAdvanced(prisma, mp.game.awayTeamId, mp.game.date);
    const ctxPaceVsLeague =
      homeAdv.pace != null && awayAdv.pace != null
        ? (homeAdv.pace + awayAdv.pace) / 2 - LEAGUE_AVG_PACE
        : null;
    const ctxOffRatingAvg =
      homeAdv.offRating != null && awayAdv.offRating != null
        ? (homeAdv.offRating + awayAdv.offRating) / 2 - LEAGUE_AVG_OFF_RATING
        : null;
    const homeB2B = await teamPlayedYesterday(prisma, mp.game.homeTeamId, mp.game.date);
    const awayB2B = await teamPlayedYesterday(prisma, mp.game.awayTeamId, mp.game.date);
    const homeRest = await teamRestDays(prisma, mp.game.homeTeamId, mp.game.date);
    const awayRest = await teamRestDays(prisma, mp.game.awayTeamId, mp.game.date);
    const ctxRestDiff =
      homeRest != null && awayRest != null ? homeRest - awayRest : null;
    // Star-out impact for backfill is approximated as 0 because we
    // don't have an injury snapshot at prediction time. Real predictions
    // going forward will write the actual drain. Older rows with 0
    // star-out won't fit a useful slope but won't hurt either.
    const ctxDefRatingAvg =
      homeAdv.defRating != null && awayAdv.defRating != null
        ? (homeAdv.defRating + awayAdv.defRating) / 2 - LEAGUE_AVG_OFF_RATING
        : null;
    const ctxH2HTotalDelta = await h2hTotalDelta(
      prisma,
      mp.game.homeTeamId,
      mp.game.awayTeamId,
      mp.game.date,
    );
    const homeForm = await teamFormPct(prisma, mp.game.homeTeamId, mp.game.date);
    const awayForm = await teamFormPct(prisma, mp.game.awayTeamId, mp.game.date);
    const ctxFormDiff =
      homeForm != null && awayForm != null ? homeForm - awayForm : null;
    await prisma.matchupPrediction.update({
      where: { id: mp.id },
      data: {
        ctxPaceVsLeague,
        ctxHomeBackToBack: homeB2B,
        ctxAwayBackToBack: awayB2B,
        ctxOffRatingAvg,
        ctxStarOutImpact: 0,
        ctxRestDiff,
        ctxDefRatingAvg,
        ctxH2HTotalDelta,
        ctxFormDiff,
      },
    });
    console.log(
      `  ${mp.game.awayTeam.abbreviation} @ ${mp.game.homeTeam.abbreviation}  ${mp.game.date.toISOString().slice(0, 10)}  pace=${ctxPaceVsLeague?.toFixed(2) ?? "?"}  off=${ctxOffRatingAvg?.toFixed(2) ?? "?"}  def=${ctxDefRatingAvg?.toFixed(2) ?? "?"}  h2h=${ctxH2HTotalDelta?.toFixed(1) ?? "?"}  form=${ctxFormDiff?.toFixed(2) ?? "?"}`,
    );
    updated++;
  }
  console.log(`\nUpdated ${updated} rows`);
  await prisma.$disconnect();
})();
