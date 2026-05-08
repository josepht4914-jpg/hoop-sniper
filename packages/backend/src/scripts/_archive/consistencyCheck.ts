// Compare PRA consistency across a few archetype players. Uses coefficient
// of variation (stdev / mean) on last 10 played games — the standard
// sports-analytics measure of "how spiky is this guy's output."
import { PrismaClient } from "@prisma/client";

const NAMES: Array<[string, string]> = [
  ["Payton", "Pritchard"], // user-flagged inconsistent
  ["Anthony", "Edwards"],   // star, consistent
  ["Nikola", "Jokić"],      // ultra-consistent
  ["Jamal", "Murray"],      // streaky
  ["Julius", "Randle"],     // moderately consistent
  ["Naz", "Reid"],          // role player, often spiky
  ["Jaden", "McDaniels"],   // role player
  ["Ayo", "Dosunmu"],       // role player
];

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  console.log("name                  PRA mean  median  stdev   CV    IQR/med  archetype");
  for (const [first, last] of NAMES) {
    const player = await prisma.player.findFirst({
      where: { firstName: { contains: first }, lastName: { contains: last, mode: "insensitive" } },
    });
    if (!player) {
      console.log(`${first} ${last}: not found`);
      continue;
    }
    const logs = await prisma.playerGameLog.findMany({
      where: { playerId: player.id, minutes: { gt: 0 } },
      orderBy: { game: { date: "desc" } },
      take: 10,
    });
    if (logs.length < 5) continue;
    const pra = logs.map((g) => (g.points ?? 0) + (g.rebounds ?? 0) + (g.assists ?? 0));
    const sorted = [...pra].sort((a, b) => a - b);
    const mean = pra.reduce((s, x) => s + x, 0) / pra.length;
    const median = sorted.length % 2 === 0 ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2 : sorted[(sorted.length - 1) / 2];
    const variance = pra.reduce((s, x) => s + (x - mean) ** 2, 0) / (pra.length - 1);
    const stdev = Math.sqrt(variance);
    const cv = stdev / mean;
    const q1 = sorted[Math.floor(sorted.length / 4)];
    const q3 = sorted[Math.floor((sorted.length * 3) / 4)];
    const iqr = q3 - q1;
    const iqrOverMedian = iqr / median;
    let archetype: string;
    if (cv < 0.20) archetype = "very consistent";
    else if (cv < 0.30) archetype = "consistent";
    else if (cv < 0.40) archetype = "spiky";
    else archetype = "very spiky";
    const name = `${first} ${last}`.padEnd(20);
    console.log(
      `${name}  ${mean.toFixed(1).padStart(6)}  ${median.toFixed(1).padStart(6)}  ${stdev.toFixed(1).padStart(5)}  ${cv.toFixed(2)}  ${iqrOverMedian.toFixed(2)}     ${archetype}`,
    );
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
