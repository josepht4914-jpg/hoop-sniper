import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const player = await prisma.player.findFirst({
    where: { lastName: { contains: "McDaniels", mode: "insensitive" }, firstName: { contains: "Jaden", mode: "insensitive" } },
  });
  if (!player) {
    console.log("not found");
    await prisma.$disconnect();
    return;
  }
  console.log(`Player: ${player.firstName} ${player.lastName}`);

  const logs = await prisma.playerGameLog.findMany({
    where: { playerId: player.id },
    include: { game: { select: { date: true, homeTeam: true, awayTeam: true } } },
    orderBy: { game: { date: "desc" } },
    take: 50,
  });
  const played = logs.filter((g) => (g.minutes ?? 0) > 0);
  console.log(`\nLast ${played.length} played games (most recent first):`);
  for (const g of played.slice(0, 25)) {
    const min = g.minutes ?? 0;
    const pts = g.points ?? 0;
    const ppm = min > 0 ? pts / min : 0;
    const reb = g.rebounds ?? 0;
    const ast = g.assists ?? 0;
    const stl = g.steals ?? 0;
    const blk = g.blocks ?? 0;
    const opp =
      g.game.homeTeam.id === player.teamId
        ? g.game.awayTeam.abbreviation
        : g.game.homeTeam.abbreviation;
    console.log(
      `  ${g.game.date.toISOString().slice(0, 10)} vs ${opp.padEnd(3)} | ${min.toFixed(1).padStart(4)}m | ${pts.toString().padStart(2)} pts (${ppm.toFixed(2)}/min) | ${reb}r/${ast}a | ${stl}s/${blk}b`,
    );
  }

  // Sort by minutes and bucket — heavy min vs light min, compute mean PPG / pts per min
  const sorted = [...played].sort((a, b) => (b.minutes ?? 0) - (a.minutes ?? 0));
  const top = sorted.slice(0, Math.floor(sorted.length / 3));
  const bot = sorted.slice(-Math.floor(sorted.length / 3));
  function avg(arr: number[]) {
    return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
  }
  const topMin = top.map((g) => g.minutes ?? 0);
  const topPts = top.map((g) => g.points ?? 0);
  const topPpm = top.map((g) => ((g.minutes ?? 0) > 0 ? (g.points ?? 0) / (g.minutes ?? 1) : 0));
  const botMin = bot.map((g) => g.minutes ?? 0);
  const botPts = bot.map((g) => g.points ?? 0);
  const botPpm = bot.map((g) => ((g.minutes ?? 0) > 0 ? (g.points ?? 0) / (g.minutes ?? 1) : 0));
  console.log(`\nTop-${top.length} minute games:`);
  console.log(
    `  avg minutes: ${avg(topMin).toFixed(1)} | avg pts: ${avg(topPts).toFixed(1)} | avg pts/min: ${avg(topPpm).toFixed(3)}`,
  );
  console.log(`Bot-${bot.length} minute games:`);
  console.log(
    `  avg minutes: ${avg(botMin).toFixed(1)} | avg pts: ${avg(botPts).toFixed(1)} | avg pts/min: ${avg(botPpm).toFixed(3)}`,
  );
  console.log(
    `\nIf points scaled linearly with minutes, pts/min should be ~equal.`,
  );
  const heavyImplied = avg(topPpm) * 36;
  const lightImplied = avg(botPpm) * 36;
  console.log(`  Per-36 from heavy games: ${heavyImplied.toFixed(1)}`);
  console.log(`  Per-36 from light games: ${lightImplied.toFixed(1)}`);
  console.log(
    `  Delta: ${(heavyImplied - lightImplied).toFixed(1)} (positive = scoring rate stays high in heavy-min games; negative = he scores LESS efficiently in heavy-min games — usually the defensive-load signal)`,
  );

  // Reference: Anthony Edwards (offensive star) for contrast.
  const edwards = await prisma.player.findFirst({
    where: { lastName: { contains: "Edwards", mode: "insensitive" }, firstName: { contains: "Anthony", mode: "insensitive" } },
  });
  if (edwards) {
    const eLogs = await prisma.playerGameLog.findMany({
      where: { playerId: edwards.id, minutes: { gt: 0 } },
      orderBy: { game: { date: "desc" } },
      take: 30,
    });
    const eSorted = [...eLogs].sort((a, b) => (b.minutes ?? 0) - (a.minutes ?? 0));
    const eTop = eSorted.slice(0, Math.floor(eSorted.length / 3));
    const eBot = eSorted.slice(-Math.floor(eSorted.length / 3));
    const eTopPpm = eTop.map((g) => ((g.minutes ?? 0) > 0 ? (g.points ?? 0) / (g.minutes ?? 1) : 0));
    const eBotPpm = eBot.map((g) => ((g.minutes ?? 0) > 0 ? (g.points ?? 0) / (g.minutes ?? 1) : 0));
    console.log(`\n--- Reference: Anthony Edwards (offensive star, NOT a defensive specialist) ---`);
    console.log(
      `  Heavy-min per-36: ${(avg(eTopPpm) * 36).toFixed(1)} | Light-min per-36: ${(avg(eBotPpm) * 36).toFixed(1)} | Delta: ${(avg(eTopPpm) * 36 - avg(eBotPpm) * 36).toFixed(1)}`,
    );
  }

  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
