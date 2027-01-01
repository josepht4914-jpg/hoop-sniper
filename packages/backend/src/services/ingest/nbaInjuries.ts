import prisma from "../../db";
import { rosterSnapshot } from "./activeRoster";
import { z } from "zod";

// ESPN publishes a consolidated NBA injury feed at the endpoint below. It's
// the same data used to power espn.com/nba/injuries and is refreshed every
// few minutes. No auth required.
const ESPN_INJURIES_URL =
  "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/injuries";

const STATUS_MAP: Record<string, string> = {
  out: "out",
  "day-to-day": "day_to_day",
  day_to_day: "day_to_day",
  doubtful: "doubtful",
  questionable: "questionable",
  probable: "probable",
};

function normalizeStatus(s: string): string {
  const k = s.trim().toLowerCase().replace(/\s+/g, "-");
  return Object.prototype.hasOwnProperty.call(STATUS_MAP, k) ? STATUS_MAP[k] : "";
}

function canonicalizeName(n: string): string {
  return n
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining marks (accents)
    .replace(/[.'"`\-]/g, "") // strip punctuation (Jr., O'Neal, etc.)
    .trim()
    .toLowerCase();
}

export function injuryTeamKey(name: string): string {
  return canonicalizeName(name).replace(/^los angeles clippers$/, "la clippers");
}

// ESPN groups by top-level displayName and omits some franchises entirely.
// Check the full response before writing even the first injury.
const nameField = z.string().trim().min(1);
const injuryFeed = z.object({
  status: z.literal("success").optional(),
  injuries: z.array(z.object({
    displayName: nameField,
    injuries: z.array(z.object({
      athlete: z.object({
        displayName: nameField,
        team: z.object({ displayName: nameField }).optional(),
      }),
      status: nameField.transform(normalizeStatus).pipe(nameField),
      date: z.string().refine(v => Number.isFinite(Date.parse(v))).optional(),
      type: z.object({ description: z.string().nullish() }).nullish(),
      details: z.object({ detail: z.string().nullish(), returnDate: z.string().nullish() }).nullish(),
      shortComment: z.string().nullish(),
    })),
  })).min(1),
});

type Injury = z.infer<typeof injuryFeed>["injuries"][number]["injuries"][number];
function injuryNote(injury: Injury) {
  const date = injury.details?.returnDate?.trim();
  const parts = [
    injury.type?.description, injury.details?.detail,
    date && "return " + (date.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? date),
    injury.shortComment,
  ];
  return parts.filter(Boolean).join(" · ") || null;
}

export interface InjuryIngestResult {
  teamsSeen: number;
  injuriesFetched: number;
  injuriesWritten: number;
  injuriesTouched: number;
  injuriesCleared: number;
  playersMatched: number;
  unmatchedNames: string[];
}

const ACTIVE_INJURY_STATUSES = new Set(["out", "doubtful", "questionable", "day_to_day"]);

export interface InjuryIngestOptions {
  fetchImpl?: typeof fetch;
  // The scheduler can compare only the teams due for a refresh before
  // waking Postgres. Ordinary/manual ingests preserve the existing behavior.
  shouldPersist?: (statuses: ReadonlyMap<string, string>) => boolean;
}

export async function ingestNbaInjuries(
  opts: InjuryIngestOptions = {},
): Promise<InjuryIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(ESPN_INJURIES_URL, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      "User-Agent": "Mozilla/5.0 (LFG-Analytics)",
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`ESPN injuries fetch failed: ${res.status} ${res.statusText}`);
  }
  const parsed = injuryFeed.safeParse(await res.json());
  if (!parsed.success || !parsed.data.injuries.some(group => group.injuries.length)) {
    throw new Error("Malformed or empty ESPN injury feed");
  }
  // reportedAt is the time we observed this status, just as it is for a
  // repeat observation or a clearance. ESPN's date may be the original
  // injury date, even when the status has just changed. Record the clock
  // before waiting on the roster so slower database reads cannot reorder it.
  const now = new Date();
  const groups = parsed.data.injuries;
  if (opts.shouldPersist) {
    const statuses = new Map<string, string>();
    for (const group of groups) {
      const team = injuryTeamKey(group.displayName);
      if (statuses.has(team)) throw new Error("Duplicate ESPN injury team");
      const entries = group.injuries.map(i => {
        if (i.athlete.team && injuryTeamKey(i.athlete.team.displayName) !== team)
          throw new Error("Mismatched ESPN injury team");
        // A changed return day can change the projected rotation without
        // changing the status. Ignore time-of-day and editorial rewrites.
        // Read the same return date the analyzer extracts from the note.
        const returnDay = injuryNote(i)?.match(/return\s+(\d{4}-\d{2}-\d{2})/i)?.[1];
        const entry = [canonicalizeName(i.athlete.displayName), i.status];
        if (returnDay) entry.push(returnDay);
        return entry;
      });
      statuses.set(team, JSON.stringify(entries.sort()));
    }
    if (!opts.shouldPersist(statuses)) return {
      teamsSeen: statuses.size,
      injuriesFetched: groups.reduce((n, t) => n + t.injuries.length, 0),
      injuriesWritten: 0, injuriesTouched: 0, injuriesCleared: 0,
      playersMatched: 0, unmatchedNames: [],
    };
  }

  // Names alone can alias two players. Require a unique roster match
  // within the team, and never infer clearance from another team's list.
  const allPlayers = rosterSnapshot()?.players ?? await prisma.player.findMany({
    select: { id: true, firstName: true, lastName: true, team: { select: { name: true } } },
  });
  const byTeamAndName = new Map<string, string | null>();
  const roster = new Map<string, { team: string; name: string }>();
  for (const p of allPlayers) {
    if (!p.team) continue;
    const team = injuryTeamKey(p.team.name);
    const name = canonicalizeName(`${p.firstName} ${p.lastName}`);
    const key = `${team}|${name}`;
    byTeamAndName.set(key, byTeamAndName.has(key) ? null : p.id);
    roster.set(p.id, { team, name });
  }
  const seenTeams = new Set<string>();
  const reportedNames = new Set<string>();
  const completeTeams = new Set<string>();

  // Preload the most recent report per player so we can skip writes when
  // the feed's state hasn't changed. Without this, polling every 3 minutes
  // piles up hundreds of identical "Embiid out" rows per day.
  const matchedPlayerIds = new Set<string>();

  // First pass: collect matched playerIds so we can batch-load their latest reports.
  const matchedInjuries: Array<{
    playerId: string;
    status: string;
    note: string | null;
  }> = [];
  let injuriesFetched = 0;
  let playersMatched = 0;
  const unmatched: string[] = [];

  for (const group of groups) {
    const team = injuryTeamKey(group.displayName);
    if (!team || seenTeams.has(team)) throw new Error("Invalid ESPN injury team group");
    seenTeams.add(team);
    let complete = group.injuries.length > 0;
    for (const inj of group.injuries) {
      if (inj.athlete.team && injuryTeamKey(inj.athlete.team.displayName) !== team) {
        throw new Error("Mismatched ESPN injury team");
      }
      injuriesFetched++;
      const name = canonicalizeName(inj.athlete.displayName);
      reportedNames.add(name);
      const playerId = byTeamAndName.get(`${team}|${name}`);
      if (!playerId) {
        unmatched.push(inj.athlete.displayName);
        complete = false;
        continue;
      }
      if (matchedPlayerIds.has(playerId)) throw new Error("Duplicate ESPN injury entry");
      playersMatched++;
      matchedPlayerIds.add(playerId);
      matchedInjuries.push({ playerId, status: inj.status, note: injuryNote(inj) });
    }
    if (complete) completeTeams.add(team);
  }
  if (!playersMatched) throw new Error("No ESPN injuries matched a roster");

  // One latest row per player powers both the dedup and clearance
  // passes. Use PostgreSQL DISTINCT ON because Prisma's client-side
  // distinct would transfer the entire history every poll. Match the
  // analyzer's 45-day window so a clearance can retire an older absence.
  const latest = await prisma.$queryRaw<Array<{
    id: string; playerId: string; status: string; note: string | null;
  }>>`
    SELECT DISTINCT ON (player_id) id, player_id AS "playerId", status, note
    FROM injury_reports
    WHERE reported_at >= ${new Date(now.getTime() - 45 * 86_400_000)} AND reported_at <= ${now}
    ORDER BY player_id, reported_at DESC, created_at DESC, id DESC
  `;
  const latestByPlayer = new Map<string, { id: string; status: string; note: string | null }>(
    latest.map(row => [row.playerId, row]),
  );

  let injuriesWritten = 0;
  const touchIds: string[] = [];
  for (const m of matchedInjuries) {
    const prev = latestByPlayer.get(m.playerId);
    if (prev && prev.status === m.status && prev.note === m.note) {
      // Status unchanged — "touch" the latest row so its reportedAt stays
      // current. Critical for long-term injuries (OFS, multi-month recovery):
      // the matchup analyzer filters by a recent window, so a row from weeks
      // ago would drop out and the player would disappear from the report.
      // Collected here and touched in ONE updateMany below — on a full
      // slate this loop was ~100 serial UPDATEs every 3-minute poll for
      // rows that hadn't changed. Stamped with `now` (not the feed's
      // date, which for long-term injuries stays pinned to the original
      // report and would drag reportedAt backwards).
      touchIds.push(prev.id);
      continue;
    }
    const created = await prisma.injuryReport.create({
      select: { id: true },
      data: { ...m, reportedAt: now },
    });
    latestByPlayer.set(m.playerId, { id: created.id, status: m.status, note: m.note });
    injuriesWritten++;
  }
  const injuriesTouched = touchIds.length;
  if (touchIds.length > 0) {
    await prisma.injuryReport.updateMany({
      where: { id: { in: touchIds } },
      data: { reportedAt: now },
    });
  }

  // A missing team, empty group, ambiguous roster or unmatched player
  // cannot establish clearance. Also protect players listed on another
  // team in case the roster feed is behind a trade.
  let injuriesCleared = 0;
  for (const { playerId, status: latestStatus } of latest) {
    if (!ACTIVE_INJURY_STATUSES.has(latestStatus)) continue;
    const player = roster.get(playerId);
    if (!player || !completeTeams.has(player.team) || reportedNames.has(player.name)) continue;
    await prisma.injuryReport.create({
      select: { id: true },
      data: {
        playerId,
        status: "active",
        note: "no longer listed in ESPN injury feed",
        reportedAt: now,
      },
    });
    injuriesCleared++;
  }

  return {
    teamsSeen: groups.length,
    injuriesFetched,
    injuriesWritten,
    injuriesTouched,
    injuriesCleared,
    playersMatched,
    unmatchedNames: unmatched,
  };
}
