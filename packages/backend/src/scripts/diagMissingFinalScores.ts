// Look for any past games where our DB has homeScore=null but
// NBA boxscoresummaryv2 says Final. Patch them.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const NBA_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Referer": "https://stats.nba.com/",
  "Origin": "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Look at any game that's marked as past (date < now), in DB, but
  // homeScore is null. These are candidates for the "score-poll missed
  // the final tick" bug.
  const now = new Date();
  const candidates = await p.game.findMany({
    where: {
      date: { lt: now },
      homeScore: null,
    },
    select: {
      externalId: true,
      date: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
    orderBy: { date: "desc" },
    take: 30,
  });
  console.log(`Past games in DB with null score: ${candidates.length}`);
  for (const g of candidates.slice(0, 30)) {
    const gameId = g.externalId.replace(/^nbagame_/, "");
    let status = "?";
    let scores = "";
    try {
      const res = await fetch(
        `https://stats.nba.com/stats/boxscoresummaryv2?GameID=${gameId}`,
        { headers: NBA_HEADERS },
      );
      if (res.status === 200) {
        const json = (await res.json()) as { resultSets: Array<{ name: string; headers: string[]; rowSet: unknown[][] }> };
        const lineScore = json.resultSets.find((r) => r.name === "LineScore");
        if (lineScore) {
          const ptsIdx = lineScore.headers.indexOf("PTS");
          const teamAbbrIdx = lineScore.headers.indexOf("TEAM_ABBREVIATION");
          scores = lineScore.rowSet.map((row) => `${row[teamAbbrIdx]}=${row[ptsIdx]}`).join(" ");
        }
        const summary = json.resultSets.find((r) => r.name === "GameSummary");
        if (summary) {
          const statusIdx = summary.headers.indexOf("GAME_STATUS_TEXT");
          status = String(summary.rowSet[0]?.[statusIdx] ?? "?");
        }
      } else {
        status = `HTTP ${res.status}`;
      }
    } catch (e) {
      status = `ERR ${(e as Error).message.slice(0, 30)}`;
    }
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation}  ${gameId}  status=${status}  ${scores}`,
    );
    // Throttle to be polite to NBA endpoint
    await new Promise((r) => setTimeout(r, 300));
  }
  await p.$disconnect();
})();
