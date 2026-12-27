// Only compact schedule metadata is retained between batches. The scheduler
// never downloads every MatchupAnalysis just to decide whether work is due.
import type { Prisma, PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { forecastPublication } from "./analytics/publishForecast";
import { z } from "zod";
import {
  analyzeMatchup, isMatchupPreview, PLAYER_PROJECTION_VERSION,
  refreshSavedBookLines, type MatchupReport,
} from "./analytics/matchupAnalyzer";
import { ingestNbaInjuries, injuryTeamKey } from "./ingest/nbaInjuries";
import { fetchUnderdogNba, gameTagFor } from "./lines/sportsbookLines";
import { filterClosedPlayoffSeries } from "./playoffSeries";

const HOUR = 3_600_000;
export const scheduledGame = z.object({
  id: z.string(), tip: z.number().finite(),
  teams: z.tuple([z.string(), z.string()]),
  codes: z.tuple([z.string(), z.string()]),
  generatedAt: z.number().finite().nullable(),
  outdated: z.boolean().optional(),
  injuryKey: z.string().optional(),
  lineKey: z.string().optional(),
  pregamePass: z.number().int().min(0).max(2),
  scorePass: z.number().int().min(0).max(2),
});
export type ScheduledGame = z.infer<typeof scheduledGame>;

export function pregamePass(game: ScheduledGame, now: number) {
  const remaining = game.tip - now;
  if (remaining <= 0 || remaining > 3 * HOUR) return 0;
  return remaining <= HOUR / 2 ? 2 : 1;
}

// A 36h horizon lets the 14:15 Chicago batch include tomorrow's west
// coast games. Include recently tipped games for a bounded final check.
export async function readSlate(prisma: PrismaClient, previous: ScheduledGame[], now: number) {
  const rows = await prisma.game.findMany({
    where: {
      date: { gt: new Date(now - 4 * HOUR), lte: new Date(now + 36 * HOUR) },
      homeScore: null, awayScore: null,
    },
    orderBy: { date: "asc" },
    take: 45,
    select: {
      id: true, date: true, updatedAt: true, externalId: true, homeTeamId: true, awayTeamId: true,
      homeScore: true, awayScore: true,
      homeTeam: { select: { name: true, abbreviation: true } },
      awayTeam: { select: { name: true, abbreviation: true } },
      matchupAnalyses: { select: { generatedAt: true }, take: 1 },
    },
  });
  const games = await filterClosedPlayoffSeries(prisma, rows);
  // All players in a generated report share its version. Probe the first
  // one in Postgres and return only IDs, even for an empty/legacy report.
  const existing = games.filter(g => +g.date > now && g.matchupAnalyses.length);
  const compatible = existing.length ? await prisma.matchupAnalysis.findMany({
    where: {
      // Only require an explicit tip on a report predating a schedule edit.
      // This also works on a cold start with no previous worker checkpoint.
      OR: existing.map(g => g.updatedAt > g.matchupAnalyses[0].generatedAt
        ? { gameId: g.id, modelProjection: { path: ["issuedTip"], equals: g.date.toISOString() } }
        : { gameId: g.id }),
      playerProjections: { path: ["0", "projectionVersion"], equals: PLAYER_PROJECTION_VERSION },
    },
    select: { gameId: true },
  }) : [];
  const currentIds = new Set(compatible.map(row => row.gameId));
  return games.map((g): ScheduledGame => {
    const old = previous.find(p => p.id === g.id && p.tip === +g.date);
    return {
      pregamePass: 0, scorePass: 0, ...old,
      id: g.id, tip: +g.date,
      outdated: g.matchupAnalyses.length > 0 && !currentIds.has(g.id),
      generatedAt: g.matchupAnalyses.length ? +g.matchupAnalyses[0].generatedAt : null,
      teams: [injuryTeamKey(g.homeTeam.name), injuryTeamKey(g.awayTeam.name)],
      codes: [g.homeTeam.abbreviation, g.awayTeam.abbreviation],
    };
  });
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// One validated feed for all games due together. Only persist if an
// affected team's player statuses changed. A full batch also refreshes
// the timestamps of long-term absences, even with no new reports.
export async function refreshInjuries(games: ScheduledGame[], fullBatch: boolean) {
  const keys = new Map<string, string>();
  await ingestNbaInjuries({
    shouldPersist(statuses) {
      for (const game of games) {
        const key = fingerprint(game.teams.map(name => statuses.get(name)));
        if (game.injuryKey !== key) keys.set(game.id, key);
      }
      return fullBatch || keys.size > 0;
    },
  });
  return keys;
}

// Check the primary free feed once per tip group. Its own short cache
// supplies any subsequent repricing. Ignore download times when comparing.
export async function changedLines(games: ScheduledGame[]) {
  const keys = new Map<string, string>();
  const { lines, errors } = await fetchUnderdogNba();
  if (!lines.length && errors.length) throw new Error("Player line feed unavailable");
  for (const game of games) {
    const tag = gameTagFor(...game.codes);
    const offers = lines.filter(l =>
      l.eventStart && Math.abs(Date.parse(l.eventStart) - game.tip) < 60_000 &&
      (l.gameTag ? l.gameTag === tag : !!l.playerTeam && game.codes.includes(l.playerTeam)) &&
      !l.isAlternate && l.line != null && Date.parse(l.fetchedAt) < game.tip,
    ).map(l => [l.playerName, l.market, l.line, l.oddsAmerican]).sort();
    if (!offers.length) continue;
    const key = fingerprint(offers);
    if (game.lineKey !== key) keys.set(game.id, key);
  }
  return keys;
}

export function analysisFields(report: MatchupReport) {
  const json = (input: unknown) => input as Prisma.InputJsonValue;
  return {
    homeMismatchScore: report.homeMismatchScore,
    awayMismatchScore: report.awayMismatchScore,
    homeOffenseTendencies: json(report.homeTendencies.offense),
    awayOffenseTendencies: json(report.awayTendencies.offense),
    homeDefenseTendencies: json(report.homeTendencies.defense),
    awayDefenseTendencies: json(report.awayTendencies.defense),
    injuryAdjustedNotes: report.injuryAdjustedNotes ?? null,
    summary: report.summary,
    playerProjections: json(report.playerProjections),
    modelProjection: json(report.modelProjection),
  };
}

export async function refreshMatchup(
  prisma: PrismaClient, game: ScheduledGame, fullBatch: boolean,
  injuryKey: string | undefined, lineKey: string | undefined,
  review?: import("./analytics/modelReview").ModelReview["matchup"],
): Promise<boolean | undefined> {
  const now = Date.now();
  if (game.tip <= now) return false;
  const pass = pregamePass(game, now);
  // One preliminary forecast, then a game-day pass using fresh logs.
  // A stale early preview never forces a third full scan for a line move.
  const preview = isMatchupPreview(game.tip, now);
  const needsModel = game.generatedAt == null || game.outdated ||
    (!preview && isMatchupPreview(game.tip, game.generatedAt)) ||
    (injuryKey != null && (pass > 0 || (fullBatch && !preview)));
  if (!needsModel) {
    if (lineKey == null || pass === 0) return false;
    let issued: Date | undefined;
    const result = await refreshSavedBookLines(prisma, game.id, (generatedAt) => { issued = generatedAt; }, game.tip);
    if (!result || game.tip <= Date.now()) return false;
    // Repricing a saved forecast never advances the model clock. Use the
    // actual source row in case a request refreshed it since readSlate.
    if (issued) review?.(...game.codes, new Date(game.tip).toISOString(), undefined, result, issued.toISOString());
    game.lineKey = lineKey;
    return !!issued;
  }
  // A worker may have slept through a reschedule or an on-demand model
  // update. Do not race a more recent forecast or use a stale tip time.
  const current = await prisma.game.findUnique({
    where: { id: game.id },
    select: {
      date: true, homeScore: true, awayScore: true,
      matchupAnalyses: { take: 1, select: { generatedAt: true } },
    },
  });
  if (!current || +current.date !== game.tip || current.homeScore != null ||
      current.awayScore != null || game.tip <= Date.now()) return false;
  const previous = current.matchupAnalyses[0]?.generatedAt;
  if (previous && (game.generatedAt == null || +previous > game.generatedAt)) {
    game.generatedAt = +previous;
    return false;
  }
  const publication = forecastPublication(prisma, game.id, game.tip);
  const report = await analyzeMatchup(prisma, game.id, { preview, stage: publication.stage });
  if (Date.now() >= game.tip) return false;
  // Empty output before tip is an incomplete attempt, not a no-op.
  // Leave the prior forecast and input fingerprints untouched for retry.
  if (!report.playerProjections.length) return undefined;
  const generatedAt = new Date();
  const data = { ...analysisFields(report), generatedAt };
  // Use optimistic writes. A request completing while the analyzer runs
  // wins. Counts keep the large projection JSON out of the return path.
  const published = await publication.save(async tx => {
    const saved = previous
      ? await tx.matchupAnalysis.updateMany({
          where: { gameId: game.id, generatedAt: previous,
            game: { date: current.date, homeScore: null, awayScore: null } },
          data,
        })
      : await tx.matchupAnalysis.createMany({
          data: [{ gameId: game.id, ...data }], skipDuplicates: true,
        });
    return saved.count ? true : null;
  });
  if (!published) return false;
  review?.(...game.codes, new Date(game.tip).toISOString(), report.modelProjection, report.playerProjections, generatedAt.toISOString());
  game.outdated = false;
  game.generatedAt = +generatedAt;
  if (injuryKey != null) game.injuryKey = injuryKey;
  if (lineKey != null) game.lineKey = lineKey;
  return true;
}
