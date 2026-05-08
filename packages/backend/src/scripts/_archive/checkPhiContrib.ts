import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const phi = await prisma.team.findFirst({ where: { abbreviation: "PHI" } });
  if (!phi) return;
  const players = await prisma.player.findMany({
    where: { teamId: phi.id },
  });
  const cutoff = new Date("2026-05-01");
  const start = new Date(cutoff.getTime() - 30 * 86400000);
  const rows: Array<{ name: string; shots: number; minutes: number }> = [];
  for (const p of players) {
    const shots = await prisma.shot.count({
      where: { playerId: p.id, createdAt: { gte: start, lt: cutoff } },
    });
    const logs = await prisma.playerGameLog.findMany({
      where: { playerId: p.id, minutes: { gt: 0 } },
      orderBy: { game: { date: "desc" } },
      take: 10,
    });
    const avgMin =
      logs.length > 0 ? logs.reduce((s, l) => s + (l.minutes ?? 0), 0) / logs.length : 0;
    rows.push({ name: `${p.firstName} ${p.lastName}`, shots, minutes: avgMin });
  }
  rows.sort((a, b) => b.shots - a.shots);
  for (const r of rows.slice(0, 12)) {
    console.log(`  ${r.name.padEnd(24)} shots30d=${r.shots} avgMin(L10)=${r.minutes.toFixed(1)}`);
  }
  await prisma.$disconnect();
})();
