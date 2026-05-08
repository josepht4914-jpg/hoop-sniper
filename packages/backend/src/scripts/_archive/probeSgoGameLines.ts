// Probe SGO response structure for game-level lines (spread/total/h2h).
// Need to confirm exact betTypeID + statEntityID values before extending
// the fetcher.
import dotenv from "dotenv";
dotenv.config({ override: true });

(async () => {
  const apiKey = process.env.SGO_API_KEY;
  if (!apiKey) {
    console.error("SGO_API_KEY not set");
    process.exit(1);
  }
  const res = await fetch(
    "https://api.sportsgameodds.com/v2/events/?leagueID=NBA&oddsAvailable=true",
    { headers: { "X-Api-Key": apiKey, Accept: "application/json" } },
  );
  const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
  const ev = json.data?.[0] as { odds?: Record<string, unknown> } | undefined;
  if (!ev) {
    console.log("no events");
    return;
  }
  const odds = ev.odds ?? {};
  // Group by betTypeID + statEntityID to see all the team-level entries
  const groups = new Map<string, string[]>();
  for (const key of Object.keys(odds)) {
    const o = odds[key] as Record<string, unknown>;
    const bt = (o.betTypeID as string) ?? "?";
    const se = (o.statEntityID as string) ?? "?";
    if ((o.playerID as string) || ["over", "under", "home", "away"].indexOf(se) === -1 && se !== "all") {
      // Skip player props
      if (o.playerID) continue;
    }
    const groupKey = `${bt}::${se}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey)!.push(key);
  }
  console.log("=== Team-level entry groups ===");
  for (const [g, keys] of [...groups].sort()) {
    if (keys.length === 0) continue;
    console.log(`\n${g}: ${keys.length} entries`);
    console.log(`  sample: ${keys.slice(0, 3).join(" | ")}`);
    if (keys.length > 0) {
      const sample = odds[keys[0]] as Record<string, unknown>;
      console.log(`  marketName: ${sample.marketName}`);
      console.log(`  bookOverUnder/bookSpread: ${sample.bookOverUnder ?? sample.bookSpread ?? "—"}`);
      console.log(`  bookOdds: ${sample.bookOdds ?? "—"}`);
      const bbm = sample.byBookmaker as Record<string, Record<string, unknown>> | undefined;
      if (bbm) {
        const firstBook = Object.keys(bbm)[0];
        if (firstBook) {
          console.log(`  ${firstBook}:`, JSON.stringify(bbm[firstBook]).slice(0, 200));
        }
      }
    }
  }
})();
