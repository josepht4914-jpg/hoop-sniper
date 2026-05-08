// Verify the Harden phantom-attribution bug is gone after the ridge
// refactor. Pre-fix, every Clippers teammate (including bench-warmers
// with ~0 minutes) showed +3 to +4 shrunkDelta on Harden because the
// per-pair WOWY math attributed the same usage-redistribution
// variance to each absent player independently. Under ridge
// regression, only TRUE drivers should retain large coefficients;
// co-absent backups should regress toward 0.

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });

  const harden = await prisma.player.findFirst({
    where: { firstName: "James", lastName: "Harden" },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!harden) {
    console.log("Harden not found");
    process.exit(1);
  }
  console.log(`Harden: ${harden.id}  team=${harden.teamId}`);

  const effects = await prisma.teammateOutEffect.findMany({
    where: { beneficiaryId: harden.id, stat: "points" },
    orderBy: { shrunkDelta: "desc" },
    include: {
      outTeammate: {
        select: {
          firstName: true,
          lastName: true,
          // Pull recent minutes to flag bench-warmers
          gameLogs: {
            select: { minutes: true },
            take: 10,
            orderBy: { game: { date: "desc" } },
          },
        },
      },
    },
  });

  console.log(
    `\nHarden TeammateOutEffect (points) — sorted by shrunkDelta. Total rows: ${effects.length}\n`,
  );
  console.log(
    `  ${"out teammate".padEnd(26)} ${"delta".padStart(7)}  ${"n".padStart(3)}  recent_mpg`,
  );
  for (const e of effects) {
    const mins = e.outTeammate.gameLogs;
    const recentMpg =
      mins.length > 0
        ? (mins.reduce((a, b) => a + b.minutes, 0) / mins.length).toFixed(1)
        : " -";
    const flag =
      Math.abs(e.shrunkDelta) >= 2 && Number(recentMpg) < 8 ? "  <-- SUSPECT" : "";
    console.log(
      `  ${`${e.outTeammate.firstName} ${e.outTeammate.lastName}`.padEnd(26)} ` +
        `${e.shrunkDelta.toFixed(2).padStart(7)}  ${e.samples.toString().padStart(3)}  ${recentMpg.padStart(5)}${flag}`,
    );
  }

  const phantoms = effects.filter((e) => {
    const mins = e.outTeammate.gameLogs;
    if (mins.length === 0) return false;
    const recentMpg = mins.reduce((a, b) => a + b.minutes, 0) / mins.length;
    return Math.abs(e.shrunkDelta) >= 2 && recentMpg < 8;
  });
  console.log(
    `\nSuspect phantom effects (|delta|≥2 from <8 mpg backup): ${phantoms.length}`,
  );
  if (phantoms.length === 0) {
    console.log("✅ Phantom-attribution bug is GONE.");
  } else {
    console.log("❌ Still seeing phantoms — investigate.");
  }

  await prisma.$disconnect();
})();
