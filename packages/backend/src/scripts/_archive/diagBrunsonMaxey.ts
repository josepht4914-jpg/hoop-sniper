// Show what's in OpponentPresenceEffect for Brunson with Maxey
// vs his other PHI opponents.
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

  const phi = await p.team.findFirst({
    where: { abbreviation: "PHI" },
    select: { id: true },
  });
  if (!phi) return;
  const phiPlayers = await p.player.findMany({
    where: { teamId: phi.id },
    select: { id: true, firstName: true, lastName: true },
  });
  const phiIds = new Set(phiPlayers.map((p) => p.id));

  // Find Maxey
  const maxey = await p.player.findFirst({
    where: { lastName: "Maxey", firstName: "Tyrese" },
    select: { id: true },
  });
  if (!maxey) return;

  // ALL OpponentPresenceEffect rows where Maxey is the opponent — across stats
  const all = await p.opponentPresenceEffect.findMany({
    where: { opponentId: maxey.id, samples: { gte: 3 } },
    select: {
      stat: true,
      samples: true,
      shrunkDelta: true,
      baseline: true,
      beneficiary: { select: { firstName: true, lastName: true, teamId: true } },
    },
    orderBy: [{ stat: "asc" }, { shrunkDelta: "desc" }],
  });
  console.log(`OpponentPresenceEffect rows where Maxey is the opp (samples ≥ 3): ${all.length}`);
  console.log(
    `${"beneficiary".padEnd(22)}  ${"stat".padEnd(8)}  ${"n".padStart(3)}  ${"baseline".padStart(8)}  ${"shrunkD".padStart(8)}  ${"|effect|".padStart(8)}`,
  );
  for (const r of all) {
    if (Math.abs(r.shrunkDelta) < 0.15) continue; // only show emit-eligible
    const name = `${r.beneficiary.firstName} ${r.beneficiary.lastName}`;
    console.log(
      `${name.padEnd(22)}  ${r.stat.padEnd(8)}  ${String(r.samples).padStart(3)}  ${r.baseline.toFixed(2).padStart(8)}  ${r.shrunkDelta.toFixed(2).padStart(8)}  ${Math.abs(r.shrunkDelta).toFixed(2).padStart(8)}`,
    );
  }
  console.log(`(suppressed = positive shrunkDelta; "Suppressed by Maxey" fires when this is positive ≥ 0.15)`);

  console.log(`\nNote: shrunkDelta is the BAYESIAN-SHRUNK effect; suppressed = positive (shooter scored less when opp on floor)`);

  await p.$disconnect();
})();
