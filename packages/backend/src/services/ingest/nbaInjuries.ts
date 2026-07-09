import prisma from "../../db";

// ESPN publishes a consolidated NBA injury feed at the endpoint below. It's
// the same data used to power espn.com/nba/injuries and is refreshed every
// few minutes. No auth required.
const ESPN_INJURIES_URL =
  "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/injuries";

interface EspnAthlete {
  id: string;
  displayName: string;
}

interface EspnInjury {
  status: string; // "Out" | "Day-To-Day" | "Doubtful" | "Questionable" | "Probable"
  date?: string;
  athlete: EspnAthlete;
  type?: { description?: string };
  details?: { detail?: string; type?: string; returnDate?: string };
  shortComment?: string;
}

interface EspnTeamInjuryGroup {
  team: { id: string; abbreviation?: string; displayName?: string };
  injuries: EspnInjury[];
}

interface EspnInjuryResponse {
  injuries: EspnTeamInjuryGroup[];
}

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
  return STATUS_MAP[k] ?? s.toLowerCase();
}

function canonicalizeName(n: string): string {
  return n
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining marks (accents)
    .replace(/[.'"`\-]/g, "") // strip punctuation (Jr., O'Neal, etc.)
    .trim()
    .toLowerCase();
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
}

export async function ingestNbaInjuries(
  opts: InjuryIngestOptions = {},
): Promise<InjuryIngestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(ESPN_INJURIES_URL, {
    headers: {
      "User-Agent": "Mozilla/5.0 (LFG-Analytics)",
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`ESPN injuries fetch failed: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as EspnInjuryResponse;
  const groups = json.injuries ?? [];

  // Pull all players once; match by accent-stripped, case-insensitive `first last`.
  // ESPN publishes names with diacritics (e.g. "Luka Dončić") but our roster
  // often stores ASCII-only ("Luka Doncic"), so we normalize both sides.
  const allPlayers = await prisma.player.findMany({
    select: { id: true, firstName: true, lastName: true },
  });
  const byName = new Map<string, string>();
  for (const p of allPlayers) {
    byName.set(canonicalizeName(`${p.firstName} ${p.lastName}`), p.id);
  }

  // Preload the most recent report per player so we can skip writes when
  // the feed's state hasn't changed. Without this, polling every 3 minutes
  // piles up hundreds of identical "Embiid out" rows per day.
  const matchedPlayerIds = new Set<string>();
  const now = new Date();

  // First pass: collect matched playerIds so we can batch-load their latest reports.
  const matchedInjuries: Array<{
    playerId: string;
    status: string;
    note: string | null;
    reportedAt: Date;
  }> = [];
  let injuriesFetched = 0;
  let playersMatched = 0;
  const unmatched: string[] = [];

  for (const group of groups) {
    for (const inj of group.injuries ?? []) {
      injuriesFetched++;
      const name = inj.athlete?.displayName?.trim();
      if (!name) continue;
      const playerId = byName.get(canonicalizeName(name));
      if (!playerId) {
        unmatched.push(name);
        continue;
      }
      playersMatched++;
      matchedPlayerIds.add(playerId);
      const status = normalizeStatus(inj.status ?? "");
      const noteParts: string[] = [];
      if (inj.type?.description) noteParts.push(inj.type.description);
      if (inj.details?.detail) noteParts.push(inj.details.detail);
      if (inj.details?.returnDate) noteParts.push(`return ${inj.details.returnDate}`);
      if (inj.shortComment) noteParts.push(inj.shortComment);
      const note = noteParts.join(" · ") || null;
      const reportedAtRaw = inj.date ? new Date(inj.date) : now;
      const reportedAt = Number.isFinite(reportedAtRaw.getTime()) ? reportedAtRaw : now;
      matchedInjuries.push({ playerId, status, note, reportedAt });
    }
  }

  // Load most-recent existing report per player in one query. Bounded
  // to the same 14-day window the clearance pass uses — without the
  // cutoff this pulled every player's full report history (hundreds of
  // rows per long-tenured player) just to read the top one. A latest
  // row older than 14 days has already aged out of the analyzer's
  // window anyway, so treating it as "no prior report" and writing a
  // fresh row is the behavior we want.
  const latest = await prisma.injuryReport.findMany({
    where: {
      playerId: { in: Array.from(matchedPlayerIds) },
      reportedAt: { gte: new Date(now.getTime() - 14 * 86_400_000) },
    },
    orderBy: { reportedAt: "desc" },
    select: { id: true, playerId: true, status: true, note: true, reportedAt: true },
  });
  const latestByPlayer = new Map<
    string,
    { id: string; status: string; note: string | null }
  >();
  for (const r of latest) {
    if (!latestByPlayer.has(r.playerId)) {
      latestByPlayer.set(r.playerId, { id: r.id, status: r.status, note: r.note });
    }
  }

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
    // Clamp the stored timestamp into the 14-day lookup window. The
    // feed's date stays pinned to the ORIGINAL report for long-term
    // injuries, so writing it verbatim would create a row the next
    // tick's bounded findMany above can't see — which would create
    // ANOTHER copy, every poll, forever (and the stale date would also
    // keep the player outside the analyzer's recency window).
    const cutoff = new Date(now.getTime() - 14 * 86_400_000);
    const created = await prisma.injuryReport.create({
      data: { ...m, reportedAt: m.reportedAt >= cutoff ? m.reportedAt : now },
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

  // Clearance pass: any player whose latest record is an active-injury
  // status (out/doubtful/etc.) but who was NOT in this ESPN feed cycle has
  // presumably been cleared. Insert a fresh "active" record so the matchup
  // analyzer sees that they're back.
  //
  // Without this, a stale ESPN entry (e.g. Thomas Bryant marked OUT a week
  // ago, then quietly removed from the feed when he returned) keeps showing
  // up as injured indefinitely because no row ever overrides it.
  const recentActiveCutoff = new Date(now.getTime() - 14 * 86_400_000);
  const recentActiveReports = await prisma.injuryReport.findMany({
    where: { reportedAt: { gte: recentActiveCutoff } },
    orderBy: { reportedAt: "desc" },
    select: { playerId: true, status: true },
  });
  const seenLatestStatus = new Map<string, string>();
  for (const r of recentActiveReports) {
    if (!seenLatestStatus.has(r.playerId)) seenLatestStatus.set(r.playerId, r.status);
  }
  let injuriesCleared = 0;
  for (const [playerId, latestStatus] of seenLatestStatus) {
    if (!ACTIVE_INJURY_STATUSES.has(latestStatus)) continue;
    if (matchedPlayerIds.has(playerId)) continue; // still in feed → not cleared
    await prisma.injuryReport.create({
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
