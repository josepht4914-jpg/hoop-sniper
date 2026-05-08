import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const player = await prisma.player.findFirst({
    where: { lastName: { contains: "Pritchard", mode: "insensitive" } },
  });
  if (!player) {
    await prisma.$disconnect();
    return;
  }
  console.log(`${player.firstName} ${player.lastName}`);
  const logs = await prisma.playerGameLog.findMany({
    where: { playerId: player.id, minutes: { gt: 0 } },
    include: { game: { select: { date: true, homeTeamId: true, homeTeam: true, awayTeam: true } } },
    orderBy: { game: { date: "desc" } },
    take: 20,
  });
  console.log("\nLast 20 played games:");
  for (const g of logs) {
    const pts = g.points ?? 0;
    const reb = g.rebounds ?? 0;
    const ast = g.assists ?? 0;
    const pra = pts + reb + ast;
    const opp =
      g.game.homeTeamId === player.teamId
        ? g.game.awayTeam.abbreviation
        : g.game.homeTeam.abbreviation;
    const isHome = g.game.homeTeamId === player.teamId;
    const minStr = (g.minutes ?? 0).toFixed(0).padStart(2);
    console.log(
      `  ${g.game.date.toISOString().slice(0, 10)} ${isHome ? "vs" : "@ "} ${opp.padEnd(3)} | ${minStr}m | ${pts.toString().padStart(2)} pts / ${reb.toString().padStart(2)} reb / ${ast.toString().padStart(2)} ast = ${pra.toString().padStart(3)} PRA`,
    );
  }

  function median(arr: number[]) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }
  function mean(arr: number[]) {
    return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
  }
  const last7 = logs.slice(0, 7);
  const last10 = logs.slice(0, 10);
  for (const w of [
    { name: "last7", g: last7 },
    { name: "last10", g: last10 },
  ]) {
    const pts = w.g.map((g) => g.points ?? 0);
    const reb = w.g.map((g) => g.rebounds ?? 0);
    const ast = w.g.map((g) => g.assists ?? 0);
    const pra = w.g.map((g) => (g.points ?? 0) + (g.rebounds ?? 0) + (g.assists ?? 0));
    console.log(`\n${w.name} (n=${w.g.length}):`);
    console.log(`  PTS  median=${median(pts).toFixed(1)} (mean ${mean(pts).toFixed(1)})  values=[${pts.join(",")}]`);
    console.log(`  REB  median=${median(reb).toFixed(1)} (mean ${mean(reb).toFixed(1)})  values=[${reb.join(",")}]`);
    console.log(`  AST  median=${median(ast).toFixed(1)} (mean ${mean(ast).toFixed(1)})  values=[${ast.join(",")}]`);
    console.log(`  PRA  median=${median(pra).toFixed(1)} (mean ${mean(pra).toFixed(1)})  values=[${pra.join(",")}]`);
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
