import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });

  // Find Minnesota
  const min = await prisma.team.findFirst({ where: { abbreviation: "MIN" } });
  if (!min) return;
  console.log(`Team: ${min.name}`);

  // Latest injury reports for MIN
  const injuries = await prisma.injuryReport.findMany({
    where: { player: { teamId: min.id } },
    include: { player: true },
    orderBy: { reportedAt: "desc" },
    take: 30,
  });
  console.log("\nMost recent injury reports (MIN):");
  const seen = new Set<string>();
  for (const i of injuries) {
    if (seen.has(i.playerId)) continue;
    seen.add(i.playerId);
    console.log(
      `  ${i.player.firstName} ${i.player.lastName.padEnd(15)} | ${i.status.padEnd(14)} | ${i.reportedAt.toISOString().slice(0, 10)} | ${i.note ?? ""}`,
    );
  }

  // Top contributors by usage — pull recent stats
  const players = await prisma.player.findMany({
    where: { teamId: min.id },
    include: {
      gameLogs: {
        where: { minutes: { gt: 0 } },
        orderBy: { game: { date: "desc" } },
        take: 10,
      },
    },
  });
  // Per-36 PPG and average minutes
  const summary = players
    .map((p) => {
      const logs = p.gameLogs;
      if (!logs.length) return null;
      const avgMin =
        logs.reduce((s, l) => s + (l.minutes ?? 0), 0) / logs.length;
      const avgPts =
        logs.reduce((s, l) => s + (l.points ?? 0), 0) / logs.length;
      const avgFga =
        logs.reduce((s, l) => s + (l.fgAttempted ?? 0), 0) / logs.length;
      const per36 = avgMin > 0 ? (avgPts / avgMin) * 36 : 0;
      const usage = avgFga; // crude proxy — true usage would need full team possessions
      return {
        name: `${p.firstName} ${p.lastName}`,
        position: p.position ?? "",
        avgMin,
        avgPts,
        avgFga,
        per36,
        usage,
        games: logs.length,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.avgFga - a.avgFga);
  console.log("\nMIN rotation (last 10 played games), sorted by FGA proxy:");
  console.log(
    `  ${"name".padEnd(24)} ${"pos".padEnd(4)} ${"min".padStart(5)} ${"pts".padStart(5)} ${"fga".padStart(5)} ${"per36".padStart(6)} g`,
  );
  for (const s of summary.slice(0, 12)) {
    console.log(
      `  ${s.name.padEnd(24)} ${s.position.padEnd(4)} ${s.avgMin.toFixed(1).padStart(5)} ${s.avgPts.toFixed(1).padStart(5)} ${s.avgFga.toFixed(1).padStart(5)} ${s.per36.toFixed(1).padStart(6)} ${s.games}`,
    );
  }

  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
