// The worker caches a normalized score history. Only fetch the current
// ladder or a single team's replay and never forward credentials.
const pending = new Map();
const base = "https://propedge-api-k9p03.azurewebsites.net/api/ratings";
async function read(key) {
  const response = await fetch(base + key, {
    signal: AbortSignal.timeout(4500),
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok) throw new Error("Ratings unavailable");
  const payload = await response.json();
  if (
    !Number.isFinite(Date.parse(payload?.checked)) ||
    (key ? !Array.isArray(payload.team?.history) : payload.rows?.length !== 30)
  )
    throw new Error("Invalid ratings response");
  return JSON.stringify(payload);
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
    (team !== null && (!/^(?:[1-9]|[12]\d|30)$/.test(team) || params.getAll("team").length !== 1))
  ) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid team"}');
  }
  const key = team ? "?team=" + team : "";
  try {
    if (!pending.has(key))
      pending.set(
        key,
        read(key).finally(() => pending.delete(key)),
      );
    const data = await pending.get(key);
    res.setHeader("Cache-Control", "public, max-age=45, s-maxage=180, stale-while-revalidate=120");
    return res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    res.statusCode = 503;
    return res.end('{"error":"Preparing season ratings"}');
  }
}
