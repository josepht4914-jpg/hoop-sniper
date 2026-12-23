// A database-independent, read-only feed. No browser credentials or arbitrary
// query parameters are forwarded. Only today's Eastern slate can be fetched.
const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", month: "2-digit", day: "2-digit", year: "numeric",
});
let pending;
async function getScores(day) {
  const response = await fetch(
    "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + day,
    { signal: AbortSignal.timeout(3500), redirect: "error" },
  );
  if (!response.ok) throw new Error("Unavailable");
  const { events } = await response.json();
  if (!Array.isArray(events)) throw new Error("Invalid response");
  return { events: events.map(({ id, date, competitions, status }) => ({
    id, date, status: { type: status?.type },
    competitions: [{ competitors: competitions?.[0]?.competitors?.map(({ homeAway, score, team }) =>
      ({ homeAway, score, team: { abbreviation: team?.abbreviation } })) }],
  })) };
}

export default async function scoreboard(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end('{"error":"GET only"}');
  }
  const parts = eastern.formatToParts(new Date());
  const day = ["year", "month", "day"].map(k => parts.find(p => p.type === k).value).join("");
  try {
    if (!pending || pending.day !== day) {
      const promise = getScores(day).finally(() => { if (pending?.day === day) pending = null; });
      pending = { day, promise };
    }
    const result = await pending.promise;
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=15");
    res.end(JSON.stringify(result));
  } catch {
    res.statusCode = 503;
    res.end('{"error":"Scores unavailable"}');
  }
}
