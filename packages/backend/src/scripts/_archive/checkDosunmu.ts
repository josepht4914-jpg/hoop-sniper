import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const player = await prisma.player.findFirst({
    where: {
      OR: [
        { firstName: { contains: "Ayo", mode: "insensitive" } },
        { lastName: { contains: "Dosunmu", mode: "insensitive" } },
      ],
    },
  });
  if (!player) {
    console.log("not found");
    await prisma.$disconnect();
    return;
  }
  console.log(`Player: ${player.firstName} ${player.lastName} (${player.id})`);

  const logs = await prisma.playerGameLog.findMany({
    where: { playerId: player.id },
    include: { game: { select: { date: true, homeTeamId: true, awayTeamId: true } } },
    orderBy: { game: { date: "desc" } },
    take: 25,
  });
  console.log(`\nLast ${logs.length} games:`);
  for (const g of logs) {
    const pts = g.points ?? 0;
    const reb = g.rebounds ?? 0;
    const ast = g.assists ?? 0;
    const pra = pts + reb + ast;
    const min = g.minutes ?? 0;
    const dnp = min === 0;
    console.log(
      `  ${g.game.date.toISOString().slice(0, 10)} | ${min.toFixed(1)}m | ${pts} pts / ${reb} reb / ${ast} ast = ${pra} PRA${dnp ? " [DNP]" : ""}`,
    );
  }

  function stats(arr: number[]) {
    if (!arr.length) return { mean: 0, median: 0 };
    const sorted = [...arr].sort((a, b) => a - b);
    const median =
      sorted.length % 2 === 0
        ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
        : sorted[(sorted.length - 1) / 2];
    const mean = arr.reduce((s, x) => s + x, 0) / arr.length;
    return { mean, median };
  }

  const played = logs.filter((g) => (g.minutes ?? 0) > 0);
  const last7 = played.slice(0, 7);
  const last15 = played.slice(0, 15);
  for (const w of [
    { name: "last7 (played)", g: last7 },
    { name: "last15 (played)", g: last15 },
  ]) {
    const pts = w.g.map((g) => g.points ?? 0);
    const reb = w.g.map((g) => g.rebounds ?? 0);
    const ast = w.g.map((g) => g.assists ?? 0);
    const pra = w.g.map(
      (g) => (g.points ?? 0) + (g.rebounds ?? 0) + (g.assists ?? 0),
    );
    const min = w.g.map((g) => g.minutes ?? 0);
    console.log(`\n${w.name} (n=${w.g.length}):`);
    console.log(
      `  MIN: mean=${stats(min).mean.toFixed(1)} median=${stats(min).median.toFixed(1)}`,
    );
    console.log(
      `  PTS: mean=${stats(pts).mean.toFixed(1)} median=${stats(pts).median.toFixed(1)}`,
    );
    console.log(
      `  REB: mean=${stats(reb).mean.toFixed(1)} median=${stats(reb).median.toFixed(1)}`,
    );
    console.log(
      `  AST: mean=${stats(ast).mean.toFixed(1)} median=${stats(ast).median.toFixed(1)}`,
    );
    console.log(
      `  PRA: mean=${stats(pra).mean.toFixed(1)} median=${stats(pra).median.toFixed(1)}`,
    );
    console.log(`  PRA values: [${pra.join(", ")}]`);
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
