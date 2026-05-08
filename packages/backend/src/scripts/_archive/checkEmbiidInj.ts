import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const player = await prisma.player.findFirst({
    where: { lastName: { contains: "Embiid", mode: "insensitive" } },
  });
  if (!player) {
    console.log("not found");
    await prisma.$disconnect();
    return;
  }
  const reports = await prisma.injuryReport.findMany({
    where: { playerId: player.id },
    orderBy: { reportedAt: "desc" },
    take: 5,
  });
  console.log(`${player.firstName} ${player.lastName}:`);
  for (const r of reports) {
    console.log(`  ${r.reportedAt.toISOString()} | ${r.status.padEnd(15)} | ${r.note ?? ""}`);
  }
  await prisma.$disconnect();
})();
