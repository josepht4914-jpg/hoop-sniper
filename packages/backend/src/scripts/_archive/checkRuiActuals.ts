import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const rui = await p.player.findFirst({
    where: { lastName: { contains: "Hachimura", mode: "insensitive" } },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!rui) { console.log("Rui not found"); process.exit(1); }
  console.log(`${rui.firstName} ${rui.lastName} (${rui.id})\n`);

  const logs = await p.playerGameLog.findMany({
    where: { playerId: rui.id },
    orderBy: { game: { date: "desc" } },
    take: 10,
    select: {
      points: true,
      rebounds: true,
      assists: true,
      minutes: true,
      fetchedAt: true,
      game: {
        select: {
          id: true,
          date: true,
          homeScore: true,
          awayScore: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });
  console.log("Last 10 game logs:");
  for (const l of logs) {
    const dt = l.game.date.toISOString().slice(0, 16).replace("T", " ");
    const matchup = `${l.game.awayTeam.abbreviation}@${l.game.homeTeam.abbreviation}`;
    const final = l.game.homeScore != null ? `${l.game.awayScore}-${l.game.homeScore}` : "in progress?";
    const fetched = l.fetchedAt.toISOString().slice(5, 16).replace("T", " ");
    console.log(
      `  ${dt} ${matchup.padEnd(7)} ${final.padEnd(10)} | Rui ${l.points}p/${l.rebounds}r/${l.assists}a/${l.minutes}m | fetched ${fetched}`,
    );
  }

  // Check tonight's LAL@HOU specifically
  console.log("\nLAL@HOU games (any state):");
  const lalhou = await p.game.findMany({
    where: {
      OR: [
        { homeTeam: { abbreviation: "LAL" }, awayTeam: { abbreviation: "HOU" } },
        { homeTeam: { abbreviation: "HOU" }, awayTeam: { abbreviation: "LAL" } },
      ],
      date: { gte: new Date(Date.now() - 2 * 86_400_000) },
    },
    select: {
      id: true,
      externalId: true,
      date: true,
      homeScore: true,
      awayScore: true,
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      playerGameLogs: {
        where: { playerId: rui.id },
        select: { points: true, minutes: true, fetchedAt: true },
      },
    },
    orderBy: { date: "desc" },
  });
  for (const g of lalhou) {
    const final = g.homeScore != null ? `FINAL ${g.awayScore}-${g.homeScore}` : "NOT FINAL (still in progress in DB)";
    console.log(
      `  ${g.date.toISOString()} ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation} ${final} (${g.externalId})`,
    );
    if (g.playerGameLogs.length > 0) {
      const log = g.playerGameLogs[0];
      console.log(`    Rui log: ${log.points}p/${log.minutes}m  fetched ${log.fetchedAt.toISOString()}`);
    } else {
      console.log(`    Rui log: NONE`);
    }
  }

  await p.$disconnect();
})();
