// Dump the raw structure of NBA's boxscorematchupsv3 response so we can
// figure out the right parsing logic.
import dotenv from "dotenv";
dotenv.config({ override: false });

const NBA_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://stats.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

(async () => {
  // Use the most recent NYK-PHI game (5/5/26)
  const gameId = "0042500211"; // need to find the right ID — try a few formats
  const tryIds = ["0042500212", "0042500211", "0022501450", "0022501451"];
  for (const gid of tryIds) {
    const url = `https://stats.nba.com/stats/boxscorematchupsv3?GameID=${gid}&LeagueID=00`;
    const res = await fetch(url, { headers: NBA_HEADERS });
    if (res.status !== 200) continue;
    const json = (await res.json()) as Record<string, unknown>;
    const top = Object.keys(json);
    console.log(`GameID ${gid} HTTP 200, top keys: ${top.join(", ")}`);
    if (json.boxScoreMatchups) {
      const bsm = json.boxScoreMatchups as Record<string, unknown>;
      console.log(`  boxScoreMatchups keys: ${Object.keys(bsm).join(", ")}`);
      const home = bsm.homeTeam as Record<string, unknown> | undefined;
      if (home) {
        const tcity = home.teamCity ?? "";
        const tname = home.teamName ?? "";
        console.log(`  home: ${tcity} ${tname}`);
        const players = home.players as Array<Record<string, unknown>> | undefined;
        if (players && players.length > 0) {
          console.log(`  home players keys (first one): ${Object.keys(players[0]).join(", ")}`);
          // Print first 3 players + their matchups structure
          for (const pl of players.slice(0, 2)) {
            const name = `${pl.firstName ?? ""} ${pl.familyName ?? ""}`.trim();
            const personId = pl.personId;
            const matchups = pl.matchups as Array<Record<string, unknown>> | undefined;
            console.log(`    ${name} (id=${personId})  matchups count=${matchups?.length ?? 0}`);
            if (matchups && matchups[0]) {
              console.log(`      matchup keys: ${Object.keys(matchups[0]).join(", ")}`);
              console.log(`      sample: ${JSON.stringify(matchups[0]).slice(0, 300)}`);
            }
          }
        }
      }
    }
    break; // only first valid response
  }
})();
