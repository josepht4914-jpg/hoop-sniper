// Serve one shared public snapshot. Never forward browser credentials,
// request headers or query parameters to the backend.
let pending;
let saved;
const origin = "https://propedge-api-k9p03.azurewebsites.net/api/slate";
async function read() {
  const response = await fetch(origin, {
    signal: AbortSignal.timeout(3500), redirect: "error", credentials: "omit",
  });
  if (!response.ok) throw new Error("Slate not ready");
  const payload = await response.json();
  if (!Number.isFinite(Date.parse(payload?.updatedAt)) || !Array.isArray(payload.games)) {
    throw new Error("Invalid slate");
  }
  saved = { body: JSON.stringify(payload), fetchedAt: Date.now(), stale: payload.stale === true };
  return saved;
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
    const fresh = saved && Date.now() - saved.fetchedAt < 30_000;
    const data = fresh ? saved : await (pending ??= read().finally(() => { pending = undefined; }));
    if (data.stale) res.setHeader("X-Slate-Stale", "1");
    res.setHeader("Cache-Control", "public, max-age=15, s-maxage=60, stale-while-revalidate=60");
    return res.end(req.method === "HEAD" ? undefined : data.body);
  } catch {
    if (saved && Date.now() - saved.fetchedAt < 15 * 60_000) {
      res.setHeader("X-Slate-Stale", "1");
      return res.end(req.method === "HEAD" ? undefined : saved.body);
    }
    res.statusCode = 503;
    res.setHeader("Retry-After", "15");
    res.end('{"error":"Preparing the next slate"}');
  }
}
