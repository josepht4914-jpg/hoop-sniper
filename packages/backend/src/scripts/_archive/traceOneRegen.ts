// Trace ONE regen to see what's blocking PPP writes.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // SAS @ MIN tomorrow (May 9) — has MA but PPP=0
  const game = await p.game.findFirst({
    where: { externalId: "nbagame_0042500223" }, // educated guess; will fall back
    select: { id: true, date: true, externalId: true },
  });
  // Actually just pick the first upcoming game with stale MA
  const target = await p.game.findFirst({
    where: {
      homeScore: null,
      date: { gt: new Date(), lt: new Date(Date.now() + 3 * 86400000) },
    },
    orderBy: { date: "asc" },
    select: {
      id: true,
      date: true,
      externalId: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  if (!target) throw new Error("no target game");
  console.log(
    `target: ${target.awayTeam.abbreviation} @ ${target.homeTeam.abbreviation} on ${target.date.toISOString()}`,
  );
  console.log(`gameId: ${target.id}, externalId: ${target.externalId}`);
  console.log(`now: ${new Date().toISOString()}`);
  const minsToTip = (target.date.getTime() - Date.now()) / 60000;
  console.log(`mins to tip: ${minsToTip.toFixed(1)}`);

  // Clear MA so it regenerates
  await p.matchupAnalysis.deleteMany({ where: { gameId: target.id } });
  console.log("cleared MA");

  const pppBefore = await p.playerPropPrediction.count({ where: { gameId: target.id } });
  console.log(`PPP before: ${pppBefore}`);

  const t0 = Date.now();
  console.log("calling analyzeMatchup...");
  const result = await analyzeMatchup(p, target.id);
  console.log(`analyzeMatchup completed in ${Date.now() - t0}ms`);

  const mp = (result.modelProjection ?? {}) as { impliedMargin?: number };
  console.log(
    `  modelProjection.impliedMargin = ${mp.impliedMargin?.toFixed(2) ?? "?"}`,
  );

  // Look at the player projections in the result
  const pps = (result.playerProjections ?? []) as Array<{
    playerId: string;
    pointsMid?: number;
    reboundsMid?: number;
    assistsMid?: number;
  }>;
  console.log(`playerProjections in result: ${pps.length}`);
  if (pps.length > 0) {
    console.log("  first 3:");
    for (const pp of pps.slice(0, 3)) {
      console.log(
        `    ${pp.playerId.slice(-8)}  pts=${pp.pointsMid?.toFixed(1)}  reb=${pp.reboundsMid?.toFixed(1)}  ast=${pp.assistsMid?.toFixed(1)}`,
      );
    }
  }

  const pppAfter = await p.playerPropPrediction.count({ where: { gameId: target.id } });
  console.log(`PPP after: ${pppAfter}`);

  await p.$disconnect();
})();
