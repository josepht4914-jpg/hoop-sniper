// Confirm Prisma's `not: <value>` behavior on a nullable Boolean.
// Earlier audit found `dnp: { not: true }` returning 0 when 70 rows
// existed with `dnp = NULL`. Verify in isolation, then check workarounds.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const target = await p.game.findFirst({
    where: { externalId: "nbagame_0042500213" },
    select: { id: true },
  });
  if (!target) throw new Error("target game not found");
  const gameId = target.id;

  console.log(`Test gameId: ${gameId}\n`);
  const all = await p.playerPropPrediction.count({ where: { gameId } });
  console.log(`A. count, no dnp filter        : ${all}`);
  const dnpTrue = await p.playerPropPrediction.count({ where: { gameId, dnp: true } });
  console.log(`B. count, dnp = true           : ${dnpTrue}`);
  const dnpFalse = await p.playerPropPrediction.count({ where: { gameId, dnp: false } });
  console.log(`C. count, dnp = false          : ${dnpFalse}`);
  const dnpNull = await p.playerPropPrediction.count({ where: { gameId, dnp: null } });
  console.log(`D. count, dnp = null           : ${dnpNull}`);
  const notTrue = await p.playerPropPrediction.count({
    where: { gameId, dnp: { not: true } },
  });
  console.log(`E. count, dnp: { not: true }   : ${notTrue}   ← THIS IS THE BUG`);
  // Workarounds
  const orPattern = await p.playerPropPrediction.count({
    where: {
      gameId,
      OR: [{ dnp: { not: true } }, { dnp: null }],
    },
  });
  console.log(`F. count, OR not-true OR null  : ${orPattern}   (workaround #1)`);
  // Prisma BoolNullableFilter doesn't support `in`, so the OR pattern (F)
  // is the canonical workaround. Skip this test.

  console.log(`\n=== Diagnosis ===`);
  console.log(
    `Total = ${all} = (dnpTrue ${dnpTrue}) + (dnpFalse ${dnpFalse}) + (dnpNull ${dnpNull})`,
  );
  console.log(
    `Bug confirmed: notTrue=${notTrue} should be ${dnpFalse + dnpNull} (false + null) but is ${notTrue}.`,
  );
  await p.$disconnect();
})();
