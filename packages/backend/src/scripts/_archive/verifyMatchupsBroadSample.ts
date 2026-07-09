// Broader sample: pick 30 random PlayerDefenderMatchup rows across
// different (defender, shooter) pairs and games and verify each
// against NBA's boxscorematchupsv3 source.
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

const SAMPLE_SIZE = 30;

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Random sample, with constraint: minimum 5 partial possessions so
  // we're checking meaningful matchups, not dust.
  const total = await p.playerDefenderMatchup.count({
    where: { partialPossessions: { gte: 5 } },
  });
  console.log(`Total non-dust matchup rows: ${total}`);
  console.log(`Sampling ${SAMPLE_SIZE} for verification...\n`);

  // Sample across different games for true diversity. Pick 30 distinct
  // gameIds, then pull 1 random matchup row from each. This avoids the
  // clustering problem of sequential offset sampling.
  const distinctGames = await p.playerDefenderMatchup.findMany({
    where: { partialPossessions: { gte: 5 } },
    distinct: ["gameId"],
    select: { gameId: true },
    take: 1000, // upper bound — we'll random-sample from this
  });
  const shuffled = distinctGames.sort(() => Math.random() - 0.5).slice(0, SAMPLE_SIZE);
  const sampled = [];
  for (const g of shuffled) {
    const row = await p.playerDefenderMatchup.findFirst({
      where: { gameId: g.gameId, partialPossessions: { gte: 5 } },
      select: {
      partialPossessions: true,
      matchupMinutes: true,
      points: true,
      fga: true,
      fgm: true,
      threesAttempted: true,
      threesMade: true,
      assists: true,
      defender: { select: { externalId: true, lastName: true } },
      shooter: { select: { externalId: true, lastName: true } },
      game: { select: { externalId: true, date: true } },
    },
  });
  if (row) sampled.push(row);
  }

  let matches = 0;
  let mismatches = 0;
  let cantVerify = 0;
  const mismatchDetails: string[] = [];

  for (const ours of sampled) {
    const gid = ours.game.externalId.replace(/^nbagame_/, "");
    const defNba = ours.defender.externalId.replace(/^nba_player_/, "");
    const shoNba = ours.shooter.externalId.replace(/^nba_player_/, "");
    const pair = `${ours.defender.lastName}→${ours.shooter.lastName}`;
    const date = ours.game.date.toISOString().slice(0, 10);

    try {
      const url = `https://stats.nba.com/stats/boxscorematchupsv3?GameID=${gid}&LeagueID=00`;
      const res = await fetch(url, { headers: NBA_HEADERS });
      if (res.status !== 200) {
        cantVerify++;
        console.log(`  ?  ${date}  ${pair.padEnd(30)}  HTTP ${res.status}`);
        continue;
      }
      const json = (await res.json()) as { boxScoreMatchups?: { homeTeam?: { players?: Array<{ personId?: number; matchups?: Array<{ personId?: number; statistics?: Record<string, unknown> }> }> }; awayTeam?: { players?: Array<{ personId?: number; matchups?: Array<{ personId?: number; statistics?: Record<string, unknown> }> }> } } };
      const allOuter = [
        ...(json.boxScoreMatchups?.homeTeam?.players ?? []),
        ...(json.boxScoreMatchups?.awayTeam?.players ?? []),
      ];
      const defOuter = allOuter.find((pl) => pl.personId === Number(defNba));
      if (!defOuter) {
        cantVerify++;
        console.log(`  ?  ${date}  ${pair.padEnd(30)}  defender not in NBA roster`);
        continue;
      }
      const matchupEntry = (defOuter.matchups ?? []).find((m) => m.personId === Number(shoNba));
      if (!matchupEntry || !matchupEntry.statistics) {
        cantVerify++;
        console.log(`  ?  ${date}  ${pair.padEnd(30)}  shooter not in defender's matchups`);
        continue;
      }
      const s = matchupEntry.statistics as {
        partialPossessions?: number;
        matchupMinutes?: string;
        playerPoints?: number;
        matchupFieldGoalsAttempted?: number;
        matchupFieldGoalsMade?: number;
        matchupThreePointersAttempted?: number;
        matchupThreePointersMade?: number;
        matchupAssists?: number;
      };
      // Parse NBA's matchupMinutes "MM:SS"
      let nbaMins = 0;
      const minStr = s.matchupMinutes ?? "0";
      if (minStr.includes(":")) {
        const [m, sec] = minStr.split(":").map(Number);
        nbaMins = m + sec / 60;
      }
      const issues: string[] = [];
      if (Math.abs((s.partialPossessions ?? 0) - ours.partialPossessions) > 0.1) {
        issues.push(`poss: ${ours.partialPossessions.toFixed(1)} vs ${(s.partialPossessions ?? 0).toFixed(1)}`);
      }
      if (Math.abs(nbaMins - ours.matchupMinutes) > 0.05) {
        issues.push(`mins: ${ours.matchupMinutes.toFixed(2)} vs ${nbaMins.toFixed(2)}`);
      }
      if ((s.matchupFieldGoalsAttempted ?? 0) !== ours.fga) issues.push(`fga: ${ours.fga} vs ${s.matchupFieldGoalsAttempted ?? 0}`);
      if ((s.matchupFieldGoalsMade ?? 0) !== ours.fgm) issues.push(`fgm: ${ours.fgm} vs ${s.matchupFieldGoalsMade ?? 0}`);
      if ((s.playerPoints ?? 0) !== ours.points) issues.push(`pts: ${ours.points} vs ${s.playerPoints ?? 0}`);
      if ((s.matchupThreePointersAttempted ?? 0) !== ours.threesAttempted) issues.push(`3a: ${ours.threesAttempted} vs ${s.matchupThreePointersAttempted ?? 0}`);
      if ((s.matchupThreePointersMade ?? 0) !== ours.threesMade) issues.push(`3m: ${ours.threesMade} vs ${s.matchupThreePointersMade ?? 0}`);
      if ((s.matchupAssists ?? 0) !== ours.assists) issues.push(`ast: ${ours.assists} vs ${s.matchupAssists ?? 0}`);

      if (issues.length === 0) {
        matches++;
        console.log(`  ✓  ${date}  ${pair.padEnd(30)}  poss=${ours.partialPossessions.toFixed(1)} pts=${ours.points}`);
      } else {
        mismatches++;
        const detail = `  ✗  ${date}  ${pair.padEnd(30)}  ${issues.join("; ")}`;
        console.log(detail);
        mismatchDetails.push(detail);
      }
    } catch (e) {
      cantVerify++;
      console.log(`  ?  ${date}  ${pair.padEnd(30)}  ERR: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  console.log(`\n=== Summary ===`);
  console.log(`  Matches:      ${matches} / ${SAMPLE_SIZE}`);
  console.log(`  Mismatches:   ${mismatches} / ${SAMPLE_SIZE}`);
  console.log(`  Couldn't verify: ${cantVerify} / ${SAMPLE_SIZE}`);
  if (mismatches > 0) {
    console.log(`\n=== Mismatch details (for triage) ===`);
    for (const d of mismatchDetails) console.log(d);
  }
  await p.$disconnect();
})();
