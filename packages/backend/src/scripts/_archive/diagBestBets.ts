// Why is Best Bets empty / no expert agree-disagree showing?
// Reproduce computeBestBets's pipeline against prod DB and emit a
// per-stage funnel so we know which gate is dropping picks.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

function easternDayWindow(now: Date): { dayStart: Date; dayEnd: Date } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = parts.split("-").map(Number);
  // Approx — CT is UTC-5 or UTC-6 depending on DST. Close enough for diag.
  const dayStart = new Date(Date.UTC(y, m - 1, d, 5, 0, 0));
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);
  return { dayStart, dayEnd };
}

const STRONG_EDGE: Record<string, number> = {
  points: 4, rebounds: 1.6, assists: 1.6, threes: 0.9, pra: 4.5,
};

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const { dayStart, dayEnd } = easternDayWindow(new Date());
  console.log(`Day window (CT): ${dayStart.toISOString()} → ${dayEnd.toISOString()}`);

  const games = await p.game.findMany({
    where: { date: { gte: dayStart, lt: dayEnd } },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: { take: 1 },
    },
  });
  console.log(`\nTonight's games in DB: ${games.length}`);
  for (const g of games) {
    const ma = g.matchupAnalyses[0];
    const players = (ma?.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    console.log(
      `  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}  ${g.date.toISOString().slice(11, 16)}  ` +
      `MA=${ma ? "✓" : "✗"}  players=${players.length}  ` +
      `MA_age=${ma ? Math.round((Date.now() - ma.generatedAt.getTime()) / 60_000) + "min" : "-"}`
    );
  }

  console.log(`\n=== Stage 1: model edge strong enough? ===`);
  let stage1Picks = 0;
  let stage1ProcessedStats = 0;
  let edgeUnderThreshold = 0;
  for (const g of games) {
    const ma = g.matchupAnalyses[0];
    if (!ma) continue;
    const players = (ma.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    for (const pl of players) {
      const stats = (pl.projections as Array<Record<string, unknown>>) ?? [];
      for (const s of stats) {
        const stat = s.stat as string;
        if (!STRONG_EDGE[stat]) continue;
        stage1ProcessedStats++;
        const mid = s.mid as number | null;
        const bl = s.bookLine as { value?: number } | null;
        if (mid == null || !bl || typeof bl.value !== "number") continue;
        const edge = Math.abs(mid - bl.value);
        if (edge >= STRONG_EDGE[stat]) {
          stage1Picks++;
        } else {
          edgeUnderThreshold++;
        }
      }
    }
  }
  console.log(`  total stat projections processed: ${stage1ProcessedStats}`);
  console.log(`  stats whose edge clears strong threshold:  ${stage1Picks}`);
  console.log(`  stats whose edge is under threshold:       ${edgeUnderThreshold}`);

  console.log(`\n=== Stage 2: confirmation signal (sharp OR expert ≥1) ===`);
  // Query expert picks for tonight's games and group
  const ids = games.map((g) => g.id);
  const allExpertPicks = await p.expertPick.findMany({
    where: { gameId: { in: ids }, side: { not: null }, playerId: { not: null } },
    select: { gameId: true, playerId: true, stat: true, side: true, source: true },
  });
  console.log(`  total ExpertPick rows for tonight's games: ${allExpertPicks.length}`);
  const byGame = new Map<string, number>();
  for (const ep of allExpertPicks) {
    if (ep.gameId) byGame.set(ep.gameId, (byGame.get(ep.gameId) ?? 0) + 1);
  }
  console.log(`  per-game breakdown:`);
  for (const g of games) {
    const c = byGame.get(g.id) ?? 0;
    console.log(`    ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}: ${c} expert picks`);
  }

  console.log(`\n=== Stage 3: full simulation — actual picks that survive all gates ===`);
  let survivors = 0;
  let droppedNoEdge = 0;
  let droppedSharpFade = 0;
  let droppedExpertFade = 0;
  let droppedEditorialFade = 0;
  for (const g of games) {
    const ma = g.matchupAnalyses[0];
    if (!ma) continue;
    const players = (ma.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    for (const pl of players) {
      const stats = (pl.projections as Array<Record<string, unknown>>) ?? [];
      for (const s of stats) {
        const stat = s.stat as string;
        if (!STRONG_EDGE[stat]) continue;
        const mid = s.mid as number | null;
        const bl = s.bookLine as { value?: number } | null;
        if (mid == null || !bl || typeof bl.value !== "number") continue;
        const edge = Math.abs(mid - bl.value);
        if (edge < STRONG_EDGE[stat]) { droppedNoEdge++; continue; }
        const ms = s.marketSignal as Record<string, unknown> | null;
        if (ms?.sharpAgreement === false) { droppedSharpFade++; continue; }
        const expertAgree = (ms?.expertAgree as number) ?? 0;
        const expertDisagree = (ms?.expertDisagree as number) ?? 0;
        if (expertDisagree >= 2 && expertDisagree > expertAgree) { droppedExpertFade++; continue; }
        survivors++;
      }
    }
  }
  console.log(`  picks surviving all gates: ${survivors}`);
  console.log(`  dropped — no-edge:           ${droppedNoEdge}`);
  console.log(`  dropped — sharp fade:        ${droppedSharpFade}`);
  console.log(`  dropped — expert fade:       ${droppedExpertFade}`);
  console.log(`  dropped — editorial fade:    ${droppedEditorialFade}`);

  console.log(`\n=== Stage 3b: with NEW model-only thresholds (1.4× strong / 1.2× moderate) ===`);
  let withNewStrong = 0;
  let withNewModerate = 0;
  let withNewLean = 0;
  for (const g of games) {
    const ma = g.matchupAnalyses[0];
    if (!ma) continue;
    const players = (ma.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    for (const pl of players) {
      const stats = (pl.projections as Array<Record<string, unknown>>) ?? [];
      for (const s of stats) {
        const stat = s.stat as string;
        if (!STRONG_EDGE[stat]) continue;
        const mid = s.mid as number | null;
        const bl = s.bookLine as { value?: number } | null;
        if (mid == null || !bl || typeof bl.value !== "number") continue;
        const edgeRatio = Math.abs(mid - bl.value) / STRONG_EDGE[stat];
        const ms = s.marketSignal as Record<string, unknown> | null;
        if (ms?.sharpAgreement === false) continue;
        const ed = (ms?.expertDisagree as number) ?? 0;
        const ea = (ms?.expertAgree as number) ?? 0;
        if (ed >= 2 && ed > ea) continue;
        // Assuming expert-silent (per stage 2 result), use new model-only
        if (edgeRatio >= 1.4) withNewStrong++;
        else if (edgeRatio >= 1.2) withNewModerate++;
        else if (edgeRatio >= 1.05) withNewLean++;
      }
    }
  }
  console.log(`  strong-tier model-only (≥1.4×):   ${withNewStrong}`);
  console.log(`  moderate-tier model-only (≥1.2×): ${withNewModerate}`);
  console.log(`  lean-tier (≥1.05×):               ${withNewLean}`);
  console.log(`  TOTAL picks would surface:         ${withNewStrong + withNewModerate + withNewLean}`);

  console.log(`\n=== Stage 4: how many qualifying picks have ANY expert evidence? ===`);
  // Cross-check: of the qualifying picks, how many have ≥1 expert pick on file?
  let qualifyingWithExpertAgree = 0;
  let qualifyingWithExpertDisagree = 0;
  let qualifyingWithRationale = 0;
  for (const g of games) {
    const ma = g.matchupAnalyses[0];
    if (!ma) continue;
    const players = (ma.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    for (const pl of players) {
      const stats = (pl.projections as Array<Record<string, unknown>>) ?? [];
      for (const s of stats) {
        const stat = s.stat as string;
        if (!STRONG_EDGE[stat]) continue;
        const ms = s.marketSignal as Record<string, unknown> | null;
        const ea = (ms?.expertAgree as number) ?? 0;
        const ed = (ms?.expertDisagree as number) ?? 0;
        if (ea > 0) qualifyingWithExpertAgree++;
        if (ed > 0) qualifyingWithExpertDisagree++;
        if (ms?.expertTopRationale) qualifyingWithRationale++;
      }
    }
  }
  console.log(`  projections w/ expertAgree > 0:       ${qualifyingWithExpertAgree}`);
  console.log(`  projections w/ expertDisagree > 0:    ${qualifyingWithExpertDisagree}`);
  console.log(`  projections w/ expertTopRationale:    ${qualifyingWithRationale}`);

  await p.$disconnect();
})();
