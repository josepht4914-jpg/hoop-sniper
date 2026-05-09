// Hit SGO directly with the user's key to see exactly why it stopped
// returning data.
import dotenv from "dotenv";
dotenv.config({ override: false });

(async () => {
  const apiKey = process.env.SGO_API_KEY;
  if (!apiKey) {
    console.log("SGO_API_KEY not set in env");
    return;
  }
  console.log(`Testing SGO with key prefix: ${apiKey.slice(0, 8)}...${apiKey.slice(-4)}`);

  const url =
    "https://api.sportsgameodds.com/v2/events/?leagueID=NBA&oddsAvailable=true";
  const res = await fetch(url, {
    headers: {
      "X-Api-Key": apiKey,
      "Accept": "application/json",
    },
  });
  console.log(`HTTP status:        ${res.status}`);
  console.log(`Content-Type:       ${res.headers.get("content-type")}`);
  console.log(`X-RateLimit-Limit:  ${res.headers.get("x-ratelimit-limit")}`);
  console.log(`X-RateLimit-Remaining: ${res.headers.get("x-ratelimit-remaining")}`);
  console.log(`X-RateLimit-Reset:  ${res.headers.get("x-ratelimit-reset")}`);
  // Some providers use object-quota headers
  console.log(`X-Quota-Used:       ${res.headers.get("x-quota-used")}`);
  console.log(`X-Quota-Limit:      ${res.headers.get("x-quota-limit")}`);
  console.log(`X-Quota-Remaining:  ${res.headers.get("x-quota-remaining")}`);

  const body = await res.text();
  if (res.status === 200) {
    type SgoEvent = {
      eventID?: string;
      teams?: { home?: { names?: { short?: string } }; away?: { names?: { short?: string } } };
      status?: { startsAt?: string };
      odds?: Record<string, unknown>;
    };
    const json = JSON.parse(body) as { data?: SgoEvent[]; success?: boolean; error?: string };
    console.log(`success: ${json.success}`);
    console.log(`events returned: ${json.data?.length ?? 0}`);
    for (const e of json.data ?? []) {
      const home = e.teams?.home?.names?.short ?? "?";
      const away = e.teams?.away?.names?.short ?? "?";
      const start = e.status?.startsAt ?? "?";
      const oddCount = e.odds ? Object.keys(e.odds).length : 0;
      const oddSample = e.odds ? Object.keys(e.odds).slice(0, 3) : [];
      console.log(`  ${start.slice(0, 16)}  ${away}@${home}  odds=${oddCount}  sample=${oddSample.join(",")}`);
    }
    // Hunt for a PLAYER prop entry — the parser keys on betTypeID="ou"
    // and (we believe) playerID. Show one example.
    const sample = json.data?.[0];
    if (sample?.odds) {
      const odds = sample.odds as Record<string, Record<string, unknown>>;
      const playerOuKey = Object.keys(odds).find((k) => {
        const o = odds[k];
        return o.betTypeID === "ou" && o.statEntityID && o.statEntityID !== "all" && o.statEntityID !== "home" && o.statEntityID !== "away";
      });
      if (playerOuKey) {
        console.log(`\nSample player-prop odds entry "${playerOuKey}":`);
        const o = odds[playerOuKey];
        // Print only the top-level scalar/structure fields so we can see
        // if `playerID` exists or only `statEntityID`.
        const fields = Object.keys(o).filter((k) => k !== "byBookmaker");
        for (const f of fields) {
          const v = o[f];
          const display = typeof v === "object" ? JSON.stringify(v).slice(0, 80) : String(v);
          console.log(`  ${f}: ${display}`);
        }
        console.log(`  byBookmaker keys: ${Object.keys((o.byBookmaker as object) ?? {}).slice(0, 3).join(", ")}...`);
        // Total odds entries with betTypeID="ou" + non-team statEntityID
        const playerOuCount = Object.values(odds).filter((o2) =>
          o2.betTypeID === "ou" && o2.statEntityID && !["all", "home", "away"].includes(String(o2.statEntityID))
        ).length;
        console.log(`\nTotal player-OU entries this event: ${playerOuCount}`);
        console.log(`Total odds entries with playerID field set: ${Object.values(odds).filter((o2) => "playerID" in o2 && o2.playerID).length}`);
      } else {
        console.log("\nNo player-prop odds found in sample event");
      }
    }
  } else {
    console.log(`body (first 800): ${body.slice(0, 800)}`);
  }
})();
