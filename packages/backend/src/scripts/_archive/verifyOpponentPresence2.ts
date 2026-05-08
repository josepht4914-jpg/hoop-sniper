// Verify factor IS firing in some games — find the matchup analyses
// where pair effects actually triggered, and validate the math.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("══════ End-to-end factor-firing verification ══════\n");

  // Walk all recent matchupAnalyses, count how many have the new factor
  const allMa = await p.matchupAnalysis.findMany({
    where: { generatedAt: { gte: new Date(Date.now() - 12 * 86_400_000) } },
    orderBy: { generatedAt: "desc" },
    take: 30,
    select: {
      id: true,
      generatedAt: true,
      modelProjection: true,
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });
  console.log(`Recent matchup analyses scanned: ${allMa.length}\n`);

  let analysesWithFactor = 0;
  let totalFiringInstances = 0;
  const examples: Array<{
    game: string;
    player: string;
    stat: string;
    label: string;
    delta: number;
    detail: string;
  }> = [];
  // Need to fetch full playerProjections JSON
  const allMaFull = await p.matchupAnalysis.findMany({
    where: { generatedAt: { gte: new Date(Date.now() - 12 * 86_400_000) } },
    orderBy: { generatedAt: "desc" },
    take: 30,
    select: {
      id: true,
      generatedAt: true,
      playerProjections: true,
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });
  for (const ma of allMaFull) {
    const lpp = ma.playerProjections;
    if (!Array.isArray(lpp)) continue;
    let analysisFiredThisOne = false;
    for (const player of lpp as Array<{
      name?: string;
      projections?: Array<{ stat?: string; factors?: Array<{ label?: string; delta?: number; detail?: string }> }>;
    }>) {
      for (const prop of player.projections ?? []) {
        for (const f of prop.factors ?? []) {
          if (f.label && (f.label.startsWith("Suppressed by") || f.label.startsWith("Boosted vs"))) {
            totalFiringInstances++;
            if (!analysisFiredThisOne) {
              analysesWithFactor++;
              analysisFiredThisOne = true;
            }
            if (examples.length < 20) {
              examples.push({
                game: `${ma.game.awayTeam.abbreviation}@${ma.game.homeTeam.abbreviation} ${ma.game.date.toISOString().slice(0, 10)}`,
                player: player.name ?? "?",
                stat: prop.stat ?? "?",
                label: f.label,
                delta: f.delta ?? 0,
                detail: (f.detail ?? "").slice(0, 200),
              });
            }
          }
        }
      }
    }
  }
  console.log(`Matchup analyses with at least one OpPE factor fire: ${analysesWithFactor}/${allMa.length}`);
  console.log(`Total factor-instance fires: ${totalFiringInstances}\n`);

  if (examples.length > 0) {
    console.log("Sample fires:");
    for (const e of examples) {
      console.log(`  ${e.game} | ${e.player} | ${e.stat} | ${e.label} ${e.delta.toFixed(2)}`);
      console.log(`    detail: ${e.detail}`);
    }
  } else {
    console.log("⚠ NO factor instances found in any analysis. Possible causes:");
    console.log("  • Pair effects all below 0.15 threshold");
    console.log("  • All exposures are 100% (impossible — but worth checking)");
    console.log("  • Factor wiring broken in matchupAnalyzer");
  }

  // Also check: how many pairs in the table exceed the 0.15 firing threshold?
  const above = await p.opponentPresenceEffect.count({
    where: { OR: [{ shrunkDelta: { gte: 0.15 } }, { shrunkDelta: { lte: -0.15 } }] },
  });
  const total = await p.opponentPresenceEffect.count();
  console.log(`\nPair effects with |shrunkDelta| ≥ 0.15: ${above}/${total} (${((above / total) * 100).toFixed(0)}%)`);

  // What roster pairs exist for tonight's MIN @ SAS game?
  const minSas = await p.game.findFirst({
    where: {
      OR: [
        { homeTeam: { abbreviation: "SAS" }, awayTeam: { abbreviation: "MIN" } },
        { homeTeam: { abbreviation: "MIN" }, awayTeam: { abbreviation: "SAS" } },
      ],
      homeScore: null,
    },
    orderBy: { date: "asc" },
    select: { id: true, homeTeamId: true, awayTeamId: true },
  });
  if (minSas) {
    // Get top 10 contributors for each team
    const homePlayers = await p.player.findMany({
      where: { teamId: minSas.homeTeamId },
      select: { id: true, lastName: true },
    });
    const awayPlayers = await p.player.findMany({
      where: { teamId: minSas.awayTeamId },
      select: { id: true, lastName: true },
    });
    const homeIds = homePlayers.map((p) => p.id);
    const awayIds = awayPlayers.map((p) => p.id);
    // Count pair effects across these rosters
    const crossPairs = await p.opponentPresenceEffect.count({
      where: {
        OR: [
          { beneficiaryId: { in: homeIds }, opponentId: { in: awayIds } },
          { beneficiaryId: { in: awayIds }, opponentId: { in: homeIds } },
        ],
      },
    });
    console.log(`\nMIN @ SAS roster cross-pairs in OpPE table: ${crossPairs}`);
    if (crossPairs > 0) {
      const samplePairs = await p.opponentPresenceEffect.findMany({
        where: {
          OR: [
            { beneficiaryId: { in: homeIds }, opponentId: { in: awayIds } },
            { beneficiaryId: { in: awayIds }, opponentId: { in: homeIds } },
          ],
          shrunkDelta: { not: 0 },
        },
        orderBy: { shrunkDelta: "asc" },
        take: 8,
        select: {
          shrunkDelta: true,
          stat: true,
          samples: true,
          beneficiary: { select: { firstName: true, lastName: true } },
          opponent: { select: { firstName: true, lastName: true } },
        },
      });
      console.log("Sample MIN/SAS pair effects:");
      for (const r of samplePairs) {
        console.log(
          `  ${r.beneficiary.firstName.charAt(0)}.${r.beneficiary.lastName} ← ${r.opponent.firstName.charAt(0)}.${r.opponent.lastName} | ${r.stat.padEnd(8)} ${r.shrunkDelta.toFixed(2).padStart(6)} (n=${r.samples})`,
        );
      }
    }
  }
  await p.$disconnect();
})();
