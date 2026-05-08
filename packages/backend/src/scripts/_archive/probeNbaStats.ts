// Diagnose whether stats.nba.com is reachable from this machine —
// run this when the matchup explorer reports "NBA Stats request
// failed: fetch failed" to figure out which layer is broken.
//
// Distinguishes:
//   - DNS lookup (ENOTFOUND vs resolved)
//   - TCP/TLS handshake (ECONNREFUSED / ETIMEDOUT)
//   - HTTP response (200 vs 403/429 IP throttle)
//
// Usage: npx tsx src/scripts/probeNbaStats.ts
import dns from "node:dns/promises";

const STATS_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  const t0 = Date.now();
  try {
    const out = await fn();
    console.log(`✓ ${label} (${Date.now() - t0}ms)`);
    return out;
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    console.log(`✗ ${label} — ${e.message} (${Date.now() - t0}ms)`);
    if (e.cause) {
      console.log(`  cause.code: ${e.cause.code}`);
      console.log(`  cause.message: ${e.cause.message}`);
    }
    return null;
  }
}

(async () => {
  console.log("=== NBA Stats connectivity probe ===\n");

  // 1) DNS
  await timed("DNS lookup stats.nba.com", async () => {
    const records = await dns.lookup("stats.nba.com", { all: true });
    console.log(`  resolved to: ${records.map((r) => r.address).join(", ")}`);
  });

  // 2) Plain GET to a tiny endpoint (commonteamroster — doesn't matter,
  //    we just want to see if NBA.com is responding to anything).
  await timed("GET /stats/commonteamroster (cheap)", async () => {
    const res = await fetch(
      "https://stats.nba.com/stats/commonteamroster?LeagueID=00&Season=2025-26&TeamID=1610612747",
      { headers: STATS_HEADERS },
    );
    console.log(`  HTTP ${res.status} ${res.statusText}`);
    if (res.status === 403 || res.status === 429) {
      console.log(`  ⚠ NBA is IP-throttling us. Wait 30 min and retry.`);
    }
    return res.status;
  });

  // 3) The actual matchup endpoint with a known-real pair (Giannis vs OG).
  await timed("GET /stats/leagueseasonmatchups (Giannis vs OG)", async () => {
    const url =
      "https://stats.nba.com/stats/leagueseasonmatchups?LeagueID=00&PerMode=Totals&Season=2024-25&SeasonType=Regular+Season&OffPlayerID=203507&DefPlayerID=1628384";
    const res = await fetch(url, { headers: STATS_HEADERS });
    console.log(`  HTTP ${res.status} ${res.statusText}`);
    if (res.ok) {
      const json: unknown = await res.json();
      const sets = (json as { resultSets?: { rowSet: unknown[] }[] }).resultSets ?? [];
      const totalRows = sets.reduce((acc, s) => acc + s.rowSet.length, 0);
      console.log(`  resultSets: ${sets.length}, total rows: ${totalRows}`);
    }
    return res.status;
  });

  console.log("\n=== Summary ===");
  console.log(
    "If DNS works but HTTP returns 403/429: NBA is throttling our IP. Wait 30+ min.",
  );
  console.log(
    "If DNS fails: check internet / VPN. If HTTP 200 but matchup endpoint returns 0 rows for the pair: that's NORMAL when they haven't crossed.",
  );
})();
