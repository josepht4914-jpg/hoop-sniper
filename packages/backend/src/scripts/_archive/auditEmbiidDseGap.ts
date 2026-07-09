// Why is KAT (70 partial poss in raw PDM) absent from Embiid's DSE
// top defenders? Compare the two tables directly.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const embiid = await p.player.findFirst({
    where: { lastName: "Embiid" },
    select: { id: true },
  });
  if (!embiid) throw new Error("Embiid not found");

  // Specifically look up DSE rows for the four likely defenders
  const targets = ["Towns", "Robinson", "Anunoby", "Bridges"];
  for (const lastName of targets) {
    const def = await p.player.findFirst({ where: { lastName }, select: { id: true, firstName: true, lastName: true } });
    if (!def) {
      console.log(`${lastName}: player not found`);
      continue;
    }
    const dse = await p.defenderShooterEffect.findUnique({
      where: { defenderId_shooterId: { defenderId: def.id, shooterId: embiid.id } },
      select: { partialPossessions: true, points: true, fga: true, fgm: true, shrunkPtsDelta: true, computedAt: true },
    });
    const pdm = await p.playerDefenderMatchup.findMany({
      where: { defenderId: def.id, shooterId: embiid.id },
      select: { partialPossessions: true, points: true, gameId: true, game: { select: { date: true } } },
      orderBy: { game: { date: "desc" } },
    });
    const totalPoss = pdm.reduce((s, m) => s + m.partialPossessions, 0);
    const totalPts = pdm.reduce((s, m) => s + m.points, 0);
    console.log(
      `\n${def.firstName} ${def.lastName}:`,
    );
    console.log(`  RAW PDM:  games=${pdm.length}  totalPoss=${totalPoss.toFixed(1)}  totalPts=${totalPts}`);
    console.log(
      `  DSE row:  ${dse ? `poss=${dse.partialPossessions.toFixed(1)} pts=${dse.points} shrunkDelta=${dse.shrunkPtsDelta.toFixed(2)} computed=${dse.computedAt.toISOString().slice(0, 10)}` : "MISSING — never aggregated"}`,
    );
    if (pdm.length > 0) {
      console.log(`  Per-game:`);
      for (const m of pdm.slice(0, 5)) {
        console.log(
          `    ${m.game.date.toISOString().slice(0, 10)}  poss=${m.partialPossessions.toFixed(1)}  pts=${m.points}`,
        );
      }
    }
  }

  // Also: when was DSE last recomputed? Looking for staleness.
  const latestDseCompute = await p.defenderShooterEffect.findFirst({
    orderBy: { computedAt: "desc" },
    select: { computedAt: true },
  });
  console.log(
    `\n=== DSE staleness ===\n  Most recent DSE computedAt: ${latestDseCompute?.computedAt.toISOString()}`,
  );
  // Total DSE rows for Embiid:
  const dseCount = await p.defenderShooterEffect.count({
    where: { shooterId: embiid.id },
  });
  console.log(`  Total DSE rows for Embiid as shooter: ${dseCount}`);

  await p.$disconnect();
})();
