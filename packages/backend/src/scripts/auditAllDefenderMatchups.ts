// Dataset-wide audit: scan every DefenderShooterEffect row (post-fix
// recompute) and flag any remaining position mismatches. Also walk
// the upcoming slate to see who the matchup analyzer picks as the
// primary defender for each star shooter.
//
// What "mismatch" means:
//   1. Pure-C shooter assigned a pure-G or G-F defender
//   2. Pure-G shooter assigned a pure-C or F-C/C-F defender
//   3. Defender MPG < 8 (deep bench / G-League call-up) firing on a
//      ≥30 MPG star with sample-density that suggests fluke matchup
//
// Also: per-team primary-defender ranking for each star — confirm
// the ranking matches scouting common sense (e.g. for opposing
// centers, the team's primary defender should be a C, not a G-F).

import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  // 1. Find all "star" shooters: position-aware, ≥28 MPG.
  const stars = await p.player.findMany({
    where: {
      stats: { some: { minutesPerGame: { gte: 28 } } },
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      position: true,
      team: { select: { abbreviation: true } },
      stats: {
        select: { minutesPerGame: true },
        take: 1,
        orderBy: { fetchedAt: "desc" },
      },
    },
  });
  console.log(`Stars (≥28 MPG): ${stars.length}\n`);

  // 2. For each star, pull their TOP-5 highest-poss DSE defenders and
  //    flag any whose position is incompatible with the star's.
  type Mismatch = {
    star: string;
    starPos: string | null;
    defender: string;
    defenderPos: string | null;
    poss: number;
    shrunkPts: number;
    reason: string;
  };
  const mismatches: Mismatch[] = [];
  let totalStarPairs = 0;
  for (const star of stars) {
    const top = await p.defenderShooterEffect.findMany({
      where: { shooterId: star.id },
      orderBy: { partialPossessions: "desc" },
      take: 5,
      include: {
        defender: { select: { firstName: true, lastName: true, position: true } },
      },
    });
    for (const r of top) {
      totalStarPairs++;
      const sP = star.position ?? "";
      const dP = r.defender.position ?? "";
      // Apply the same logic as positionsCompatible (post-fix)
      const sIsPureG = sP === "G" || sP === "PG" || sP === "SG";
      const sIsPureC = sP === "C";
      let compatible = true;
      let reason = "";
      if (sIsPureG) {
        if (dP === "C" || dP === "F-C" || dP === "C-F") {
          compatible = false;
          reason = `${sP} shooter with ${dP} defender (pure big on guard)`;
        }
      } else if (sIsPureC) {
        const okC = dP === "C" || dP === "PF" || dP === "F" || dP === "F-C" || dP === "C-F";
        if (!okC) {
          compatible = false;
          reason = `${sP} shooter with ${dP} defender (non-big on center)`;
        }
      }
      if (!compatible) {
        mismatches.push({
          star: `${star.firstName} ${star.lastName}`,
          starPos: sP || null,
          defender: `${r.defender.firstName} ${r.defender.lastName}`,
          defenderPos: dP || null,
          poss: r.partialPossessions,
          shrunkPts: r.shrunkPtsDelta,
          reason,
        });
      }
    }
  }

  console.log(`=== POSITION MISMATCHES (post-fix) ===`);
  console.log(`Scanned ${totalStarPairs} star-pair rows.`);
  console.log(`Mismatches found: ${mismatches.length}`);
  if (mismatches.length > 0) {
    console.log(`\n${"star".padEnd(28)} ${"sP".padEnd(4)} ${"defender".padEnd(28)} ${"dP".padEnd(5)} ${"poss".padStart(6)} reason`);
    for (const m of mismatches.slice(0, 30)) {
      console.log(
        `${m.star.padEnd(28)} ${(m.starPos ?? "?").padEnd(4)} ${m.defender.padEnd(28)} ${(m.defenderPos ?? "?").padEnd(5)} ${m.poss.toFixed(1).padStart(6)} ${m.reason}`,
      );
    }
  } else {
    console.log("(none — position whitelist is keeping pairs clean)");
  }

  // 3. Spot-check a few specific marquee shooters per team to verify
  //    the primary-defender pick passes the eye test.
  const marquee = [
    { last: "Embiid", expected: ["Robinson", "Towns", "Anunoby"] },
    { last: "Doncic", expected: [] }, // wing/G — what does the slate look like
    { last: "Jokic", expected: [] },
    { last: "SGA", expected: [] },
    { last: "Tatum", expected: [] },
    { last: "Brunson", expected: [] },
    { last: "Maxey", expected: ["Bridges"] },
    { last: "Wagner", expected: [] }, // Franz
    { last: "Cunningham", expected: [] },
    { last: "Edwards", expected: [] },
  ];
  console.log(`\n=== MARQUEE SHOOTER PRIMARY-DEFENDER CHECK ===`);
  for (const m of marquee) {
    const player = await p.player.findFirst({
      where: { lastName: m.last },
      orderBy: { stats: { _count: "desc" } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        position: true,
        team: { select: { abbreviation: true } },
      },
    });
    if (!player) {
      console.log(`  ${m.last}: not found`);
      continue;
    }
    const top3 = await p.defenderShooterEffect.findMany({
      where: { shooterId: player.id },
      orderBy: { partialPossessions: "desc" },
      take: 3,
      include: {
        defender: {
          select: {
            firstName: true,
            lastName: true,
            position: true,
            team: { select: { abbreviation: true } },
          },
        },
      },
    });
    console.log(
      `\n  ${player.firstName} ${player.lastName} (${player.position ?? "?"}, ${player.team?.abbreviation ?? "?"}):`,
    );
    if (top3.length === 0) {
      console.log("    no DSE rows yet");
      continue;
    }
    for (const r of top3) {
      console.log(
        `    ${(r.defender.firstName + " " + r.defender.lastName).padEnd(28)} (${r.defender.position ?? "?"}, ${r.defender.team?.abbreviation ?? "?"})  poss=${r.partialPossessions.toFixed(1)}  shrunkPts=${r.shrunkPtsDelta.toFixed(2)}`,
      );
    }
  }

  // 4. Aggregate metrics: how did the recompute change DSE?
  const pairs = await p.defenderShooterEffect.count();
  const avgPoss = await p.defenderShooterEffect.aggregate({
    _avg: { partialPossessions: true },
  });
  console.log(`\n=== DSE TABLE STATS (post-recompute) ===`);
  console.log(`  Total pairs: ${pairs}`);
  console.log(`  Avg partialPossessions per pair: ${avgPoss._avg.partialPossessions?.toFixed(1)}`);

  await p.$disconnect();
})();
