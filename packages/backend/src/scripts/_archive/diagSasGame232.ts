// Why does nbagame_0042500232 (SAS 5/6 game) have no scores in DB
// when today is 5/8? Was it ingested and the result not pulled, or
// not ingested at all? What does NBA's boxscoresummaryv2 say?
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const game = await p.game.findFirst({
    where: { externalId: "nbagame_0042500232" },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  if (!game) {
    console.log("game not in DB");
    return;
  }
  console.log(`Game ${game.externalId} (${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation})`);
  console.log(`  date:       ${game.date.toISOString()}`);
  console.log(`  homeScore:  ${game.homeScore}`);
  console.log(`  awayScore:  ${game.awayScore}`);
  console.log(`  createdAt:  ${game.createdAt.toISOString()}`);
  console.log(`  updatedAt:  ${game.updatedAt.toISOString()}`);

  // Check NBA's boxscoresummaryv2 to see if game has finished
  const url = `https://stats.nba.com/stats/boxscoresummaryv2?GameID=0042500232`;
  console.log(`\nFetching ${url} ...`);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://stats.nba.com/",
        "Origin": "https://www.nba.com",
        "x-nba-stats-origin": "stats",
        "x-nba-stats-token": "true",
      },
    });
    console.log(`  status: ${res.status}`);
    const json = (await res.json()) as { resultSets: Array<{ name: string; headers: string[]; rowSet: unknown[][] }> };
    const lineScore = json.resultSets.find((r) => r.name === "LineScore");
    if (lineScore) {
      const ptsIdx = lineScore.headers.indexOf("PTS");
      const teamCityIdx = lineScore.headers.indexOf("TEAM_CITY_NAME");
      const teamAbbrIdx = lineScore.headers.indexOf("TEAM_ABBREVIATION");
      for (const row of lineScore.rowSet) {
        console.log(`    ${row[teamAbbrIdx]} (${row[teamCityIdx]}) → ${row[ptsIdx]} PTS`);
      }
    }
    const summary = json.resultSets.find((r) => r.name === "GameSummary");
    if (summary) {
      const statusIdx = summary.headers.indexOf("GAME_STATUS_TEXT");
      console.log(`  GAME_STATUS_TEXT: ${summary.rowSet[0]?.[statusIdx]}`);
    }
  } catch (e) {
    console.log(`  ERROR: ${(e as Error).message}`);
  }

  await p.$disconnect();
})();
