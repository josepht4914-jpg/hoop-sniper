// Same-origin public feed. Never forward headers or operator credentials.
let pending;
const origin = "https://propedge-api-k9p03.azurewebsites.net/api/accuracy";
async function read() {
  const res = await fetch(origin, {
    signal: AbortSignal.timeout(3500), redirect: "error", credentials: "omit",
  });
  if (!res.ok) throw Error("History unavailable");
  const body = await res.json();
  if (!Array.isArray(body?.games) || !Number.isFinite(Date.parse(body?.started))) throw Error("Incomplete history");
  return JSON.stringify(body);
}

export default async function accuracy(req, res) {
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
    const body = await (pending ??= read().finally(() => { pending = undefined; }));
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60");
    return res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.statusCode = 503;
    return res.end('{"error":"History unavailable"}');
  }
}
