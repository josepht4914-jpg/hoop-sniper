// A database-independent, read-only feed. No browser credentials or arbitrary
// query parameters are forwarded. Limit dates to the three surrounding Eastern days.
const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", month: "2-digit", day: "2-digit", year: "numeric",
});
const pending = new Map();
async function getScores(day) {
  const response = await fetch(
    "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + day,
    { signal: AbortSignal.timeout(2800), redirect: "error", credentials: "omit" },
  );
  if (!response.ok) throw new Error("Unavailable");
  const { events } = await response.json();
  if (!Array.isArray(events)) throw new Error("Invalid response");
  // Preserve one row per input event. A malformed neighbour must not hide
  // good games, and an entirely invalid slate must not look like a day off.
  return { events: events.map(event => {
    const competitors = event?.competitions?.[0]?.competitors;
    return {
      id: event?.id, date: event?.date, status: { type: event?.status?.type },
      competitions: [{ competitors: Array.isArray(competitors) ? competitors.map(team => ({
        homeAway: team?.homeAway, score: team?.score, team: { abbreviation: team?.team?.abbreviation },
      })) : [] }],
    };
  }) };
}

export default async function scoreboard(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end('{"error":"GET only"}');
  }
  const parts = eastern.formatToParts(new Date());
  const [year, month, date] = ["year", "month", "day"].map(k => Number(parts.find(p => p.type === k).value));
  // Calendar arithmetic on the ET year/month/day avoids shifts at DST.
  const days = [-1, 0, 1].map(offset =>
    new Date(Date.UTC(year, month - 1, date + offset)).toISOString().slice(0, 10).replaceAll("-", ""));
  const params = new URLSearchParams((req.url || "").split("?", 2)[1]);
  const day = params.get("dates") ?? days[1];
  if (!days.includes(day) || params.getAll("dates").length > 1) {
    res.statusCode = 400;
    return res.end('{"error":"Unsupported scoreboard date"}');
  }
  try {
    if (!pending.has(day)) {
      pending.set(day, getScores(day).then(scores => JSON.stringify(scores)).finally(() => pending.delete(day)));
    }
    const result = await pending.get(day);
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=15");
    res.end(result);
  } catch {
    res.statusCode = 503;
    res.end('{"error":"Scores unavailable"}');
  }
}
