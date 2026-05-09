// Data integrity sweep + aggregation math check.
// 1. PlayerDefenderMatchup row sanity (no orphans, NULL fields, dupes)
// 2. DefenderShooterEffect aggregation math vs source PDM rows
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const RECENCY_HALF_LIFE_DAYS = 60;
const RECENCY_LN2 = Math.log(2);
const SHRINK_K = 75;

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  console.log("=== Section 1: Data integrity ===");
  const totalPdm = await p.playerDefenderMatchup.count();
  const totalDse = await p.defenderShooterEffect.count();
  console.log(`PlayerDefenderMatchup rows: ${totalPdm}`);
  console.log(`DefenderShooterEffect rows: ${totalDse}`);

  // 1a. Check for impossible values
  const negPoss = await p.playerDefenderMatchup.count({ where: { partialPossessions: { lt: 0 } } });
  const negMins = await p.playerDefenderMatchup.count({ where: { matchupMinutes: { lt: 0 } } });
  const negPts = await p.playerDefenderMatchup.count({ where: { points: { lt: 0 } } });
  const fgmGtFga = await p.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*) AS count FROM player_defender_matchups WHERE fgm > fga
  `;
  console.log(`  Rows with negative partialPossessions: ${negPoss}`);
  console.log(`  Rows with negative matchupMinutes:     ${negMins}`);
  console.log(`  Rows with negative points:             ${negPts}`);
  console.log(`  Rows with fgm > fga (impossible):      ${fgmGtFga[0].count}`);

  // 1b. Defender == shooter (a player matched up against themself — impossible)
  const selfMatch = await p.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*) AS count FROM player_defender_matchups WHERE defender_id = shooter_id
  `;
  console.log(`  Rows where defender = shooter:         ${selfMatch[0].count}`);

  // 1c. Sample DSE table for invalid pairs (defender = shooter)
  const dseSelf = await p.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*) AS count FROM defender_shooter_effects WHERE defender_id = shooter_id
  `;
  console.log(`  DSE rows where defender = shooter:     ${dseSelf[0].count}`);

  // 1d. Defender on a player from the SAME team (teammates can't defend each other in a normal game)
  // This is harder to check without trade history, but spot-check current rosters:
  const sameTeam = await p.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*) AS count FROM defender_shooter_effects dse
    JOIN players d ON d.id = dse.defender_id
    JOIN players s ON s.id = dse.shooter_id
    WHERE d.team_id = s.team_id
  `;
  console.log(`  DSE rows where defender & shooter on same current team: ${sameTeam[0].count}`);
  console.log(`  (note: this can be legitimate due to mid-season trades — only flag if very high)`);

  console.log("\n=== Section 2: DSE aggregation math sanity check ===");
  console.log("Manually compute Edgecombe→Brunson DSE values from raw PDM and compare to stored DSE row.\n");

  const brunson = await p.player.findFirst({ where: { lastName: "Brunson", firstName: "Jalen" }, select: { id: true } });
  const edgecombe = await p.player.findFirst({ where: { lastName: "Edgecombe" }, select: { id: true } });
  if (!brunson || !edgecombe) return;

  const pdms = await p.playerDefenderMatchup.findMany({
    where: { defenderId: edgecombe.id, shooterId: brunson.id },
    select: {
      partialPossessions: true,
      points: true,
      fga: true,
      fgm: true,
      threesAttempted: true,
      threesMade: true,
      assists: true,
      matchupMinutes: true,
      game: { select: { date: true, homeScore: true, awayScore: true } },
    },
  });
  const stored = await p.defenderShooterEffect.findFirst({
    where: { defenderId: edgecombe.id, shooterId: brunson.id },
  });
  if (!stored) {
    console.log(`  No DSE row found.`);
    return;
  }

  // Replicate aggregation logic
  const nowMs = Date.now();
  let aggPoss = 0, aggPts = 0, aggFga = 0, aggFgm = 0, agg3a = 0, agg3m = 0, aggAst = 0;
  let filtered = 0;
  for (const r of pdms) {
    const matchupMinutes = r.matchupMinutes ?? 0;
    const partialPoss = r.partialPossessions;
    const margin = r.game.homeScore != null && r.game.awayScore != null ? Math.abs(r.game.homeScore - r.game.awayScore) : 0;
    if (matchupMinutes > 0 && matchupMinutes < 1 && partialPoss < 5) { filtered++; continue; }
    if (margin > 25 && partialPoss < 8) { filtered++; continue; }
    const daysAgo = (nowMs - r.game.date.getTime()) / 86_400_000;
    const w = Math.exp((-daysAgo * RECENCY_LN2) / RECENCY_HALF_LIFE_DAYS);
    aggPoss += partialPoss * w;
    aggPts += r.points * w;
    aggFga += r.fga * w;
    aggFgm += r.fgm * w;
    agg3a += r.threesAttempted * w;
    agg3m += r.threesMade * w;
    aggAst += r.assists * w;
  }
  console.log(`  Source PDM rows: ${pdms.length} (${filtered} filtered as garbage-time)`);
  console.log(`  Recency-weighted aggregates:`);
  console.log(`    partialPossessions: manual=${aggPoss.toFixed(2)}  stored=${stored.partialPossessions.toFixed(2)}  ${Math.abs(aggPoss - stored.partialPossessions) < 0.5 ? "✓" : "✗"}`);
  console.log(`    points (rounded):   manual=${Math.round(aggPts)}    stored=${stored.points}      ${Math.round(aggPts) === stored.points ? "✓" : "✗"}`);
  console.log(`    fga (rounded):      manual=${Math.round(aggFga)}    stored=${stored.fga}        ${Math.round(aggFga) === stored.fga ? "✓" : "✗"}`);
  console.log(`    fgm (rounded):      manual=${Math.round(aggFgm)}    stored=${stored.fgm}         ${Math.round(aggFgm) === stored.fgm ? "✓" : "✗"}`);
  console.log(`    samples (=poss):    manual=${aggPoss.toFixed(2)}  stored=${stored.samples.toFixed(2)}  ${Math.abs(aggPoss - stored.samples) < 0.5 ? "✓" : "✗"}`);

  // Per-100
  const computedPer100 = aggPoss > 0 ? (aggPts / aggPoss) * 100 : 0;
  console.log(`  ptsPer100:          manual=${computedPer100.toFixed(2)}  stored=${stored.ptsPer100.toFixed(2)}  ${Math.abs(computedPer100 - stored.ptsPer100) < 0.5 ? "✓" : "✗"}`);
  console.log(`  baselinePtsPer100:  stored=${stored.baselinePtsPer100.toFixed(2)} (computed across all defenders)`);
  console.log(`  rawDelta:           ${(stored.ptsPer100 - stored.baselinePtsPer100).toFixed(2)}  (= ptsPer100 - baseline)`);
  const shrink = aggPoss / (aggPoss + SHRINK_K);
  const computedShrunkDelta = (stored.ptsPer100 - stored.baselinePtsPer100) * shrink;
  // Apply asymmetric caps [-12, +6]
  const cappedShrunk = Math.max(-12, Math.min(6, computedShrunkDelta));
  console.log(`  shrunkPtsDelta:     manual=${cappedShrunk.toFixed(2)} (shrink=${shrink.toFixed(3)}, capped at [-12,+6])  stored=${stored.shrunkPtsDelta.toFixed(2)}  ${Math.abs(cappedShrunk - stored.shrunkPtsDelta) < 0.05 ? "✓" : "✗"}`);

  await p.$disconnect();
})();
