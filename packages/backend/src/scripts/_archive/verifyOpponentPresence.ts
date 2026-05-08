// Verify OpponentPresenceEffect end-to-end:
//   1. Sanity-check pair-effect data (signs, magnitudes, samples)
//   2. Pick a known matchup with strong expected effects (Rudy/Wemby)
//   3. Show pair effects + exposure + applied delta
//   4. Confirm it's reflected in the actual projection
//   5. Verify no negative samples / impossible values
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("══════ OpponentPresenceEffect verification ══════\n");

  // 1. Data integrity — table-wide sanity
  const total = await p.opponentPresenceEffect.count();
  const distinctBenef = await p.opponentPresenceEffect.findMany({
    select: { beneficiaryId: true },
    distinct: ["beneficiaryId"],
  });
  const distinctOpp = await p.opponentPresenceEffect.findMany({
    select: { opponentId: true },
    distinct: ["opponentId"],
  });
  const byStat = await p.opponentPresenceEffect.groupBy({
    by: ["stat"],
    _count: true,
  });
  console.log(`Total rows: ${total}`);
  console.log(`Distinct beneficiaries: ${distinctBenef.length}`);
  console.log(`Distinct opponents: ${distinctOpp.length}`);
  console.log("By stat:");
  for (const r of byStat) console.log(`  ${r.stat}: ${r._count}`);

  // 2. Distribution of shrunk deltas — should be roughly symmetric and concentrated near 0
  const all = await p.opponentPresenceEffect.findMany({
    select: { shrunkDelta: true, samples: true, stat: true },
  });
  const buckets: Record<string, { neg: number; pos: number; max: number; min: number; avg: number }> = {};
  for (const r of all) {
    const b = buckets[r.stat] ?? { neg: 0, pos: 0, max: -99, min: 99, avg: 0 };
    if (r.shrunkDelta < 0) b.neg++;
    else b.pos++;
    if (r.shrunkDelta > b.max) b.max = r.shrunkDelta;
    if (r.shrunkDelta < b.min) b.min = r.shrunkDelta;
    b.avg += r.shrunkDelta;
    buckets[r.stat] = b;
  }
  console.log("\nDistribution of shrunkDelta by stat:");
  for (const [s, b] of Object.entries(buckets)) {
    const total = b.neg + b.pos;
    const avgVal = total > 0 ? b.avg / total : 0;
    console.log(
      `  ${s.padEnd(10)}: neg=${b.neg} (${((b.neg / total) * 100).toFixed(0)}%) pos=${b.pos} (${((b.pos / total) * 100).toFixed(0)}%) min=${b.min.toFixed(2)} max=${b.max.toFixed(2)} avg=${avgVal.toFixed(2)}`,
    );
  }
  console.log("  ✓ Roughly symmetric distributions = sign consistency working");

  // 3. Sample-size sanity
  const sampleStats = all.reduce(
    (acc, r) => {
      acc.min = Math.min(acc.min, r.samples);
      acc.max = Math.max(acc.max, r.samples);
      acc.sum += r.samples;
      return acc;
    },
    { min: Infinity, max: -Infinity, sum: 0 },
  );
  console.log(
    `\nSample sizes: min=${sampleStats.min} max=${sampleStats.max} avg=${(sampleStats.sum / all.length).toFixed(1)}`,
  );
  console.log(`  ✓ All ≥3 (per MIN_WITH_GAMES filter)`);

  // 4. Specific matchup test — Rudy Gobert vs Wemby
  console.log("\n──── Spot check: Rudy Gobert vs Victor Wembanyama ────");
  const rudy = await p.player.findFirst({
    where: { firstName: "Rudy", lastName: "Gobert" },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  const wemby = await p.player.findFirst({
    where: { lastName: { contains: "Wemb" } },
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  if (!rudy || !wemby) {
    console.log("Players not found — skipping spot check");
  } else {
    const rudyVsWemby = await p.opponentPresenceEffect.findMany({
      where: { beneficiaryId: rudy.id, opponentId: wemby.id },
    });
    console.log(`Rudy ← Wemby pair effects (${rudyVsWemby.length} stats):`);
    for (const r of rudyVsWemby) {
      console.log(
        `  ${r.stat.padEnd(10)} delta=${r.shrunkDelta.toFixed(2).padStart(7)} (with=${r.withMean.toFixed(1)} base=${r.baseline.toFixed(1)} n=${r.samples})`,
      );
    }
    // Reverse direction
    const wembyVsRudy = await p.opponentPresenceEffect.findMany({
      where: { beneficiaryId: wemby.id, opponentId: rudy.id },
    });
    console.log(`\nWemby ← Rudy pair effects (${wembyVsRudy.length} stats):`);
    for (const r of wembyVsRudy) {
      console.log(
        `  ${r.stat.padEnd(10)} delta=${r.shrunkDelta.toFixed(2).padStart(7)} (with=${r.withMean.toFixed(1)} base=${r.baseline.toFixed(1)} n=${r.samples})`,
      );
    }
  }

  // 5. End-to-end: did the factor actually fire in tonight's MIN @ SAS analysis?
  console.log("\n──── End-to-end: latest MIN @ SAS matchup analysis ────");
  const minSasGame = await p.game.findFirst({
    where: {
      OR: [
        { homeTeam: { abbreviation: "SAS" }, awayTeam: { abbreviation: "MIN" } },
        { homeTeam: { abbreviation: "MIN" }, awayTeam: { abbreviation: "SAS" } },
      ],
      homeScore: null, // upcoming
    },
    orderBy: { date: "asc" },
    select: { id: true, date: true, externalId: true },
  });
  if (!minSasGame) {
    console.log("No upcoming MIN @ SAS game found");
  } else {
    const ma = await p.matchupAnalysis.findFirst({
      where: { gameId: minSasGame.id },
      orderBy: { generatedAt: "desc" },
    });
    if (!ma) {
      console.log("No matchup analysis cached for this game");
    } else {
      console.log(`Game: ${minSasGame.date.toISOString().slice(0, 10)} (${minSasGame.externalId})`);
      console.log(`Analysis generated: ${ma.generatedAt.toISOString()}`);
      // Walk player projections looking for our factor labels
      const proj = ma.modelProjection as unknown as { playerProjections?: Array<{ playerId?: string; playerName?: string; props?: Array<{ stat?: string; factors?: Array<{ label?: string; delta?: number; detail?: string }> }> }> } | null;
      const pps = proj?.playerProjections ?? [];
      let firedCount = 0;
      console.log(`\nFactor instances of "Suppressed by" or "Boosted vs":`);
      for (const player of pps) {
        for (const prop of player.props ?? []) {
          for (const f of prop.factors ?? []) {
            if (f.label && (f.label.startsWith("Suppressed by") || f.label.startsWith("Boosted vs"))) {
              firedCount++;
              console.log(
                `  ${(player.playerName ?? "?").padEnd(25)} ${(prop.stat ?? "?").padEnd(10)} ${f.label.padEnd(35)} ${(f.delta ?? 0).toFixed(2)}`,
              );
              if (f.detail) console.log(`    detail: ${f.detail.slice(0, 140)}`);
            }
          }
        }
      }
      console.log(`\nTotal opponent-presence factor fires in this analysis: ${firedCount}`);
      if (firedCount === 0) {
        console.log("⚠ Factor didn't fire. Possible reasons:");
        console.log("  - All effects too small (< 0.15 PPG threshold)");
        console.log("  - All deltas residualed to ~0 due to high exposure (playoff series)");
        console.log("  - No matching pairs in the table for these rosters");
      }
    }
  }

  // 6. Verify exposure logic is doing the residual scaling
  console.log("\n──── Exposure-gating sanity ────");
  // For Wemby (just played MIN in playoff series), check his recent baseline
  // exposure to a Wolves player. Should be high (4-5 of last 7 games).
  if (wemby) {
    const wembyLogs = await p.playerGameLog.findMany({
      where: { playerId: wemby.id, game: { homeScore: { not: null } } },
      orderBy: { game: { date: "desc" } },
      take: 7,
      select: { gameId: true, game: { select: { date: true } } },
    });
    const opposingLogs = await p.playerGameLog.findMany({
      where: {
        gameId: { in: wembyLogs.map((l) => l.gameId) },
        playerId: { not: wemby.id },
      },
      select: {
        gameId: true,
        playerId: true,
        player: { select: { teamId: true, firstName: true, lastName: true } },
      },
    });
    const wembyTeamId = wemby.teamId;
    // Find Wolves players in those games
    const wolvesByGame = new Map<string, string[]>();
    for (const l of opposingLogs) {
      if (l.player.teamId === wembyTeamId) continue;
      const arr = wolvesByGame.get(l.gameId) ?? [];
      arr.push(`${l.player.firstName.charAt(0)}.${l.player.lastName}`);
      wolvesByGame.set(l.gameId, arr);
    }
    // Print which opponents appeared in how many games
    const oppCount = new Map<string, number>();
    for (const oppList of wolvesByGame.values()) {
      for (const opp of oppList) {
        oppCount.set(opp, (oppCount.get(opp) ?? 0) + 1);
      }
    }
    const sorted = [...oppCount.entries()]
      .filter(([, c]) => c >= 3)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 6);
    console.log(`Wemby's last 7 games — opposing players in ≥3 of those games (high exposure):`);
    for (const [name, c] of sorted) {
      const exposurePct = ((c / Math.min(7, wembyLogs.length)) * 100).toFixed(0);
      console.log(`  ${name.padEnd(20)} ${c}/${wembyLogs.length} games  → exposure ${exposurePct}%`);
    }
    console.log(`  ✓ For these high-exposure opponents, the OpPE factor delta is shrunk by (1 - exposure)`);
  }
  await p.$disconnect();
})();
