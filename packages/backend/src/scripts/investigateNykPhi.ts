// Investigate NYK vs PHI series: did the May 6 game ingest properly?
// User reports tonight's projection (15-point spread, similar to game 2)
// suggests the May 6 game data is missing from ELO/calibration.
import dotenv from "dotenv";
// Don't override — let the shell DATABASE_URL win so we can target prod Neon.
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const nyk = await p.team.findFirst({ where: { abbreviation: "NYK" } });
  const phi = await p.team.findFirst({ where: { abbreviation: "PHI" } });
  if (!nyk || !phi) {
    console.log("Missing team:", { nyk: !!nyk, phi: !!phi });
    return;
  }
  console.log(`NYK id=${nyk.id} | PHI id=${phi.id}\n`);

  // All games between these two teams in last 60 days
  const games = await p.game.findMany({
    where: {
      OR: [
        { homeTeamId: nyk.id, awayTeamId: phi.id },
        { homeTeamId: phi.id, awayTeamId: nyk.id },
      ],
      date: { gte: new Date(Date.now() - 60 * 86400000) },
    },
    orderBy: { date: "asc" },
    select: {
      id: true,
      externalId: true,
      date: true,
      homeTeamId: true,
      homeScore: true,
      awayScore: true,
      updatedAt: true,
    },
  });
  console.log("=== GAMES (last 60 days) ===");
  for (const g of games) {
    const home = g.homeTeamId === nyk.id ? "NYK" : "PHI";
    const away = g.homeTeamId === nyk.id ? "PHI" : "NYK";
    const score =
      g.homeScore != null && g.awayScore != null
        ? `${g.homeScore}-${g.awayScore}`
        : "NULL-NULL ⚠";
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${away} @ ${home}  ${score}  extId=${g.externalId}  upd=${g.updatedAt.toISOString().slice(0, 19)}`,
    );
  }

  // ELO history for both teams (last 14 entries)
  console.log("\n=== ELO HISTORY (NYK, last 14) ===");
  const nykElo = await p.eloHistory.findMany({
    where: { teamId: nyk.id },
    orderBy: { gameDate: "desc" },
    take: 14,
    select: { gameDate: true, delta: true, postRating: true, gameId: true },
  });
  for (const e of nykElo) {
    console.log(
      `  ${e.gameDate.toISOString().slice(0, 10)}  Δ=${e.delta.toFixed(2).padStart(7)}  post=${e.postRating.toFixed(0)}  gameId=${e.gameId}`,
    );
  }
  console.log("\n=== ELO HISTORY (PHI, last 14) ===");
  const phiElo = await p.eloHistory.findMany({
    where: { teamId: phi.id },
    orderBy: { gameDate: "desc" },
    take: 14,
    select: { gameDate: true, delta: true, postRating: true, gameId: true },
  });
  for (const e of phiElo) {
    console.log(
      `  ${e.gameDate.toISOString().slice(0, 10)}  Δ=${e.delta.toFixed(2).padStart(7)}  post=${e.postRating.toFixed(0)}  gameId=${e.gameId}`,
    );
  }

  // Cross-reference: for each game in `games`, is there a matching EloHistory row?
  console.log("\n=== GAME → ELO COVERAGE ===");
  for (const g of games) {
    const nykHas = await p.eloHistory.count({ where: { teamId: nyk.id, gameId: g.id } });
    const phiHas = await p.eloHistory.count({ where: { teamId: phi.id, gameId: g.id } });
    const home = g.homeTeamId === nyk.id ? "NYK" : "PHI";
    const away = g.homeTeamId === nyk.id ? "PHI" : "NYK";
    const ok = nykHas === 1 && phiHas === 1;
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${away}@${home}  scoresOk=${g.homeScore != null}  NYK-elo=${nykHas}  PHI-elo=${phiHas}  ${ok ? "✓" : "✗"}`,
    );
  }

  // Check if there's a tonight game (PHI home)
  console.log("\n=== TONIGHT'S GAME ===");
  const tonight = games.find(
    (g) =>
      g.date.getTime() > Date.now() - 12 * 3600 * 1000 &&
      g.date.getTime() < Date.now() + 36 * 3600 * 1000,
  );
  if (tonight) {
    console.log(
      `  ${tonight.date.toISOString()} | extId=${tonight.externalId} | home=${tonight.homeTeamId === nyk.id ? "NYK" : "PHI"}`,
    );
    // Pull ELO ratings as of now
    const nykNow = await p.eloRating.findUnique({ where: { teamId: nyk.id } });
    const phiNow = await p.eloRating.findUnique({ where: { teamId: phi.id } });
    console.log(`  NYK current ELO = ${nykNow?.rating.toFixed(0) ?? "?"}`);
    console.log(`  PHI current ELO = ${phiNow?.rating.toFixed(0) ?? "?"}`);
    if (nykNow && phiNow) {
      // Standard 538-style ELO → margin: diff/28 ≈ pts at neutral
      const diff = nykNow.rating - phiNow.rating;
      const phiHomeAdv = tonight.homeTeamId === phi.id ? -3.5 : 3.5; // home court ~3.5 pts
      const projMargin = diff / 28 + phiHomeAdv;
      console.log(
        `  ELO diff = ${diff.toFixed(0)} | home court adj = ${phiHomeAdv} | projected margin = ${projMargin.toFixed(1)} (positive = NYK favored)`,
      );
    }
  } else {
    console.log("  No tonight game found in window.");
  }

  await p.$disconnect();
})();
