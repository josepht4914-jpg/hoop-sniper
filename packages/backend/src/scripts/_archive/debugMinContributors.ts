// Query Shot table directly to see shots30d for each MIN player relative to
// the MIN/DEN game date. shots30d is what computeUsageRedistribution sorts
// volume absorbers by.
import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const game = await prisma.game.findFirst({
    where: { id: "cmo5ukn9u023lwzvx92627eof" },
    include: { homeTeam: true, awayTeam: true },
  });
  if (!game) {
    console.log("not found");
    await prisma.$disconnect();
    return;
  }
  const cutoff = new Date(game.date);
  cutoff.setDate(cutoff.getDate() - 30);
  console.log(`MIN/DEN @ ${game.date.toISOString().slice(0, 10)} — shots30d cutoff ${cutoff.toISOString().slice(0, 10)}`);

  const players = await prisma.player.findMany({
    where: { teamId: game.homeTeamId },
    select: { id: true, firstName: true, lastName: true, position: true },
  });
  const rows: Array<{
    name: string;
    pos: string;
    shots30d: number;
    seasonMpg: number;
    last10Mpg: number;
    baselinePpg: number;
  }> = [];
  for (const p of players) {
    const shots = await prisma.shot.count({
      where: {
        playerId: p.id,
        createdAt: { gte: cutoff, lt: game.date },
      },
    });
    // approximate season MPG from latest playerStats row
    const stats = await prisma.playerStats.findFirst({
      where: { playerId: p.id, scope: "season" },
      orderBy: { fetchedAt: "desc" },
      select: { minutesPerGame: true, pointsPerGame: true, gamesPlayed: true },
    });
    const last10Logs = await prisma.playerGameLog.findMany({
      where: { playerId: p.id, minutes: { gt: 0 } },
      orderBy: { game: { date: "desc" } },
      take: 10,
      select: { minutes: true, points: true },
    });
    const last10Mpg =
      last10Logs.length > 0
        ? last10Logs.reduce((s, l) => s + (l.minutes ?? 0), 0) /
          last10Logs.length
        : 0;
    const last10Ppg =
      last10Logs.length > 0
        ? last10Logs.reduce((s, l) => s + (l.points ?? 0), 0) /
          last10Logs.length
        : 0;
    rows.push({
      name: `${p.firstName} ${p.lastName}`,
      pos: p.position ?? "",
      shots30d: shots,
      seasonMpg: stats ? stats.minutesPerGame ?? 0 : 0,
      last10Mpg,
      baselinePpg: last10Ppg,
    });
  }
  rows.sort((a, b) => b.shots30d - a.shots30d);
  console.log(
    `  ${"name".padEnd(24)} ${"pos".padEnd(5)} ${"shots30d".padStart(8)} ${"seasonMpg".padStart(9)} ${"last10Mpg".padStart(9)} ${"baseppg".padStart(7)}  headroom`,
  );
  for (const r of rows) {
    if (r.last10Mpg === 0) continue;
    const headroom = (r.seasonMpg || r.last10Mpg) < 28;
    console.log(
      `  ${r.name.padEnd(24)} ${r.pos.padEnd(5)} ${r.shots30d.toString().padStart(8)} ${r.seasonMpg.toFixed(1).padStart(9)} ${r.last10Mpg.toFixed(1).padStart(9)} ${r.baselinePpg.toFixed(1).padStart(7)}  ${headroom}`,
    );
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
