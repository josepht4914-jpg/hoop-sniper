// For each game where our PlayerDefenderMatchup table has Edgecombe-
// on-Brunson, hit NBA's boxscorematchupsv3 endpoint directly and
// compare numbers row-by-row. Catches any ingest bugs / hallucination.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const NBA_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://stats.nba.com/",
  Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const brunson = await p.player.findFirst({
    where: { lastName: "Brunson", firstName: "Jalen" },
    select: { id: true, externalId: true },
  });
  const edgecombe = await p.player.findFirst({
    where: { lastName: "Edgecombe" },
    select: { id: true, externalId: true, firstName: true, lastName: true },
  });
  if (!brunson || !edgecombe) {
    console.log("missing player");
    return;
  }
  console.log(`Brunson externalId:   ${brunson.externalId}`);
  console.log(`Edgecombe externalId: ${edgecombe.externalId}\n`);

  const ourRows = await p.playerDefenderMatchup.findMany({
    where: { shooterId: brunson.id, defenderId: edgecombe.id },
    select: {
      gameId: true,
      partialPossessions: true,
      matchupMinutes: true,
      fga: true,
      fgm: true,
      points: true,
      threesAttempted: true,
      threesMade: true,
      assists: true,
      game: { select: { externalId: true, date: true } },
    },
    orderBy: { game: { date: "asc" } },
  });

  console.log(
    `Verifying ${ourRows.length} of our rows against NBA's boxscorematchupsv3 endpoint:\n`,
  );
  // externalId is `nba_player_1628973` — strip the full prefix to get raw NBA personId
  const brunsonNbaId = brunson.externalId.replace(/^nba_player_/, "");
  const edgecombeNbaId = edgecombe.externalId.replace(/^nba_player_/, "");
  console.log(`Stripped IDs — Brunson: ${brunsonNbaId}, Edgecombe: ${edgecombeNbaId}\n`);

  let mismatches = 0;
  for (const ours of ourRows) {
    const gameId = ours.game.externalId.replace(/^nbagame_/, "");
    const url = `https://stats.nba.com/stats/boxscorematchupsv3?GameID=${gameId}&LeagueID=00`;
    let nbaData: { matchups?: Array<{ defPersonId?: number; offPersonId?: number; partialPossessions?: number; matchupMinutes?: string; matchupFieldGoalsAttempted?: number; matchupFieldGoalsMade?: number; playerPoints?: number; matchupThreePointersAttempted?: number; matchupThreePointersMade?: number; matchupAssists?: number }> } | null = null;
    try {
      const res = await fetch(url, { headers: NBA_HEADERS });
      if (res.status !== 200) {
        console.log(`  ${ours.game.date.toISOString().slice(0, 10)}  HTTP ${res.status} — skip`);
        continue;
      }
      const json = (await res.json()) as { boxScoreMatchups?: { homeTeam?: { players?: Array<{ personId?: number; matchups?: Array<{ personId?: number; statistics?: Record<string, unknown> }> }> }; awayTeam?: { players?: Array<{ personId?: number; matchups?: Array<{ personId?: number; statistics?: Record<string, unknown> }> }> } } };
      // Per ingest docs: outer player = DEFENDER, matchup.personId =
      // OFFENSIVE player. So our row "defenderId=Edgecombe,
      // shooterId=Brunson" maps to NBA's outer=Edgecombe with Brunson
      // in his matchups list.
      const allOuterPlayers = [
        ...(json.boxScoreMatchups?.homeTeam?.players ?? []),
        ...(json.boxScoreMatchups?.awayTeam?.players ?? []),
      ];
      const edgecombeOuter = allOuterPlayers.find((pl) => pl.personId === Number(edgecombeNbaId));
      if (!edgecombeOuter) {
        console.log(`  ${ours.game.date.toISOString().slice(0, 10)}  NBA data: Edgecombe not found in player roster`);
        mismatches++;
        continue;
      }
      const brunsonMatchupEntry = (edgecombeOuter.matchups ?? []).find(
        (m) => m.personId === Number(brunsonNbaId),
      );
      if (!brunsonMatchupEntry || !brunsonMatchupEntry.statistics) {
        console.log(`  ${ours.game.date.toISOString().slice(0, 10)}  NBA data: Brunson not in Edgecombe's matchup list`);
        mismatches++;
        continue;
      }
      const stats = brunsonMatchupEntry.statistics as {
        partialPossessions?: number;
        matchupMinutes?: string;
        matchupFieldGoalsAttempted?: number;
        matchupFieldGoalsMade?: number;
        playerPoints?: number;
        matchupThreePointersAttempted?: number;
        matchupThreePointersMade?: number;
        matchupAssists?: number;
      };
      const brunsonMatchup = stats;
      // Convert NBA's matchupMinutes string ("PT05M30.00S" or "5:30") to decimal minutes
      const minStr = brunsonMatchup.matchupMinutes ?? "0";
      let nbaMinutes = 0;
      if (minStr.startsWith("PT")) {
        const m = minStr.match(/PT(\d+)M([\d.]+)S/);
        if (m) nbaMinutes = parseInt(m[1], 10) + parseFloat(m[2]) / 60;
      } else if (minStr.includes(":")) {
        const [m, s] = minStr.split(":").map(Number);
        nbaMinutes = m + s / 60;
      } else {
        nbaMinutes = parseFloat(minStr);
      }
      const nbaPoss = brunsonMatchup.partialPossessions ?? 0;
      const nbaFga = brunsonMatchup.matchupFieldGoalsAttempted ?? 0;
      const nbaFgm = brunsonMatchup.matchupFieldGoalsMade ?? 0;
      const nbaPts = brunsonMatchup.playerPoints ?? 0;
      const nba3a = brunsonMatchup.matchupThreePointersAttempted ?? 0;
      const nba3m = brunsonMatchup.matchupThreePointersMade ?? 0;
      const nbaAst = brunsonMatchup.matchupAssists ?? 0;

      const issues: string[] = [];
      if (Math.abs(nbaPoss - ours.partialPossessions) > 0.1) issues.push(`poss: ours=${ours.partialPossessions.toFixed(1)} nba=${nbaPoss.toFixed(1)}`);
      if (Math.abs(nbaMinutes - ours.matchupMinutes) > 0.05) issues.push(`mins: ours=${ours.matchupMinutes.toFixed(2)} nba=${nbaMinutes.toFixed(2)}`);
      if (nbaFga !== ours.fga) issues.push(`fga: ours=${ours.fga} nba=${nbaFga}`);
      if (nbaFgm !== ours.fgm) issues.push(`fgm: ours=${ours.fgm} nba=${nbaFgm}`);
      if (nbaPts !== ours.points) issues.push(`pts: ours=${ours.points} nba=${nbaPts}`);
      if (nba3a !== ours.threesAttempted) issues.push(`3a: ours=${ours.threesAttempted} nba=${nba3a}`);
      if (nba3m !== ours.threesMade) issues.push(`3m: ours=${ours.threesMade} nba=${nba3m}`);
      if (nbaAst !== ours.assists) issues.push(`ast: ours=${ours.assists} nba=${nbaAst}`);

      if (issues.length === 0) {
        console.log(
          `  ✓ ${ours.game.date.toISOString().slice(0, 10)}  poss=${ours.partialPossessions.toFixed(1)}  mins=${ours.matchupMinutes.toFixed(1)}  fga=${ours.fga} fgm=${ours.fgm} pts=${ours.points} 3a=${ours.threesAttempted} 3m=${ours.threesMade}`,
        );
      } else {
        console.log(`  ✗ ${ours.game.date.toISOString().slice(0, 10)}  MISMATCH: ${issues.join("; ")}`);
        mismatches++;
      }
    } catch (e) {
      console.log(`  ${ours.game.date.toISOString().slice(0, 10)}  ERR: ${(e as Error).message}`);
    }
    // Be polite — 500ms throttle
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`\n${mismatches === 0 ? "✓ ALL ROWS MATCH NBA SOURCE" : `✗ ${mismatches} mismatch(es) found`}`);
  await p.$disconnect();
})();
