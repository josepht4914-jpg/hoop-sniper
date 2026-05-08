// Inspect the SGO odds response shape so we can write a correct
// fetcher. Specifically: how are player props keyed? statID format?
// playerID embedded in the key or in a side dict?
import dotenv from "dotenv";
dotenv.config({ override: true });

(async () => {
  const apiKey = process.env.SGO_API_KEY;
  if (!apiKey) {
    console.error("Missing SGO_API_KEY");
    process.exit(1);
  }
  const res = await fetch(
    "https://api.sportsgameodds.com/v2/events/?leagueID=NBA&oddsAvailable=true",
    { headers: { "X-Api-Key": apiKey, Accept: "application/json" } },
  );
  const json = (await res.json()) as { data?: unknown[] };
  const events = (json.data ?? []) as Array<{
    eventID?: string;
    teams?: { home?: unknown; away?: unknown };
    odds?: Record<string, unknown>;
    players?: Record<string, unknown>;
  }>;
  console.log(`Fetched ${events.length} events\n`);
  if (events.length === 0) return;

  // Inspect first event
  const ev = events[0];
  console.log(`Event ID: ${ev.eventID}`);
  console.log(`Teams keys:`, Object.keys(ev.teams ?? {}));
  console.log(`Top-level keys: ${Object.keys(ev).join(", ")}`);

  if (ev.players) {
    const playerKeys = Object.keys(ev.players);
    console.log(`\nPlayers (${playerKeys.length} entries):`);
    for (const k of playerKeys.slice(0, 3)) {
      const p = ev.players[k];
      console.log(`  ${k}:`, JSON.stringify(p).slice(0, 200));
    }
  }

  const odds = ev.odds ?? {};
  const oddKeys = Object.keys(odds);
  console.log(`\nOdds: ${oddKeys.length} total entries`);
  // Group keys by statID prefix
  const byStat = new Map<string, string[]>();
  for (const k of oddKeys) {
    const stat = k.split("-")[0];
    if (!byStat.has(stat)) byStat.set(stat, []);
    byStat.get(stat)!.push(k);
  }
  console.log(`\nDistinct stat prefixes (showing 5 examples each):`);
  for (const [stat, keys] of byStat) {
    console.log(`  ${stat}: ${keys.length} entries — sample: ${keys.slice(0, 3).join(" | ")}`);
  }

  // Pick a "points" player-prop and dump the full structure
  const pointsKeys = byStat.get("points") ?? [];
  // Find one that mentions a player ID (typically has more dashes than a team-level entry)
  const playerPropKey = pointsKeys.find((k) => k.split("-").length >= 5) ?? pointsKeys[0];
  if (playerPropKey) {
    console.log(`\nFull example for "${playerPropKey}":`);
    console.log(JSON.stringify(odds[playerPropKey], null, 2).slice(0, 1500));
  }
  // Also dump one threePointersMade entry
  const tpmKeys = byStat.get("threePointersMade") ?? [];
  const tpmKey = tpmKeys.find((k) => k.split("-").length >= 5) ?? tpmKeys[0];
  if (tpmKey) {
    console.log(`\nFull example for "${tpmKey}":`);
    console.log(JSON.stringify(odds[tpmKey], null, 2).slice(0, 1500));
  }
})();
