// One-shot diagnostic for two reported bugs:
//   1. SGA "season average 26.8 PRA" claim in projection prose. Reality
//      is ~44 PRA (33+5+6). Confirms whether the upstream PlayerStats
//      row is stale or whether the LLM hallucinated.
//   2. Achiuwa-vs-Antetokounmpo defender matchup shows 10 shots / 7 made
//      but the shot chart shows only 3. Confirms whether the aggregator
//      is over-counting via partial-possession assignment or via
//      recency-weighting that rounds up.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // ---- Bug 1: SGA season baseline ----
  console.log("=== BUG 1: Shai Gilgeous-Alexander season baseline ===\n");
  const sga = await p.player.findFirst({
    where: {
      OR: [
        { firstName: "Shai", lastName: { contains: "Gilgeous" } },
        { lastName: "Gilgeous-Alexander" },
      ],
    },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!sga) {
    console.log("  Could not find SGA in player table");
  } else {
    console.log(`  Player: ${sga.firstName} ${sga.lastName} (${sga.id})`);
    const stats = await p.playerStats.findMany({
      where: { playerId: sga.id },
      orderBy: { scope: "asc" },
      select: {
        scope: true,
        gamesPlayed: true,
        pointsPerGame: true,
        reboundsPerGame: true,
        assistsPerGame: true,
        threesMadePerGame: true,
        minutesPerGame: true,
      },
    });
    if (stats.length === 0) {
      console.log("  NO PlayerStats rows for SGA. Ingest may be missing.");
    } else {
      console.log(`  Found ${stats.length} PlayerStats rows:`);
      for (const s of stats) {
        const pra = s.pointsPerGame + s.reboundsPerGame + s.assistsPerGame;
        console.log(
          `    scope=${s.scope.padEnd(8)} g=${String(s.gamesPlayed).padStart(3)} pts=${s.pointsPerGame.toFixed(1).padStart(5)} reb=${s.reboundsPerGame.toFixed(1)} ast=${s.assistsPerGame.toFixed(1)} mpg=${s.minutesPerGame.toFixed(1)} → PRA=${pra.toFixed(1)}`,
        );
      }
    }
    // Recent game logs to compute actual PRA
    const recent = await p.playerGameLog.findMany({
      where: { playerId: sga.id, game: { date: { lt: new Date() } } },
      orderBy: { game: { date: "desc" } },
      take: 30,
      select: {
        points: true,
        rebounds: true,
        assists: true,
        minutes: true,
        game: { select: { date: true } },
      },
    });
    console.log(`\n  Last 30 game logs (most recent first):`);
    let pSum = 0, rSum = 0, aSum = 0, mSum = 0;
    for (const g of recent) {
      pSum += g.points; rSum += g.rebounds; aSum += g.assists; mSum += g.minutes;
    }
    if (recent.length > 0) {
      console.log(
        `    L${recent.length} avg: pts=${(pSum/recent.length).toFixed(1)} reb=${(rSum/recent.length).toFixed(1)} ast=${(aSum/recent.length).toFixed(1)} min=${(mSum/recent.length).toFixed(1)} PRA=${((pSum+rSum+aSum)/recent.length).toFixed(1)}`,
      );
    }
  }

  // ---- Bug 2: Achiuwa vs Antetokounmpo defender matchup ----
  console.log("\n=== BUG 2: Achiuwa vs Antetokounmpo defender matchup ===\n");
  const giannis = await p.player.findFirst({
    where: { lastName: "Antetokounmpo", firstName: "Giannis" },
    select: { id: true, firstName: true, lastName: true },
  });
  const achiuwa = await p.player.findFirst({
    where: { lastName: "Achiuwa" },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!giannis || !achiuwa) {
    console.log("  Could not find one or both players");
    console.log(`    Giannis: ${giannis ? "found" : "MISSING"}`);
    console.log(`    Achiuwa: ${achiuwa ? "found" : "MISSING"}`);
  } else {
    console.log(`  Giannis: ${giannis.id}`);
    console.log(`  Achiuwa: ${achiuwa.id}\n`);
    // Aggregator row
    const agg = await p.defenderShooterEffect.findFirst({
      where: { defenderId: achiuwa.id, shooterId: giannis.id },
      select: {
        partialPossessions: true,
        fga: true,
        fgm: true,
        points: true,
        threesAttempted: true,
        threesMade: true,
        samples: true,
        computedAt: true,
      },
    });
    if (!agg) {
      console.log("  No DefenderShooterEffect row for this pair.");
    } else {
      console.log("  DefenderShooterEffect aggregator row (PERSISTED):");
      console.log(`    partialPossessions: ${agg.partialPossessions.toFixed(2)}`);
      console.log(`    fga: ${agg.fga}  fgm: ${agg.fgm}  points: ${agg.points}`);
      console.log(`    threesAttempted: ${agg.threesAttempted}  threesMade: ${agg.threesMade}`);
      console.log(`    samples: ${agg.samples.toFixed(2)}`);
      console.log(`    computedAt: ${agg.computedAt.toISOString()}`);
    }

    // Per-game raw matchup rows
    const raw = await p.playerDefenderMatchup.findMany({
      where: { defenderId: achiuwa.id, shooterId: giannis.id },
      orderBy: { game: { date: "desc" } },
      select: {
        gameId: true,
        partialPossessions: true,
        fga: true,
        fgm: true,
        points: true,
        threesAttempted: true,
        threesMade: true,
        game: { select: { date: true } },
      },
    });
    console.log(`\n  PlayerDefenderMatchup raw per-game rows (n=${raw.length}):`);
    let totalPP = 0, totalFga = 0, totalFgm = 0;
    for (const r of raw) {
      console.log(
        `    ${r.game.date.toISOString().slice(0,10)}  pp=${r.partialPossessions.toFixed(2)}  fga=${r.fga}  fgm=${r.fgm}  pts=${r.points}  3pa=${r.threesAttempted}  3pm=${r.threesMade}`,
      );
      totalPP += r.partialPossessions; totalFga += r.fga; totalFgm += r.fgm;
    }
    console.log(`  RAW TOTALS:  partialPossessions=${totalPP.toFixed(2)}  fga=${totalFga}  fgm=${totalFgm}`);

    // Compare to actual Shot rows (the chart's source of truth)
    const giannisShotsVsAchiuwa = await p.shot.count({
      where: {
        playerId: giannis.id,
        defenderId: achiuwa.id,
      },
    });
    const giannisShotsVsAchiuwaMade = await p.shot.count({
      where: {
        playerId: giannis.id,
        defenderId: achiuwa.id,
        made: true,
      },
    });
    console.log(`\n  Shot table (the shot chart's source):`);
    console.log(`    total Giannis shots with Achiuwa as listed defender: ${giannisShotsVsAchiuwa}`);
    console.log(`    of which made: ${giannisShotsVsAchiuwaMade}`);

    if (raw.length > 0 && giannisShotsVsAchiuwa !== totalFga) {
      console.log(
        `\n  ⚠ MISMATCH: aggregator fga=${totalFga} but Shot.defenderId rows=${giannisShotsVsAchiuwa}`,
      );
      console.log(`    Likely cause: matchup ingest counts via partial-possession assignment`);
      console.log(`    (one shot can be counted across multiple defenders), while Shot.defenderId`);
      console.log(`    is the closest defender at moment of release. Aggregator over-counts.`);
    }
  }

  await p.$disconnect();
})();
