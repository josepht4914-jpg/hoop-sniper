// Diagnose what's actually stored for Jarrett Allen's PRA line tonight.
// Goal: figure out whether the 46.5 the user sees is (a) a true pregame
// line, (b) a post-tipoff snapshot that's masquerading as pregame, or
// (c) an alt line that snuck through the standard-juice filter.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const allen = await p.player.findFirst({
    where: { firstName: { contains: "Jarrett" }, lastName: "Allen" },
  });
  if (!allen) {
    console.log("Allen not found");
    process.exit(1);
  }
  console.log(`Player: ${allen.firstName} ${allen.lastName} (${allen.id})\n`);

  // Find the most-recent CLE game (tonight's CLE-TOR)
  const game = await p.game.findFirst({
    where: {
      OR: [{ homeTeamId: allen.teamId }, { awayTeamId: allen.teamId }],
      date: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    },
    include: { homeTeam: true, awayTeam: true },
    orderBy: { date: "desc" },
  });
  if (!game) {
    console.log("No recent game found");
    process.exit(0);
  }
  const tipoffMs = game.date.getTime();
  const nowMs = Date.now();
  const tipped = nowMs >= tipoffMs;
  console.log(`Game: ${game.awayTeam.abbreviation}@${game.homeTeam.abbreviation} ${game.date.toISOString()}`);
  console.log(`Tipoff timestamp: ${game.date.toISOString()}`);
  console.log(`Now:              ${new Date(nowMs).toISOString()}`);
  console.log(`Game has tipped: ${tipped}\n`);

  // PlayerPropPrediction rows — these are what loadFirstCapturedLines reads
  const preds = await p.playerPropPrediction.findMany({
    where: { gameId: game.id, playerId: allen.id },
    orderBy: { predictedAt: "asc" },
    select: {
      stat: true,
      bookLine: true,
      bookLineSource: true,
      predictedAt: true,
      predictedMid: true,
    },
  });
  console.log(`PlayerPropPrediction rows for Allen on this game (${preds.length}):`);
  for (const r of preds) {
    const dtMs = r.predictedAt.getTime();
    const wasPregame = dtMs <= tipoffMs;
    console.log(
      `  ${wasPregame ? "PRE-TIP " : "POST-TIP"} ${r.predictedAt.toISOString()}  stat=${r.stat.padEnd(8)} bookLine=${r.bookLine ?? "null"} (${r.bookLineSource ?? "—"}) modelMid=${r.predictedMid}`,
    );
  }

  // Check the saved MatchupAnalysis.playerProjections JSON for what's
  // actually rendering on the page right now
  const ma = await p.matchupAnalysis.findUnique({
    where: { gameId: game.id },
    select: { playerProjections: true, generatedAt: true },
  });
  if (ma) {
    console.log(`\nMatchupAnalysis.generatedAt: ${ma.generatedAt.toISOString()}`);
    const list = Array.isArray(ma.playerProjections) ? (ma.playerProjections as Array<Record<string, unknown>>) : [];
    const allenEntry = list.find((p) => p.playerId === allen.id || p.name === `${allen.firstName} ${allen.lastName}`);
    if (allenEntry) {
      const projs = (allenEntry.projections as Array<Record<string, unknown>>) ?? [];
      const praProj = projs.find((sp) => sp.stat === "pra");
      if (praProj) {
        console.log(`\nSaved PRA projection in MatchupAnalysis JSON:`);
        console.log(`  bookLine: ${JSON.stringify(praProj.bookLine)}`);
        console.log(`  bookLines: ${JSON.stringify(praProj.bookLines)}`);
        console.log(`  mid: ${praProj.mid}, low: ${praProj.low}, high: ${praProj.high}`);
      }
    }
  }
  await p.$disconnect();
})();
