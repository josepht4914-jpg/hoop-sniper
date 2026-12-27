// Only the public ladder and thirty team replays can be keys. Keep one
// validated response per key through the existing 45-second browser window.
const pending = new Map();
const saved = new Map();
const base = "https://propedge-api-k9p03.azurewebsites.net/api/ratings";
const teamId = /^(?:[1-9]|[12]\d|30)$/;

const code = s => typeof s === "string" && /^[A-Z]{2,4}$/.test(s);
const count = n => Number.isSafeInteger(n) && n >= 0;
const time = t => typeof t === "string" && Number.isFinite(Date.parse(t));
const validId = id => typeof id === "string" && teamId.test(id);
const validTeam = t => validId(t?.teamId) && typeof t.teamName === "string" && t.teamName &&
  code(t.abbreviation) && Number.isFinite(t.rating) && count(t.wins) && count(t.losses);

function validLadder(data) {
  return Array.isArray(data.rows) && data.rows.length === 30 &&
    data.rows.every(t => validTeam(t) && Number.isFinite(t.trend5) && t.gamesPlayed === t.wins + t.losses) &&
    new Set(data.rows.map(t => t.teamId)).size === 30 &&
    Array.isArray(data.forecasts) && data.forecasts.every(f => f && /^\d+$/.test(f.id) &&
      time(f.tip) && code(f.home) && code(f.away) && f.home !== f.away &&
      Number.isFinite(f.homeWin) && f.homeWin >= 0 && f.homeWin <= 1);
}

function validHistory(t, id) {
  return validTeam(t) && t.teamId === id && Array.isArray(t.history) && t.history.length === t.wins + t.losses &&
    t.history.every(g => time(g?.gameDate) && /^\d+$/.test(g.gameId) &&
      validId(g.opponent?.id) && code(g.opponent.abbreviation) && count(g.selfScore) && count(g.oppScore) &&
      [g.preRating, g.postRating, g.delta, g.expectedWinProb, g.opponentRating].every(Number.isFinite));
}

async function read(team) {
  const response = await fetch(base + (team ? "?team=" + team : ""), {
    signal: AbortSignal.timeout(4500),
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok) throw new Error("Ratings unavailable");
  const payload = await response.json();
  if (
    payload?.error || !time(payload?.checked) || typeof payload.stale !== "boolean" ||
    typeof payload.season !== "string" || !/^\d{4}-\d{2}$/.test(payload.season) ||
    (team ? !validHistory(payload.team, team) : !validLadder(payload))
  )
    throw new Error("Invalid ratings response");
  const result = { body: JSON.stringify(payload), fetchedAt: Date.now(), stale: payload.stale };
  if (!result.stale) saved.set(team, result);
  return result;
}

export default async function ratings(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end('{"error":"GET only"}');
  }
  const params = new URLSearchParams((req.url || "").split("?")[1]);
  const team = params.get("team");
  if (
    [...params.keys()].some((k) => k !== "team") ||
    (team !== null && (!teamId.test(team) || params.getAll("team").length !== 1))
  ) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid team"}');
  }
  try {
    let data = saved.get(team);
    const age = data ? Date.now() - data.fetchedAt : Infinity;
    const warm = age >= 0 && age < 45_000;
    if (!warm) {
      saved.delete(team);
      if (!pending.has(team)) pending.set(team, read(team).finally(() => pending.delete(team)));
      data = await pending.get(team);
    }
    // A warm instance hit must not restart the browser or CDN lifetime.
    if (!data.stale) {
      const elapsed = warm ? Math.ceil(age / 1000) : 0;
      res.setHeader("Cache-Control",
        `public, max-age=${45 - elapsed}, s-maxage=${180 - elapsed}, stale-while-revalidate=120`);
    }
    return res.end(req.method === "HEAD" ? undefined : data.body);
  } catch {
    res.statusCode = 503;
    return res.end('{"error":"Preparing season ratings"}');
  }
}
