// Confirm the garbage-time filter is dropping legitimate primary-
// defender data. Walk every Embiid PDM row, mark which would be
// dropped by current filter rules.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const embiid = await p.player.findFirst({ where: { lastName: "Embiid" }, select: { id: true } });
  const mitch = await p.player.findFirst({
    where: { firstName: "Mitchell", lastName: "Robinson" },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!embiid || !mitch) throw new Error("missing");
  console.log(`Mitchell Robinson PDM rows for Embiid:`);
  const pdm = await p.playerDefenderMatchup.findMany({
    where: { shooterId: embiid.id, defenderId: mitch.id },
    include: { game: { select: { date: true, homeScore: true, awayScore: true } } },
  });
  for (const r of pdm) {
    const margin =
      r.game.homeScore != null && r.game.awayScore != null
        ? Math.abs(r.game.homeScore - r.game.awayScore)
        : 0;
    const mins = r.matchupMinutes ?? 0;
    const blowoutFiltered = margin > 20 && mins < 8;
    const trivialFiltered = mins > 0 && mins < 1;
    const dropped = blowoutFiltered || trivialFiltered;
    console.log(
      `  ${r.game.date.toISOString().slice(0, 10)}  margin=${margin}  mins=${mins.toFixed(1)}  poss=${r.partialPossessions.toFixed(1)}  pts=${r.points}  ${dropped ? "✗ DROPPED" : "✓ kept"} ${blowoutFiltered ? "(blowout)" : ""}${trivialFiltered ? "(trivial)" : ""}`,
    );
  }

  console.log(`\n=== Same audit for KAT, Anunoby, Bridges vs Embiid ===`);
  for (const lastName of ["Towns", "Anunoby", "Bridges"]) {
    const def = await p.player.findFirst({ where: { lastName }, select: { id: true, firstName: true, lastName: true } });
    if (!def) continue;
    console.log(`\n${def.firstName} ${def.lastName}:`);
    const rows = await p.playerDefenderMatchup.findMany({
      where: { shooterId: embiid.id, defenderId: def.id },
      include: { game: { select: { date: true, homeScore: true, awayScore: true } } },
    });
    let kept = 0;
    let dropped = 0;
    for (const r of rows) {
      const margin =
        r.game.homeScore != null && r.game.awayScore != null
          ? Math.abs(r.game.homeScore - r.game.awayScore)
          : 0;
      const mins = r.matchupMinutes ?? 0;
      const blowoutFiltered = margin > 20 && mins < 8;
      const trivialFiltered = mins > 0 && mins < 1;
      const isDropped = blowoutFiltered || trivialFiltered;
      if (isDropped) dropped++;
      else kept++;
      console.log(
        `  ${r.game.date.toISOString().slice(0, 10)}  margin=${margin}  mins=${mins.toFixed(1)}  poss=${r.partialPossessions.toFixed(1)}  ${isDropped ? "✗ DROPPED" : "✓ kept"} ${blowoutFiltered ? "(blowout)" : ""}${trivialFiltered ? "(trivial)" : ""}`,
      );
    }
    console.log(`  → kept ${kept} / dropped ${dropped}`);
  }
  await p.$disconnect();
})();
