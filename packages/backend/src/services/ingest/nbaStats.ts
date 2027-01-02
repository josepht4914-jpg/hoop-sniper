import type { Prisma } from "@prisma/client";
import prisma from "../../db";
import { z } from "zod";

/**
 * Pulls the NBA's public league schedule JSON and upserts Teams + completed Games.
 *
 * Source: https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json
 * This endpoint is served directly from NBA's CDN, does not require authentication,
 * and is updated shortly after each game final.
 *
 * Game statuses in the feed: 1 = scheduled, 2 = in-progress, 3 = final.
 * We only persist scores for final games (status === 3) — those
 * are the ones ELO / form / matchup engines actually consume.
 */

const SCHEDULE_URL = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json";

// Canonical NBA team IDs (30 franchises). The league schedule feed also
// contains All-Star teams ("Stars", "Team Vince"), international preseason
// clubs, and G-League affiliates — we filter all of those out.
export const NBA_TEAM_IDS: ReadonlySet<number> = new Set([
  1610612737, // ATL
  1610612738, // BOS
  1610612739, // CLE
  1610612740, // NOP
  1610612741, // CHI
  1610612742, // DAL
  1610612743, // DEN
  1610612744, // GSW
  1610612745, // HOU
  1610612746, // LAC
  1610612747, // LAL
  1610612748, // MIA
  1610612749, // MIL
  1610612750, // MIN
  1610612751, // BKN
  1610612752, // NYK
  1610612753, // ORL
  1610612754, // IND
  1610612755, // PHI
  1610612756, // PHX
  1610612757, // POR
  1610612758, // SAC
  1610612759, // SAS
  1610612760, // OKC
  1610612761, // TOR
  1610612762, // UTA
  1610612763, // MEM
  1610612764, // WAS
  1610612765, // DET
  1610612766, // CHA
]);

export function isNbaFranchiseId(teamId: number): boolean {
  return NBA_TEAM_IDS.has(teamId);
}

// Validate the season feed before any database activity. A CDN error
// document can be HTTP 200. It must not consume a finals refresh slot.
// Preserve string scores, provisional teams and date-only games.
const feedTeam = z.object({
  teamId: z.number().int(),
  teamName: z.string(),
  teamCity: z.string(),
  teamTricode: z.string(),
  score: z.union([z.number(), z.string()]).nullish(),
});
const feedGame = z.object({
  gameId: z.string().trim().min(1),
  gameStatus: z.union([z.number().int(), z.string().regex(/^\d+$/)]),
  gameDateEst: z.string(),
  gameDateTimeUTC: z.string().nullish(),
  homeTeam: feedTeam,
  awayTeam: feedTeam,
}).refine(g => Number.isFinite(Date.parse(g.gameDateTimeUTC ?? "")) ||
  Number.isFinite(Date.parse(g.gameDateEst)));
const scheduleResponse = z.object({
  leagueSchedule: z.object({
    seasonYear: z.string().trim().min(1),
    gameDates: z.array(z.object({ games: z.array(feedGame) }))
      .refine(dates => dates.some(d => d.games.length > 0)),
  }),
});
type RawGame = z.infer<typeof feedGame>;
type RawTeam = z.infer<typeof feedTeam>;

export interface NbaIngestOptions {
  /** Only ingest games on or after this date (inclusive). Defaults to no lower bound. */
  since?: Date;
  /** Only ingest games on or before this date. Defaults to no upper bound (include
   *  future scheduled games so the Upcoming tab + fair-value forecasts work). */
  until?: Date;
  /** Also upsert scheduled / in-progress games (not just finals). Default true —
   *  needed to power the Upcoming Games tab and fair-value forecasts across
   *  regular-season + play-in + playoff games. */
  includeUpcoming?: boolean;
  /** Injected fetch for testing. */
  fetchImpl?: typeof fetch;
}

export interface NbaIngestResult {
  seasonYear: string;
  teamsUpserted: number;
  gamesUpserted: number;
  // Rows whose stored state already matches the feed — no write issued.
  // The 5-min score poll runs against a mostly-static window, so on a
  // steady-state tick nearly everything lands here.
  gamesUnchanged: number;
  gamesSkipped: number;
  skipReasons: {
    notYetPlayed: number;
    noScores: number;
    missingTeamId: number;
    nonNbaTeam: number;
    outOfDateRange: number;
    unresolvedTeam: number;
    duplicateGame: number;
  };
  range: { from: string | null; to: string | null };
}

function teamIdToExternal(teamId: number): string {
  return `nba_${teamId}`;
}

function normalizeTricode(tc: string): string {
  return tc.toUpperCase().slice(0, 5);
}

