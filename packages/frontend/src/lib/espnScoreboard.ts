import { takeFirstFeed } from "./publicFeed";

// Keep the feed status separate from localized display strings.
export type ScoreboardGame = {
  id: string;
  tip: Date;
  away: string;
  home: string;
  awayScore: number | null;
  homeScore: number | null;
  status: string;
  scheduled: boolean;
};

const easternDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

export type DayOffset = -1 | 0 | 1;

export function scoreboardDay(date: Date, offset: DayOffset = 0): string {
  const parts = easternDate.formatToParts(date);
  const [year, month, day] = ["year", "month", "day"].map(type =>
    Number(parts.find(p => p.type === type)?.value));
  return new Date(Date.UTC(year, month - 1, day + offset)).toISOString().slice(0, 10).replace(/-/g, "");
}

type Team = { homeAway?: string; team?: { abbreviation?: string }; score?: string };
type Event = {
  id?: string; date?: string;
  competitions?: { competitors?: Team[] }[];
  status?: { type?: { state?: string; name?: string; shortDetail?: string; completed?: boolean } };
};

function score(value?: string) {
  return typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : null;
}

export function parseScoreboard(body: unknown, day: string): ScoreboardGame[] {
  const events = (body as { events?: Event[] } | null)?.events;
  if (!Array.isArray(events)) throw new Error("Invalid scoreboard");
  const games = new Map<string, ScoreboardGame>();
  for (const event of events) {
    const id = event?.id;
    if (typeof id !== "string" || !/^[1-9]\d{0,11}$/.test(id)) continue;
    if (typeof event.date !== "string" || !event.date.endsWith("Z")) continue;
    const tip = new Date(event.date);
    if (!Number.isFinite(+tip) || scoreboardDay(tip) !== day) continue;
    const teams = event.competitions?.[0]?.competitors;
    if (!Array.isArray(teams)) continue;
    const home = teams.find(t => t?.homeAway === "home");
    const away = teams.find(t => t?.homeAway === "away");
    const homeName = home?.team?.abbreviation;
    const awayName = away?.team?.abbreviation;
    if (typeof homeName !== "string" || typeof awayName !== "string" ||
        !/^[A-Z]{2,4}$/.test(homeName) || !/^[A-Z]{2,4}$/.test(awayName) || homeName === awayName) continue;

    const type = event.status?.type;
    const scheduled = type?.name === "STATUS_SCHEDULED";
    const final = type?.completed === true || type?.name === "STATUS_FINAL";
    const live = type?.state === "in";
    const showScores = live || final;
    if ((scheduled && showScores) || (live && final)) continue;
    const homeScore = showScores ? score(home?.score) : null;
    const awayScore = showScores ? score(away?.score) : null;
    if (showScores && (homeScore === null || awayScore === null)) continue;
    // A live tie, including the opening 0–0, remains a valid scoreboard.
    // A completed NBA result requires two positive scores and a winner.
    if (final && (!homeScore || !awayScore || homeScore === awayScore)) continue;
    const status = scheduled
      ? tip.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }) + " ET"
      : type?.shortDetail;
    if (typeof status !== "string" || !status.trim() || status.length > 50) continue;
    games.set(id, { id, tip, home: homeName, away: awayName, homeScore, awayScore, status, scheduled });
  }
  // An off-date or malformed payload is not evidence for an empty schedule.
  if (events.length && !games.size) throw new Error("No current scoreboard data");
  return [...games.values()].sort((a, b) => +a.tip - +b.tip);
}

export async function loadScoreboard(signal: AbortSignal, offset: DayOffset = 0) {
  const day = scoreboardDay(new Date(), offset);
  const path = `/scores/nba?dates=${day}`;
  const first = takeFirstFeed(path);
  const cancel = () => first?.controller.abort();
  if (signal.aborted) cancel();
  if (first) signal.addEventListener("abort", cancel, { once: true });
  try {
    // Count a dropped early connection as the first attempt. The hook
    // owns the single short retry, even if the next request also stalls.
    const early = first && await first.response;
    if (signal.aborted || first?.controller.signal.aborted) {
      throw new DOMException("Scoreboard request cancelled", "AbortError");
    }
    if (early === null) throw new DOMException("Scoreboard connection dropped", "NetworkError");
    const response = early ?? await fetch(path, {
      signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
    }).catch(error => {
      if (signal.aborted) throw error;
      throw new DOMException("Scoreboard connection dropped", "NetworkError");
    });
    if (!response.ok) throw new Error("ESPN scoreboard unavailable");
    const games = parseScoreboard(await response.json(), day);
    const checked = new Date();
    if (scoreboardDay(checked, offset) !== day) throw new Error("Scoreboard date changed");
    return { games, checked, day };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
