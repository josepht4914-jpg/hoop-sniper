// Quick sanity check on defender_shooter_effects:
//   - row counts at various sample thresholds
//   - top-15 most-suppressing pairs (samples >= 30)
//   - per-stat delta distribution (so we can confirm caps are working)
//   - lineup-aware lookup for a known star (Jokic-ish heuristic: highest baselinePtsPer100)
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { loadDefenderEffectForShooter } from "../services/analytics/defenderEffects";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const total = await prisma.defenderShooterEffect.count();
  const ge20 = await prisma.defenderShooterEffect.count({
    where: { samples: { gte: 20 } },
  });
  const ge30 = await prisma.defenderShooterEffect.count({
    where: { samples: { gte: 30 } },
  });
  const ge100 = await prisma.defenderShooterEffect.count({
    where: { samples: { gte: 100 } },
  });
  console.log(`\n=== row counts ===`);
  console.log(`  total: ${total}`);
  console.log(`  samples >= 20:  ${ge20}`);
  console.log(`  samples >= 30:  ${ge30}`);
  console.log(`  samples >= 100: ${ge100}`);

  console.log(`\n=== Top 15 most-suppressing pairs (samples >= 30) ===`);
  const top = await prisma.defenderShooterEffect.findMany({
    where: { samples: { gte: 30 } },
    orderBy: { shrunkPtsDelta: "asc" },
    take: 15,
    include: {
      defender: { select: { firstName: true, lastName: true } },
      shooter: { select: { firstName: true, lastName: true, teamId: true } },
    },
  });
  for (const e of top) {
    console.log(
      `  ${`${e.defender.firstName} ${e.defender.lastName}`.padEnd(22)} vs ${`${e.shooter.firstName} ${e.shooter.lastName}`.padEnd(22)} ` +
        `pts/100 ${e.shrunkPtsDelta.toFixed(2).padStart(7)} 3PM/100 ${e.shrunkThreesDelta.toFixed(2).padStart(7)} AST/100 ${e.shrunkAstDelta.toFixed(2).padStart(7)} samples ${Math.round(e.samples)}`,
    );
  }

  console.log(`\n=== Lineup-aware lookup smoke test ===`);
  // Pick a high-volume shooter (high baseline) and an opponent with
  // at least one >= 20 samples pair, then exercise the lookup with and
  // without the top defender OUT.
  const probePair = await prisma.defenderShooterEffect.findFirst({
    where: { samples: { gte: 100 }, baselinePtsPer100: { gte: 25 } },
    orderBy: { baselinePtsPer100: "desc" },
    include: {
      shooter: { select: { id: true, firstName: true, lastName: true } },
      defender: { select: { id: true, firstName: true, lastName: true, teamId: true } },
    },
  });
  if (!probePair || !probePair.defender.teamId) {
    console.log(`  (no probe pair found)`);
  } else {
    const shooterMpg = 32; // generic estimate
    const matchupPace = 99;
    console.log(
      `  Probe shooter: ${probePair.shooter.firstName} ${probePair.shooter.lastName}`,
    );
    console.log(
      `  Opponent: team ${probePair.defender.teamId} (top historic defender: ${probePair.defender.firstName} ${probePair.defender.lastName})`,
    );
    const r1 = await loadDefenderEffectForShooter(
      prisma,
      probePair.shooter.id,
      probePair.defender.teamId,
      new Set(),
      shooterMpg,
      matchupPace,
    );
    console.log(`\n  Case 1 (no outs):`);
    console.log(JSON.stringify(r1, null, 2));
    if (r1) {
      const r2 = await loadDefenderEffectForShooter(
        prisma,
        probePair.shooter.id,
        probePair.defender.teamId,
        new Set([r1.defenderId]),
        shooterMpg,
        matchupPace,
      );
      console.log(`\n  Case 2 (top defender ${r1.defenderName} OUT):`);
      console.log(JSON.stringify(r2, null, 2));
    }
  }

  await prisma.$disconnect();
})();