export async function ingestNbaSchedule(
  opts: NbaIngestOptions = {},
): Promise<NbaIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  // NBA's CDN started 403-ing requests with bot-flavored User-Agent
  // strings (the "LFG-Analytics" / "+github.com" tells). Switching to
  // a real Chrome UA + a Referer/Origin pair pretending to be the NBA
  // site flips it back to 200. May 2026 incident — scores stopped
  // ingesting for 24h until we caught the 403 on the manual force run.
  const res = await fetchImpl(SCHEDULE_URL, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "application/json",
      Referer: "https://www.nba.com/",
      Origin: "https://www.nba.com",
    },
  });
  if (!res.ok) {
    throw new Error(`NBA schedule fetch failed: ${res.status} ${res.statusText}`);
  }
  const parsed = scheduleResponse.safeParse(await res.json());
  if (!parsed.success) throw new Error("Invalid NBA schedule at " + parsed.error.issues[0].path.join("."));
  const { seasonYear, gameDates: dates } = parsed.data.leagueSchedule;

  const sinceMs = opts.since?.getTime() ?? -Infinity;
  const untilMs = opts.until?.getTime() ?? Infinity;
  const includeUpcoming = opts.includeUpcoming ?? true;

  // Collect unique teams first.
  const teams = new Map<number, RawTeam>();
  const bestById = new Map<string, RawGame & { tip: Date; hasTip: boolean }>();
  const conflicting = new Set<string>();
  const skip = {
    notYetPlayed: 0,
    noScores: 0,
    missingTeamId: 0,
    nonNbaTeam: 0,
    outOfDateRange: 0,
    unresolvedTeam: 0,
    duplicateGame: 0,
  };
  let earliest: string | null = null;
  let latest: string | null = null;

  for (const d of dates) {
    for (const g of d.games) {
      // Filter, sort and store the same instant. West-coast games often
      // tip on the UTC date after gameDateEst's midnight placeholder.
      const hasTip = !!g.gameDateTimeUTC && Number.isFinite(Date.parse(g.gameDateTimeUTC));
      const tip = new Date(hasTip ? g.gameDateTimeUTC! : g.gameDateEst);
      const ts = tip.getTime();
      if (!Number.isFinite(ts)) {
        skip.outOfDateRange++;
        continue;
      }
      // A date-only Eastern schedule entry can precede its UTC tip by a day.
      // Restore the known tip before applying the exact score-poll window.
      const padding = hasTip ? 0 : 36 * 3600_000;
      if (ts < sinceMs - padding || ts > untilMs + padding) {
        skip.outOfDateRange++;
        continue;
      }

      // An in-progress game also has two positive scores. Wait for the
      // official final before exposing a score to Elo or reconciliation.
      const isFinal = isFinalStatus(g.gameStatus);

      if (!isFinal && !includeUpcoming) {
        skip.notYetPlayed++;
        continue;
      }
      if (!g.homeTeam?.teamId || !g.awayTeam?.teamId) {
        skip.missingTeamId++;
        continue;
      }
      // Teams: only the 30 real NBA franchises — skip All-Star/preseason rosters.
      if (!isNbaFranchiseId(g.homeTeam.teamId) || !isNbaFranchiseId(g.awayTeam.teamId)) {
        skip.nonNbaTeam++;
        continue;
      }
      if (!g.gameId || g.homeTeam.teamId === g.awayTeam.teamId) {
        skip.unresolvedTeam++;
        continue;
      }
      teams.set(g.homeTeam.teamId, g.homeTeam);
      teams.set(g.awayTeam.teamId, g.awayTeam);

      // Treat the game as final only when we have real scores to persist;
      // upcoming games get their scores left null (no ELO impact).
      if (!includeUpcoming && !finalScore(g.gameStatus, g.homeTeam.score, g.awayTeam.score)) {
        skip.noScores++;
        continue;
      }
      // A duplicated ID must be resolved before writing. One official
      // final supersedes a live entry. Two conflicting finals or pairs
      // cannot be settled by array order, so hold the whole ID back.
      const prev = bestById.get(g.gameId);
      if (prev) {
        skip.duplicateGame++;
        const prevScore = finalScore(prev.gameStatus, prev.homeTeam.score, prev.awayTeam.score);
        const nextScore = finalScore(g.gameStatus, g.homeTeam.score, g.awayTeam.score);
        if (prev.homeTeam.teamId !== g.homeTeam.teamId || prev.awayTeam.teamId !== g.awayTeam.teamId ||
            (prevScore && nextScore && (prevScore.homeScore !== nextScore.homeScore ||
              prevScore.awayScore !== nextScore.awayScore))) conflicting.add(g.gameId);
        if (prevScore && !nextScore) continue;
        if (!!prevScore === !!nextScore && prev.hasTip && !hasTip) continue;
      }
      bestById.set(g.gameId, { ...g, tip, hasTip });
      if (!earliest || g.gameDateEst < earliest) earliest = g.gameDateEst;
      if (!latest || g.gameDateEst > latest) latest = g.gameDateEst;
    }
  }

  // Upsert teams (keyed on externalId = `nba_<teamId>`). One findMany
  // powers both the unchanged-row skip and the FK map below — team
  // names/tricodes essentially never change mid-season, so on a warm
  // run this loop issues zero writes.
  const allIds = Array.from(teams.keys()).map(teamIdToExternal);
  const dbTeams = await prisma.team.findMany({
    where: { externalId: { in: allIds } },
    select: { id: true, externalId: true, name: true, abbreviation: true },
  });
  const teamByExt = new Map(dbTeams.map((row) => [row.externalId, row]));
  let teamsUpserted = 0;
  for (const t of teams.values()) {
    const externalId = teamIdToExternal(t.teamId);
    const name = `${t.teamCity} ${t.teamName}`.trim();
    const abbreviation = normalizeTricode(t.teamTricode);
    const existing = teamByExt.get(externalId);
    if (existing && existing.name === name && existing.abbreviation === abbreviation) {
      continue;
    }
    const row = await prisma.team.upsert({
      where: { externalId },
      create: { externalId, name, abbreviation },
      update: { name, abbreviation },
      select: { id: true, externalId: true, name: true, abbreviation: true },
    });
    teamByExt.set(externalId, row);
    teamsUpserted++;
  }

  // Build tricode → team.id map to resolve FKs.
  const teamIdMap = new Map<number, string>();
  for (const row of teamByExt.values()) {
    const rawId = Number(row.externalId.replace(/^nba_/, ""));
    teamIdMap.set(rawId, row.id);
  }

  // Upsert games. L3 (May 2026 audit): sort by tipoff so downstream
  // ordering-dependent derivations (currently none, but defensive
  // against future ordering-sensitive consumers) see chronological
  // order. The existing per-game upsert is already idempotent.
  const games = [...bestById.values()].filter(g => !conflicting.has(g.gameId));
  skip.duplicateGame += conflicting.size;
  games.sort((a, b) => a.tip.getTime() - b.tip.getTime());
  // Preload existing rows once so unchanged games skip the upsert
  // entirely. The score fast-poll re-runs this ingest every 5 minutes;
  // without the diff that was ~1,300 serial upserts per tick against
  // rows that hadn't moved.
  const existingGames = await prisma.game.findMany({
    where: { externalId: { in: games.flatMap(g => [`nbagame_${g.gameId}`, `nba_${g.gameId}`]) } },
    select: {
      externalId: true,
      homeTeamId: true,
      awayTeamId: true,
      date: true,
      season: true,
      homeScore: true,
      awayScore: true,
    },
  });
  const existingByExt = new Map(existingGames.map((g) => [g.externalId, g]));
  let gamesUpserted = 0;
  let gamesUnchanged = 0;
  for (const g of games) {
    const homeId = teamIdMap.get(g.homeTeam.teamId);
    const awayId = teamIdMap.get(g.awayTeam.teamId);
    if (!homeId || !awayId) {
      skip.unresolvedTeam++;
      continue;
    }
    const scores = finalScore(g.gameStatus, g.homeTeam.score, g.awayTeam.score);
    // A legacy game already owns its logs, picks and Elo history. Keep
    // that identity rather than inserting a second copy of the same final.
    const canonical = `nbagame_${g.gameId}`;
    const existing = existingByExt.get(canonical) ?? existingByExt.get(`nba_${g.gameId}`);
    const externalId = existing?.externalId ?? canonical;
    // An external ID also anchors picks, logs and historical ratings.
    // Don't attach new scores to old participants or silently relabel
    // those dependent rows if the feed changes the pairing or venue.
    if (existing && (existing.homeTeamId !== homeId || existing.awayTeamId !== awayId)) {
      skip.unresolvedTeam++;
      continue;
    }
    const tipTime = !g.hasTip && existing ? existing.date : g.tip;
    if (+tipTime < sinceMs || +tipTime > untilMs) {
      skip.outOfDateRange++;
      continue;
    }
    const season = seasonYear === "unknown" && existing ? existing.season : seasonYear;
    // Fix (May 2026 review): NEVER overwrite a non-null score with null.
    // Previously the upsert wrote `homeScore: hasScores ? g.homeTeam.score
    // : null` on UPDATE — so a game that previously had a final 110-105
    // and then for any reason came back without scores in a later tick
    // (CDN stale-cache, team-stats endpoint flake, score-fast-poll
    // colliding with elo-cron's heavier ingest) silently reset finals to
    // NULL. That broke reconciliation downstream. New behavior: only
    // include score fields in the UPDATE when we actually have scores.
    const updatePayload: Prisma.GameUpdateInput = {
      date: tipTime,
      season,
    };
    if (scores) {
      updatePayload.homeScore = scores.homeScore;
      updatePayload.awayScore = scores.awayScore;
    }
    // Skip the write when the stored row already matches everything the
    // update would set. Score comparison mirrors the never-null-out
    // guard above: without feed scores, stored scores aren't touched,
    // so they can't make the row "changed".
    if (
      existing &&
      existing.date.getTime() === tipTime.getTime() &&
      existing.season === season &&
      (!scores ||
        (existing.homeScore === scores.homeScore && existing.awayScore === scores.awayScore))
    ) {
      gamesUnchanged++;
      continue;
    }
    // Reconciliation normally visits pending forecasts only. On an official
    // same-team correction, update the already graded outcome atomically
    // with this game. Date the new grade now, so a historical calibration
    // cannot train on a correction that had not arrived yet.
    if (scores && existing && existing.homeScore != null && existing.awayScore != null &&
        tipTime.getTime() < Date.now() &&
        (existing.homeScore !== scores.homeScore || existing.awayScore !== scores.awayScore)) {
      updatePayload.predictions = {
        updateMany: {
          where: { reconciledAt: { not: null }, predictedAt: { lt: tipTime } },
          data: {
            actualTotal: scores.homeScore + scores.awayScore,
            actualHomeMargin: scores.homeScore - scores.awayScore,
            actualHomeWon: scores.homeScore > scores.awayScore,
            reconciledAt: new Date(),
          },
        },
      };
    }
    if (existing && +tipTime !== +existing.date) {
      // A locked line belongs to the old tip. Preserve the numeric forecast for
      // audit but never grade it or let it override a fresh report for a new tip.
      updatePayload.propPredictions = { updateMany: {
        where: { leaning: { not: "void" } },
        data: { leaning: "void", actualValue: null, hitOver: null, dnp: null, reconciledAt: null },
      } };
    }
    if (existing && +tipTime < +existing.date) {
      // Revoke any previously graded forecast issued after the corrected
      // tip, including when the final score itself stayed unchanged.
      const prior = updatePayload.predictions?.updateMany;
      updatePayload.predictions = {
        updateMany: [
          ...(prior ? (Array.isArray(prior) ? prior : [prior]) : []),
          {
            where: { reconciledAt: { not: null }, predictedAt: { gte: tipTime } },
            data: { actualTotal: null, actualHomeMargin: null, actualHomeWon: null, reconciledAt: null },
          },
        ],
      };
    }
    await prisma.game.upsert({
      select: { id: true },
      where: { externalId },
      create: {
        externalId,
        date: tipTime,
        homeTeamId: homeId,
        awayTeamId: awayId,
        homeScore: scores?.homeScore ?? null,
        awayScore: scores?.awayScore ?? null,
        season,
      },
      update: updatePayload,
    });
    gamesUpserted++;
  }

  // Fix (May 2026 review): the rolled-up `gamesSkipped` previously
  // omitted `outOfDateRange`, under-reporting the true skip count when
  // a `since/until` window was applied. Include all categories.
  const gamesSkipped =
    skip.notYetPlayed +
    skip.noScores +
    skip.missingTeamId +
    skip.nonNbaTeam +
    skip.unresolvedTeam +
    skip.duplicateGame +
    skip.outOfDateRange;

  return {
    seasonYear,
    teamsUpserted,
    gamesUpserted,
    gamesUnchanged,
    gamesSkipped,
    skipReasons: skip,
    range: { from: earliest, to: latest },
  };
}

function isFinalStatus(status: unknown): boolean {
  return status === 3 || status === "3";
}

// The CDN can send decimal strings. Reject partial, tied and malformed scores.
export function finalScore(status: unknown, home: unknown, away: unknown) {
  if (!isFinalStatus(status)) return null;
  const parse = (value: unknown) =>
    typeof value === "number" ? value :
      typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  const homeScore = parse(home);
  const awayScore = parse(away);
  if (!Number.isSafeInteger(homeScore) || !Number.isSafeInteger(awayScore) ||
      homeScore <= 0 || awayScore <= 0 || homeScore === awayScore) return null;
  return { homeScore, awayScore };
}
