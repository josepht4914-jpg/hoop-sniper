// Refresh expert consensus for upcoming games. By default runs across
// every NBA game in the next 30 hours that hasn't finished. Pass a
// specific gameId as the first arg to scope to one game.
//
// Usage:
//   npx tsx src/scripts/verifyExpertConsensus.ts                 # all upcoming
//   npx tsx src/scripts/verifyExpertConsensus.ts <gameId>        # one game
//
// Env:
//   PROPEDGE_CLAUDE_BACKEND=cli  → uses Claude Code subscription
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import {
  fetchExpertConsensus,
  loadExpertAgreement,
  agreementForLeaning,
} from "../services/consensus/expertConsensus";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const arg = process.argv[2];

  let gameIds: string[];
  if (arg) {
    gameIds = [arg];
    console.log(`=== Single-game mode: ${arg} ===\n`);
  } else {
    const upcoming = await prisma.game.findMany({
      where: {
        date: {
          gte: new Date(Date.now() - 6 * 3600 * 1000),
          lt: new Date(Date.now() + 30 * 3600 * 1000),
        },
        homeScore: null,
      },
      orderBy: { date: "asc" },
      include: { homeTeam: true, awayTeam: true },
    });
    gameIds = upcoming.map((g) => g.id);
    console.log(`=== Refreshing ${upcoming.length} upcoming game(s) ===`);
    for (const g of upcoming) {
      console.log(
        `  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}  ${g.date.toISOString().slice(0, 16).replace("T", " ")}  ${g.id}`,
      );
    }
    console.log("");
  }

  let totalSlices = 0;
  let totalExtracted = 0;
  let totalMatched = 0;
  let totalWritten = 0;

  for (const gameId of gameIds) {
    const game = await prisma.game.findUnique({
      where: { id: gameId },
      include: { homeTeam: true, awayTeam: true },
    });
    const label = game
      ? `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`
      : gameId;
    process.stdout.write(`\n— ${label} (${gameId}) ... `);
    const t0 = Date.now();
    const r = await fetchExpertConsensus(prisma, gameId);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `${elapsed}s · ${r.scanned} slices · ${r.picksExtracted} extracted · ${r.picksMatched} matched · ${r.picksWritten} written`,
    );
    if (r.errors.length > 0) {
      for (const e of r.errors.slice(0, 3)) console.log(`    ! ${e}`);
    }
    totalSlices += r.scanned;
    totalExtracted += r.picksExtracted;
    totalMatched += r.picksMatched;
    totalWritten += r.picksWritten;
  }

  console.log(
    `\n=== Done · ${totalSlices} slices · ${totalExtracted} extracted · ${totalMatched} matched · ${totalWritten} written ===`,
  );

  // Per-game summary of what's now stored.
  console.log(`\n=== Stored expert picks ===`);
  for (const gameId of gameIds) {
    const game = await prisma.game.findUnique({
      where: { id: gameId },
      include: { homeTeam: true, awayTeam: true },
    });
    const label = game
      ? `${game.awayTeam.abbreviation} @ ${game.homeTeam.abbreviation}`
      : gameId;
    const rows = await prisma.expertPick.findMany({
      where: { gameId, playerId: { not: null } },
      include: { player: true },
      orderBy: [{ playerNameRaw: "asc" }, { stat: "asc" }],
    });
    if (rows.length === 0) {
      console.log(`\n  ${label}: (no matched picks)`);
      continue;
    }
    console.log(`\n  ${label}:`);
    for (const e of rows) {
      const p = e.player ? `${e.player.firstName} ${e.player.lastName}` : "?";
      console.log(
        `    ${p.padEnd(24)} ${e.stat.padEnd(8)} ${(e.side ?? "?").padEnd(5)} ${e.line ?? "?"}  src=${e.source}`,
      );
    }
  }

  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
