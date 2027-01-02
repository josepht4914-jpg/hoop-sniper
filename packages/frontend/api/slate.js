// Serve one shared public snapshot. Never forward browser credentials,
// request headers or query parameters to the backend.
let pending;
let saved;
const origin = "https://propedge-api-k9p03.azurewebsites.net/api/slate";
const id = v => typeof v === "string" && /^[1-9]\d{0,11}$/.test(v);
const code = v => typeof v === "string" && /^[A-Z]{2,4}$/.test(v);
const time = v => typeof v === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
const isRow = v => !!v && typeof v === "object" && !Array.isArray(v);
const amount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const sample = (v) => amount(v) && v > 0 && Number.isInteger(v);
const validStats = (v) => isRow(v) && [v.pts, v.reb, v.ast].every(amount);
const validAverage = (v) => isRow(v) && validStats(v) && amount(v.min);
function validBasis(v) {
  return isRow(v) && sample(v.games) && validAverage(v.season) && validStats(v.base) &&
    (v.recent === undefined || (isRow(v.recent) && validAverage(v.recent) && sample(v.recent.games))) &&
    ["G", "F", "C", "NBA"].some(k => k === v.prior) && amount(v.priorPct) && v.priorPct <= 100 &&
    amount(v.min) && v.min <= 48 && amount(v.backToBackPct) && typeof v.court === "number" && Math.abs(v.court) <= 1 &&
    [undefined, "home", "away", "neutral"].some(k => k === v.venue) &&
    (v.matchup === undefined || (isRow(v.matchup) && amount(v.matchup.pace) &&
      validStats(v.matchup.defense) && sample(v.matchup.games)));
}
function validModel(v) {
  return isRow(v) && validStats(v.base) && (v.seasonPts === undefined || amount(v.seasonPts)) &&
    Array.isArray(v.factors) && v.factors.length <= 3 && v.factors.every(f =>
      isRow(f) && typeof f.label === "string" && typeof f.delta === "number" && Number.isFinite(f.delta));
}

function validGame(g) {
  return id(g?.id) && code(g.home) && code(g.away) &&
    time(g.generatedAt) && Date.parse(g.generatedAt) <= Date.now() && time(g.tip) &&
    (g.checkedAt == null || (time(g.checkedAt) && Date.parse(g.checkedAt) <= Date.now())) &&
    Date.parse(g.generatedAt) < Date.parse(g.tip) && g.home !== g.away &&
    ["preview", "pregame", "lineup", "locked"].includes(g.phase) &&
    ["model", "public"].includes(g.source) && Array.isArray(g.players) && g.players.length > 0 &&
    g.players.every(p => typeof p?.name === "string" && p.name.trim() &&
      (p.id === undefined || id(p.id)) && (p.status == null || typeof p.status === "string") &&
      (p.team === g.home || p.team === g.away) &&
      validStats(p) &&
      (p.basis === undefined || (g.source === "public" && validBasis(p.basis))) &&
      (p.model === undefined || (g.source === "model" && validModel(p.model))));
}

async function read() {
  const response = await fetch(origin, {
    signal: AbortSignal.timeout(3500), redirect: "error", credentials: "omit",
  });
  if (!response.ok) throw new Error("Slate not ready");
  const payload = await response.json();
  if (!time(payload?.updatedAt) || Date.parse(payload.updatedAt) > Date.now() || !Array.isArray(payload.games) ||
      payload.error || (payload.stale !== undefined && typeof payload.stale !== "boolean")) {
    throw new Error("Invalid slate");
  }
  const games = payload.games.filter(validGame);
  if (games.length !== payload.games.length) {
    // Let valid neighbours render, but never cache an incomplete slate as a day off.
    if (!games.length) throw new Error("Invalid slate");
    return { body: JSON.stringify({ ...payload, games, stale: true }), stale: true };
  }
  const data = { body: JSON.stringify(payload), fetchedAt: Date.now(), stale: payload.stale === true };
  if (!data.stale) saved = data;
  return data;
}

export default async function slate(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end('{"error":"GET only"}');
  }
  if ((req.url ?? "").includes("?")) {
    res.statusCode = 400;
    return res.end('{"error":"Unexpected parameters"}');
  }
  try {
    const age = saved ? Date.now() - saved.fetchedAt : Infinity;
    const fresh = age >= 0 && age < 30_000;
    const data = fresh ? saved : await (pending ??= read().finally(() => { pending = undefined; }));
    if (data.stale) res.setHeader("X-Slate-Stale", "1");
    else {
      const elapsed = fresh ? Math.ceil(age / 1000) : 0;
      res.setHeader("Cache-Control",
        `public, max-age=${Math.max(0, 15 - elapsed)}, s-maxage=${60 - elapsed}, stale-while-revalidate=60`);
    }
    return res.end(req.method === "HEAD" ? undefined : data.body);
  } catch {
    const age = saved ? Date.now() - saved.fetchedAt : Infinity;
    if (age >= 0 && age < 15 * 60_000) {
      res.setHeader("X-Slate-Stale", "1");
      return res.end(req.method === "HEAD" ? undefined : saved.body);
    }
    res.statusCode = 503;
    res.setHeader("Retry-After", "15");
    res.end('{"error":"Preparing the next slate"}');
  }
}
