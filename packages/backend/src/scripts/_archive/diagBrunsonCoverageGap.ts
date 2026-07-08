// Where are the missing 56% of Brunson's possessions vs PHI?
// Check the raw PlayerDefenderMatchup table (not the DSE aggregate)
// to see ALL defenders, including below-threshold ones.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const brunson = await p.player.findFirst({
    where: { lastName: "Brunson", firstName: "Jalen" },
    select: { id: true },
  });
  if (!brunson) return;
  const phi = await p.team.findFirst({ where: { abbreviation: "PHI" }, select: { id: true } });
  if (!phi) return;

  // Find all NYK-PHI games Brunson played in
  const brunsonLogs = await p.playerGameLog.findMany({
    where: {
      playerId: brunson.id,
      OR: [
        { game: { homeTeamId: phi.id } },
        { game: { awayTeamId: phi.id } },
      ],
    },
    select: {
      gameId: true,
      points: true,
      minutes: true,
      game: { select: { date: true } },
    },
    orderBy: { game: { date: "desc" } },
  });
  console.log(`Brunson games vs PHI: ${brunsonLogs.length}`);

  // For each, show ALL defenders that matched up against him from PHI
  for (const log of brunsonLogs.slice(0, 6)) {
    console.log(`\n=== ${log.game.date.toISOString().slice(0, 10)} (Brunson ${log.points} pts in ${log.minutes.toFixed(1)} min) ===`);
    const matchups = await p.playerDefenderMatchup.findMany({
      where: {
        gameId: log.gameId,
        shooterId: brunson.id,
        defender: { teamId: phi.id },
      },
      select: {
        partialPossessions: true,
        matchupMinutes: true,
        defender: { select: { firstName: true, lastName: true, position: true } },
      },
      orderBy: { partialPossessions: "desc" },
    });
    let totalPoss = 0;
    let totalMins = 0;
    for (const m of matchups) {
      console.log(
        `  ${(m.defender.firstName + " " + m.defender.lastName).padEnd(22)}  ${(m.defender.position ?? "?").padStart(4)}  poss=${m.partialPossessions.toFixed(1).padStart(5)}  mins=${m.matchupMinutes.toFixed(1).padStart(5)}`,
      );
      totalPoss += m.partialPossessions;
      totalMins += m.matchupMinutes;
    }
    console.log(`  TOTAL covered:  poss=${totalPoss.toFixed(1)}  mins=${totalMins.toFixed(1)}`);
    console.log(`  (Brunson played ${log.minutes.toFixed(1)} min total → ${(totalMins / log.minutes * 100).toFixed(0)}% of his minutes are in matchupv3)`);
  }

  // Aggregate across all games — total raw partial possessions (without DSE threshold filtering)
  console.log(`\n=== Aggregate across all PHI games ===`);
  const allMatchups = await p.playerDefenderMatchup.findMany({
    where: {
      shooterId: brunson.id,
      defender: { teamId: phi.id },
    },
    select: {
      partialPossessions: true,
      matchupMinutes: true,
      gameId: true,
      defender: { select: { firstName: true, lastName: true } },
    },
  });
  // Group by defender
  const byDef = new Map<string, { poss: number; mins: number; games: Set<string>; name: string }>();
  for (const m of allMatchups) {
    const name = `${m.defender.firstName} ${m.defender.lastName}`;
    const cur = byDef.get(name) ?? { poss: 0, mins: 0, games: new Set<string>(), name };
    cur.poss += m.partialPossessions;
    cur.mins += m.matchupMinutes;
    cur.games.add(m.gameId);
    byDef.set(name, cur);
  }
  const sorted = [...byDef.values()].sort((a, b) => b.poss - a.poss);
  console.log(`Total PHI defenders matched up vs Brunson across all games: ${sorted.length}`);
  console.log(`(threshold for inclusion in DSE table: ≥ 10 partial possessions across all games)`);
  let totalPoss = 0;
  let aboveThreshold = 0;
  let belowThreshold = 0;
  for (const d of sorted) {
    const inDse = d.poss >= 10;
    const tag = inDse ? "✓" : "✗";
    if (inDse) aboveThreshold += d.poss;
    else belowThreshold += d.poss;
    totalPoss += d.poss;
    console.log(
      `  ${tag} ${d.name.padEnd(22)}  total_poss=${d.poss.toFixed(1).padStart(6)}  total_mins=${d.mins.toFixed(1).padStart(5)}  games=${d.games.size}`,
    );
  }
  console.log(`\n  Above DSE threshold (≥10 poss): ${aboveThreshold.toFixed(1)} possessions across ${sorted.filter((s) => s.poss >= 10).length} defenders`);
  console.log(`  Below DSE threshold (<10 poss): ${belowThreshold.toFixed(1)} possessions across ${sorted.filter((s) => s.poss < 10).length} defenders (currently EXCLUDED)`);
  console.log(`  TOTAL matchupv3 coverage:        ${totalPoss.toFixed(1)} possessions over ${brunsonLogs.length} games = ${(totalPoss / brunsonLogs.length).toFixed(1)} poss/game avg`);
  console.log(`  Brunson's typical total poss/game ≈ 50, so the above is ${((totalPoss / brunsonLogs.length / 50) * 100).toFixed(0)}% of his on-ball touches`);

  await p.$disconnect();
})();
