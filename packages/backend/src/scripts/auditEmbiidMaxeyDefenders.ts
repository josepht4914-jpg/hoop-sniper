// Audit DefenderShooterEffect for Embiid + Maxey to verify the model
// is picking realistic defenders. User reports the projection shows
// Embiid being suppressed by Mikal Bridges and Maxey by Josh — both
// implausible matchups (Embiid is a C, Bridges is a wing; Maxey is a
// PG guarded primarily by Hart, not by his own teammate).
//
// What we check:
//   1. All DSE rows for Embiid as shooter (sorted by partialPossessions)
//   2. All DSE rows for Maxey as shooter (sorted by partialPossessions)
//   3. PlayerDefenderMatchup raw rows (the ingest source) for both
//      players against the implausible defenders specifically — see
//      whether the ingest itself is grabbing wrong-position pairings
//      OR whether the defender selection logic in matchupAnalyzer is
//      picking the wrong winner.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const embiid = await p.player.findFirst({
    where: { lastName: "Embiid" },
    select: { id: true, firstName: true, lastName: true, position: true },
  });
  const maxey = await p.player.findFirst({
    where: { lastName: "Maxey" },
    select: { id: true, firstName: true, lastName: true, position: true },
  });
  if (!embiid || !maxey) throw new Error("missing player");
  console.log(
    `Embiid id=${embiid.id} pos=${embiid.position} | Maxey id=${maxey.id} pos=${maxey.position}\n`,
  );

  for (const shooter of [embiid, maxey]) {
    console.log(`=== DSE for ${shooter.firstName} ${shooter.lastName} as SHOOTER ===`);
    const dse = await p.defenderShooterEffect.findMany({
      where: { shooterId: shooter.id },
      orderBy: { partialPossessions: "desc" },
      take: 12,
      include: {
        defender: {
          select: {
            firstName: true,
            lastName: true,
            position: true,
            team: { select: { abbreviation: true } },
            stats: { select: { minutesPerGame: true }, take: 1, orderBy: { fetchedAt: "desc" } },
          },
        },
      },
    });
    console.log(
      `  ${"defender".padEnd(34)} ${"team".padEnd(4)} ${"pos".padEnd(5)} ${"mpg".padStart(4)} ${"poss".padStart(5)} ${"shrunkPts/100".padStart(13)}`,
    );
    for (const r of dse) {
      const def = r.defender;
      const mpg = def.stats[0]?.minutesPerGame?.toFixed(0) ?? "?";
      console.log(
        `  ${(def.firstName + " " + def.lastName).padEnd(34)} ${(def.team?.abbreviation ?? "?").padEnd(4)} ${(def.position ?? "?").padEnd(5)} ${mpg.padStart(4)} ${r.partialPossessions.toFixed(1).padStart(5)} ${r.shrunkPtsDelta.toFixed(2).padStart(13)}`,
      );
    }
    console.log("");
  }

  // Now check the RAW PlayerDefenderMatchup table for the implausible
  // pairs the user flagged: Embiid vs Bridges, Maxey vs (something
  // implausible). The DSE table is aggregated; PDM is raw per-game.
  console.log(`=== Raw PlayerDefenderMatchup audit ===`);
  const knicks = await p.team.findFirst({ where: { abbreviation: "NYK" } });
  if (!knicks) throw new Error("NYK not found");

  const knicksRoster = await p.player.findMany({
    where: { teamId: knicks.id },
    select: { id: true, firstName: true, lastName: true, position: true },
  });
  console.log(`NYK roster: ${knicksRoster.length} players`);
  for (const k of knicksRoster) {
    console.log(`  ${(k.firstName + " " + k.lastName).padEnd(28)} pos=${k.position ?? "?"}`);
  }

  for (const shooter of [embiid, maxey]) {
    console.log(`\n--- ${shooter.firstName} ${shooter.lastName} vs each NYK defender (PDM aggregate) ---`);
    for (const def of knicksRoster) {
      const matches = await p.playerDefenderMatchup.findMany({
        where: { shooterId: shooter.id, defenderId: def.id },
        select: { partialPossessions: true, points: true, gameId: true },
      });
      if (matches.length === 0) continue;
      const totalPoss = matches.reduce((s, m) => s + m.partialPossessions, 0);
      const totalPts = matches.reduce((s, m) => s + m.points, 0);
      console.log(
        `  ${(def.firstName + " " + def.lastName).padEnd(28)} (${def.position ?? "?"})  games=${matches.length}  totalPoss=${totalPoss.toFixed(1)}  totalPts=${totalPts}`,
      );
    }
  }

  await p.$disconnect();
})();
