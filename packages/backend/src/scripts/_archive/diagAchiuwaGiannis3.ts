// Try the REVERSE pair direction: Giannis defending Achiuwa.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const giannis = await p.player.findFirst({
    where: { lastName: "Antetokounmpo", firstName: "Giannis" },
    select: { id: true, teamId: true },
  });
  const achiuwa = await p.player.findFirst({
    where: { lastName: "Achiuwa" },
    select: { id: true, teamId: true },
  });
  if (!giannis || !achiuwa) return;

  // Direction 1: Achiuwa shooting, Giannis defending
  console.log("=== Direction 1: Achiuwa SHOOTS, Giannis DEFENDS ===");
  const achVsG = await p.playerDefenderMatchup.findMany({
    where: { shooterId: achiuwa.id, defenderId: giannis.id },
    select: {
      fga: true, fgm: true, points: true, partialPossessions: true,
      threesAttempted: true, threesMade: true,
      game: { select: { date: true, externalId: true,
        homeTeam: { select: { abbreviation: true } },
        awayTeam: { select: { abbreviation: true } },
      } },
    },
    orderBy: { game: { date: "desc" } },
  });
  let f = 0, m = 0, p3a = 0, p3m = 0, pp = 0, pts = 0;
  for (const r of achVsG) {
    f += r.fga; m += r.fgm; p3a += r.threesAttempted; p3m += r.threesMade;
    pp += r.partialPossessions; pts += r.points;
    console.log(`  ${r.game.date.toISOString().slice(0,10)} ${r.game.awayTeam.abbreviation}@${r.game.homeTeam.abbreviation}  fga=${r.fga} fgm=${r.fgm} 3pa=${r.threesAttempted} 3pm=${r.threesMade} pts=${r.points} pp=${r.partialPossessions.toFixed(2)}`);
  }
  console.log(`  TOTAL: n=${achVsG.length} fga=${f} fgm=${m} 3pa=${p3a} 3pm=${p3m} pts=${pts} pp=${pp.toFixed(2)}`);

  // Direct Shot.defenderId
  const directShots = await p.shot.findMany({
    where: { playerId: achiuwa.id, defenderId: giannis.id },
    select: { made: true, shotType: true },
  });
  console.log(`\n  Shot.defenderId direct (Giannis as Achiuwa's defender): ${directShots.length} (made=${directShots.filter(s=>s.made).length})`);

  // Direction 2 (mirror, just to be sure)
  const gVsAch = await p.playerDefenderMatchup.findMany({
    where: { shooterId: giannis.id, defenderId: achiuwa.id },
    select: { fga: true, fgm: true, points: true, partialPossessions: true },
  });
  const totG = gVsAch.reduce((s, r) => ({
    fga: s.fga + r.fga, fgm: s.fgm + r.fgm, pts: s.pts + r.points, pp: s.pp + r.partialPossessions,
  }), { fga: 0, fgm: 0, pts: 0, pp: 0 });
  console.log(`\n=== Direction 2 (mirror): Giannis SHOOTS, Achiuwa DEFENDS ===`);
  console.log(`  TOTAL: n=${gVsAch.length} fga=${totG.fga} fgm=${totG.fgm} pts=${totG.pts} pp=${totG.pp.toFixed(2)}`);

  await p.$disconnect();
})();
