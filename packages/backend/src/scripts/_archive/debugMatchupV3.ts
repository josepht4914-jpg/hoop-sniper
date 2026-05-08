import dotenv from "dotenv";
dotenv.config({ override: true });

const STATS_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
  Connection: "keep-alive",
};

(async () => {
  const url =
    "https://stats.nba.com/stats/boxscorematchupsv3?GameID=0022501099&LeagueID=00&endPeriod=10&startPeriod=1";
  const res = await fetch(url, { headers: STATS_HEADERS });
  console.log("status:", res.status);
  const text = await res.text();
  console.log("size:", text.length);
  console.log("first 1500 chars:");
  console.log(text.slice(0, 1500));
  console.log("---");
  // Also try parsing top-level keys
  try {
    const j = JSON.parse(text);
    console.log("top keys:", Object.keys(j));
    if (j.resultSets) {
      console.log("resultSets[0].name:", j.resultSets[0]?.name);
      console.log("resultSets[0].headers:", j.resultSets[0]?.headers?.slice(0, 12));
      console.log("resultSets[0] rowCount:", j.resultSets[0]?.rowSet?.length);
      console.log("first row:", j.resultSets[0]?.rowSet?.[0]);
    }
  } catch (e) {
    console.log("parse error:", (e as Error).message);
  }
})();
