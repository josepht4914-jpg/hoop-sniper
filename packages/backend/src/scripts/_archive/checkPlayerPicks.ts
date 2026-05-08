import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  for (const last of ["Cunningham", "Mitchell"]) {
    const player = await p.player.findFirst({
      where: { lastName: { contains: last, mode: "insensitive" } },
      select: { id: true, firstName: true, lastName: true },
    });
    if (!player) continue;
    const picks = await p.expertPick.findMany({
      where: { playerId: player.id, side: { not: null } },
      orderBy: { fetchedAt: "desc" },
      take: 8,
      select: {
        source: true,
        stat: true,
        side: true,
        line: true,
        rationale: true,
      },
    });
    console.log(`\n${player.firstName} ${player.lastName} — ${picks.length} expert picks total`);
    for (const r of picks) {
      console.log(
        `  ${r.source.padEnd(22)}  ${r.stat.padEnd(8)} ${r.side ?? "?"} ${r.line ?? ""}  ${r.rationale ? r.rationale.slice(0, 60) : ""}`,
      );
    }
  }
  await p.$disconnect();
})();
