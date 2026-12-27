// A fixed destination and only a numeric ESPN event identifier. Never relay
// cookies, authorization, operator headers or arbitrary query strings.
const pending = new Map();
export default async function reviews(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (!["HEAD", "GET"].includes(req.method)) {
    res.statusCode = 405;
    return res.end('{"error":"GET only"}');
  }
  const query = new URL(req.url, "https://localhost").search;
  if (query && !/^\?game=[1-9]\d{0,11}$/.test(query)) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid game"}');
  }
  try {
    if (!pending.has(query)) {
      pending.set(
        query,
        fetch("https://propedge-api-k9p03.azurewebsites.net/api/reviews" + query, {
          signal: AbortSignal.timeout(4500),
          redirect: "error",
          credentials: "omit",
        })
          .then(async (r) => {
            if (!r.ok) throw Error("Review unavailable");
            const data = await r.json();
            if (
              query
                ? !Array.isArray(data?.rows) || data.id !== query.slice(6)
                : !Array.isArray(data?.games) || !Array.isArray(data?.checks)
            )
              throw Error("Invalid response");
            return JSON.stringify(data);
          })
          .finally(() => pending.delete(query)),
      );
    }
    const body = await pending.get(query);
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60");
    return res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.statusCode = 503;
    return res.end('{"error":"Review unavailable"}');
  }
}
