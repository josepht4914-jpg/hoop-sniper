// Compare both directions of the NBA matchup data against our DB to
// determine whether our ingest has the defender/shooter roles swapped.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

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
  const p = new PrismaClient({ log: ["error"] });
  // Look up all Brunson-Edgecombe rows in our DB with their game info
  const brunson = await p.player.findFirst({ where: { lastName: "Brunson", firstName: "Jalen" }, select: { id: true } });
  const edgecombe = await p.player.findFirst({ where: { lastName: "Edgecombe" }, select: { id: true } });
  if (!brunson || !edgecombe) return;

  const allRows = await p.playerDefenderMatchup.findMany({
    where: { defenderId: edgecombe.id, shooterId: brunson.id },
    select: { game: { select: { externalId: true, date: true } }, partialPossessions: true, points: true, fga: true, fgm: true },
    orderBy: { game: { date: "asc" } },
  });
  console.log(`Found ${allRows.length} Edgecombe-Brunson rows in our DB:`);
  for (const r of allRows) {
    console.log(`  gameId=${r.game.externalId} date=${r.game.date.toISOString().slice(0,10)} poss=${r.partialPossessions.toFixed(1)} pts=${r.points} fga=${r.fga} fgm=${r.fgm}`);
  }

  // Use the most recent game for verification
  if (allRows.length === 0) return;
  const targetRow = allRows[allRows.length - 1];
  const gid = targetRow.game.externalId.replace(/^nbagame_/, "");
  console.log(`\nVerifying using game: ${gid} (${targetRow.game.date.toISOString().slice(0,10)})`);

  const url = `https://stats.nba.com/stats/boxscorematchupsv3?GameID=${gid}&LeagueID=00`;
  const res = await fetch(url, { headers: NBA_HEADERS });
  const json = (await res.json()) as { boxScoreMatchups?: { homeTeam?: { players?: Array<{ personId?: number; firstName?: string; familyName?: string; matchups?: Array<{ personId?: number; firstName?: string; familyName?: string; statistics?: Record<string, unknown> }> }> }; awayTeam?: { players?: Array<{ personId?: number; firstName?: string; familyName?: string; matchups?: Array<{ personId?: number; firstName?: string; familyName?: string; statistics?: Record<string, unknown> }> }> } } };

  const allPlayers = [
    ...(json.boxScoreMatchups?.homeTeam?.players ?? []),
    ...(json.boxScoreMatchups?.awayTeam?.players ?? []),
  ];

  const BRUNSON_ID = 1628973;
  const EDGECOMBE_ID = 1642845;

  // Direction 1: outer=Brunson, matchup=Edgecombe ("Brunson's matchups[]
  // contains Edgecombe" — interpretation: Brunson is offensive, Edgecombe defended)
  const brunsonOuter = allPlayers.find((p) => p.personId === BRUNSON_ID);
  const edgecombeAsDefender = brunsonOuter?.matchups?.find((m) => m.personId === EDGECOMBE_ID);
  console.log(`\n[Direction 1] Outer=Brunson, Matchup=Edgecombe:`);
  console.log(`  ${edgecombeAsDefender ? JSON.stringify(edgecombeAsDefender.statistics).slice(0, 250) : "NOT FOUND"}`);

  // Direction 2: outer=Edgecombe, matchup=Brunson
  const edgecombeOuter = allPlayers.find((p) => p.personId === EDGECOMBE_ID);
  const brunsonAsDefender = edgecombeOuter?.matchups?.find((m) => m.personId === BRUNSON_ID);
  console.log(`\n[Direction 2] Outer=Edgecombe, Matchup=Brunson:`);
  console.log(`  ${brunsonAsDefender ? JSON.stringify(brunsonAsDefender.statistics).slice(0, 250) : "NOT FOUND"}`);

  console.log(`\n[Our DB row for that game] defenderId=Edgecombe, shooterId=Brunson:`);
  console.log(`  poss=${targetRow.partialPossessions.toFixed(1)} pts=${targetRow.points} fga=${targetRow.fga} fgm=${targetRow.fgm}`);
  console.log(`\nWhichever direction's stats match ours determines the schema's actual meaning.`);

  await p.$disconnect();
})();
