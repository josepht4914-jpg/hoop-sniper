// User asks: why is McDaniels on Jokic at all? Gobert should be the
// primary. Let me check the raw per-game PlayerDefenderMatchup data
// from boxscorematchupsv3 to see what NBA actually attributes.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const mcd = await p.player.findFirst({
    where: { lastName: "McDaniels", firstName: "Jaden" },
    select: { id: true },
  });
  const gob = await p.player.findFirst({
    where: { lastName: "Gobert" },
    select: { id: true },
  });
  const jok = await p.player.findFirst({
    where: { lastName: "Jokić", firstName: "Nikola" },
    select: { id: true },
  });
  if (!mcd || !gob || !jok) {
    console.log("missing player");
    return;
  }

  // McDaniels guarding Jokic (per game)
  console.log(`=== McDaniels on Jokić (per-game from boxscorematchupsv3) ===`);
  const mcdRows = await p.playerDefenderMatchup.findMany({
    where: { defenderId: mcd.id, shooterId: jok.id },
    orderBy: { gameId: "asc" },
    select: {
      gameId: true,
      partialPossessions: true,
      matchupMinutes: true,
      fga: true,
      fgm: true,
      points: true,
      game: { select: { date: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } } },
    },
  });
  for (const r of mcdRows) {
    console.log(
      `  ${r.game.date.toISOString().slice(0, 10)}  ${r.game.awayTeam.abbreviation}@${r.game.homeTeam.abbreviation}  ` +
      `partPoss=${r.partialPossessions.toFixed(1)}  matchupMins=${r.matchupMinutes.toFixed(1)}  ` +
      `fga=${r.fga} fgm=${r.fgm} pts=${r.points}`,
    );
  }
  const mcdTotal = mcdRows.reduce(
    (a, r) => ({
      poss: a.poss + r.partialPossessions,
      mins: a.mins + r.matchupMinutes,
      pts: a.pts + r.points,
    }),
    { poss: 0, mins: 0, pts: 0 },
  );
  console.log(
    `  TOTAL: ${mcdTotal.poss.toFixed(1)} partial possessions, ${mcdTotal.mins.toFixed(1)} matchup minutes, ${mcdTotal.pts} pts allowed`,
  );

  // Same for Gobert vs Jokic, for comparison
  console.log(`\n=== Gobert on Jokić (per-game from boxscorematchupsv3) ===`);
  const gobRows = await p.playerDefenderMatchup.findMany({
    where: { defenderId: gob.id, shooterId: jok.id },
    orderBy: { gameId: "asc" },
    select: {
      gameId: true,
      partialPossessions: true,
      matchupMinutes: true,
      fga: true,
      fgm: true,
      points: true,
      game: { select: { date: true, homeTeam: { select: { abbreviation: true } }, awayTeam: { select: { abbreviation: true } } } },
    },
  });
  for (const r of gobRows) {
    console.log(
      `  ${r.game.date.toISOString().slice(0, 10)}  ${r.game.awayTeam.abbreviation}@${r.game.homeTeam.abbreviation}  ` +
      `partPoss=${r.partialPossessions.toFixed(1)}  matchupMins=${r.matchupMinutes.toFixed(1)}  ` +
      `fga=${r.fga} fgm=${r.fgm} pts=${r.points}`,
    );
  }
  const gobTotal = gobRows.reduce(
    (a, r) => ({
      poss: a.poss + r.partialPossessions,
      mins: a.mins + r.matchupMinutes,
      pts: a.pts + r.points,
    }),
    { poss: 0, mins: 0, pts: 0 },
  );
  console.log(
    `  TOTAL: ${gobTotal.poss.toFixed(1)} partial possessions, ${gobTotal.mins.toFixed(1)} matchup minutes, ${gobTotal.pts} pts allowed`,
  );

  // Per-game share comparison: in the same games, what % of Jokic
  // possessions did each guard?
  console.log(`\n=== Per-game share when MIN played DEN ===`);
  const gameIds = new Set([...mcdRows.map((r) => r.gameId), ...gobRows.map((r) => r.gameId)]);
  for (const gameId of [...gameIds].sort()) {
    const mcdRow = mcdRows.find((r) => r.gameId === gameId);
    const gobRow = gobRows.find((r) => r.gameId === gameId);
    // Total Jokic possessions guarded by ANY MIN player
    const allMin = await p.playerDefenderMatchup.findMany({
      where: { gameId, shooterId: jok.id },
      select: { partialPossessions: true, defender: { select: { lastName: true } } },
    });
    const totalGuarded = allMin.reduce((a, r) => a + r.partialPossessions, 0);
    const date = (mcdRow?.game.date ?? gobRow?.game.date)?.toISOString().slice(0, 10) ?? "?";
    console.log(`  ${date}  Total Jokic poss guarded by MIN: ${totalGuarded.toFixed(1)}`);
    for (const r of allMin.sort((a, b) => b.partialPossessions - a.partialPossessions)) {
      const pct = totalGuarded > 0 ? ((r.partialPossessions / totalGuarded) * 100).toFixed(0) : "—";
      console.log(`    ${r.defender.lastName.padEnd(15)}  ${r.partialPossessions.toFixed(1)} poss  (${pct}%)`);
    }
  }
  await p.$disconnect();
})();
