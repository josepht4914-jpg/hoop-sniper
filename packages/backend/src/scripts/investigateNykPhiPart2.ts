// Why didn't ELO process the May 6 game? Check player game logs for
// May 6, recent matchup analyses, and the runEloBackfill behavior.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const may6Game = await p.game.findUnique({
    where: { externalId: "nbagame_0042500212" },
    select: { id: true, date: true, homeScore: true, awayScore: true, updatedAt: true },
  });
  if (!may6Game) {
    console.log("May 6 game not found.");
    return;
  }
  console.log(
    `May 6 game: id=${may6Game.id}\n  date=${may6Game.date.toISOString()}\n  scores=${may6Game.homeScore}-${may6Game.awayScore}\n  updatedAt=${may6Game.updatedAt.toISOString()}`,
  );

  // Box score: are PlayerGameLog rows ingested for this game?
  const logs = await p.playerGameLog.count({ where: { gameId: may6Game.id } });
  console.log(`\nPlayerGameLog rows for May 6 game: ${logs}`);

  // Compare to May 5 game which DID elo-process
  const may5Game = await p.game.findUnique({
    where: { externalId: "nbagame_0042500211" },
    select: { id: true, date: true, updatedAt: true },
  });
  if (may5Game) {
    const logs5 = await p.playerGameLog.count({ where: { gameId: may5Game.id } });
    console.log(`PlayerGameLog rows for May 5 game (control): ${logs5}`);
  }

  // Check if there's an EloHistory row for this game (any team)
  const eloRows = await p.eloHistory.count({ where: { gameId: may6Game.id } });
  console.log(`\nEloHistory rows for May 6 game: ${eloRows}`);

  // Check the highest gameDate in EloHistory overall (system-wide)
  const latestElo = await p.eloHistory.findFirst({
    orderBy: { gameDate: "desc" },
    select: { gameDate: true, teamId: true, gameId: true },
  });
  console.log(
    `\nLatest EloHistory entry system-wide: ${latestElo?.gameDate.toISOString().slice(0, 10)} (gameId ${latestElo?.gameId})`,
  );

  // How many games with scores AFTER the latest ELO entry?
  const gamesWithScoresAfterLastElo = await p.game.findMany({
    where: {
      homeScore: { not: null },
      awayScore: { not: null },
      date: { gt: latestElo?.gameDate ?? new Date(0) },
    },
    select: { id: true, date: true, externalId: true },
    orderBy: { date: "asc" },
  });
  console.log(
    `\nFinished games AFTER latest ELO entry: ${gamesWithScoresAfterLastElo.length}`,
  );
  for (const g of gamesWithScoresAfterLastElo.slice(0, 10)) {
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  extId=${g.externalId}  id=${g.id}`,
    );
  }

  // Check most recent matchup analysis for tonight's game
  const tonightGame = await p.game.findUnique({
    where: { externalId: "nbagame_0042500213" },
    select: { id: true, date: true },
  });
  if (tonightGame) {
    const ma = await p.matchupAnalysis.findFirst({
      where: { gameId: tonightGame.id },
      orderBy: { generatedAt: "desc" },
      select: { generatedAt: true, homeMismatchScore: true, awayMismatchScore: true, modelProjection: true },
    });
    console.log(`\nTonight matchup analysis:`);
    if (ma) {
      console.log(
        `  generatedAt=${ma.generatedAt.toISOString()}  mismatchHome=${ma.homeMismatchScore.toFixed(2)}  mismatchAway=${ma.awayMismatchScore.toFixed(2)}`,
      );
      const mp = ma.modelProjection as { impliedMargin?: number; impliedTotal?: number } | null;
      if (mp) {
        console.log(
          `  modelProjection.impliedMargin=${mp.impliedMargin?.toFixed(2)}  impliedTotal=${mp.impliedTotal?.toFixed(2)}`,
        );
      }
    } else {
      console.log(`  none`);
    }
  }

  // Count props for tonight (PHI home) — see if predictions are stale
  if (tonightGame) {
    // Prisma `not: true` doesn't match NULL on nullable Boolean.
    const props = await p.playerPropPrediction.count({
      where: { gameId: tonightGame.id, OR: [{ dnp: false }, { dnp: null }] },
    });
    const propsRecent = await p.playerPropPrediction.findMany({
      where: { gameId: tonightGame.id, OR: [{ dnp: false }, { dnp: null }] },
      orderBy: { predictedAt: "desc" },
      take: 1,
      select: { predictedAt: true },
    });
    console.log(
      `\nTonight props: ${props} predictions, latest predictedAt=${propsRecent[0]?.predictedAt.toISOString() ?? "?"}`,
    );
  }

  await p.$disconnect();
})();
