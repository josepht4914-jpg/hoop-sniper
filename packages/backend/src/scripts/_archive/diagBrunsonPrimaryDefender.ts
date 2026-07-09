// Who does the model pick as Brunson's primary defender vs PHI?
// User expects Oubre Jr; suspects model is picking Maxey.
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

  // Mirror loadDefenderEffectForShooter's candidates query
  const candidates = await p.defenderShooterEffect.findMany({
    where: {
      shooterId: brunson.id,
      defender: { teamId: phi.id },
    },
    select: {
      defenderId: true,
      samples: true,
      partialPossessions: true,
      gamesObserved: true,
      shrunkPtsDelta: true,
      ptsPer100: true,
      baselinePtsPer100: true,
      defender: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          position: true,
        },
      },
    },
    orderBy: { samples: "desc" }, // matches the production query
  });

  console.log(`Brunson's defender candidates from PHI (sorted by samples — what the model picks):`);
  console.log(
    `${"defender".padEnd(22)}  ${"pos".padStart(5)}  ${"samples".padStart(8)}  ${"games".padStart(5)}  ${"poss/g".padStart(7)}  ${"baseline/100".padStart(13)}  ${"actual/100".padStart(11)}  ${"shrunkD".padStart(8)}`,
  );
  for (const c of candidates) {
    const name = `${c.defender.firstName} ${c.defender.lastName}`;
    console.log(
      `${name.padEnd(22)}  ${(c.defender.position ?? "?").padStart(5)}  ${c.samples.toFixed(0).padStart(8)}  ${String(c.gamesObserved).padStart(5)}  ${(c.partialPossessions / Math.max(1, c.gamesObserved)).toFixed(1).padStart(7)}  ${c.baselinePtsPer100.toFixed(1).padStart(13)}  ${c.ptsPer100.toFixed(1).padStart(11)}  ${c.shrunkPtsDelta.toFixed(2).padStart(8)}`,
    );
  }

  console.log(`\nThe model picks the TOP row (most samples).`);
  console.log(`If that row is Maxey, the user is right — primary should be Oubre.`);

  // Also, the same data INVERSE — when Brunson defends, who does HE
  // appear most often vs? (To verify whether high samples for "Maxey
  // on Brunson" are actually just "they cross-cover each other a lot
  // since they're both PGs")
  const reverseCandidates = await p.defenderShooterEffect.findMany({
    where: {
      defenderId: brunson.id,
      shooter: { teamId: phi.id },
    },
    select: {
      shooterId: true,
      samples: true,
      shooter: { select: { firstName: true, lastName: true, position: true } },
    },
    orderBy: { samples: "desc" },
    take: 5,
  });
  console.log(`\nMirror: Brunson defending PHI players (top 5 by samples):`);
  for (const c of reverseCandidates) {
    const name = `${c.shooter.firstName} ${c.shooter.lastName}`;
    console.log(`  ${name.padEnd(20)}  pos=${(c.shooter.position ?? "?").padStart(3)}  samples=${c.samples.toFixed(0)}`);
  }
  console.log(`(if Maxey is also Brunson's most-defended, that confirms the position-driven cross-coverage bias)`);

  await p.$disconnect();
})();
