// One-shot: compute TeamScheduleContext rows for every team's full
// game sequence over the last year. Pure analysis — no NBA ingest.
// Idempotent. Run once after the schema is applied; the scheduler
// then keeps it fresh on each daily tick.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { recomputeTeamScheduleContext } from "../services/analytics/scheduleContext";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  console.log("Recomputing TeamScheduleContext for last 365 days...");
  const t0 = Date.now();
  const result = await recomputeTeamScheduleContext(prisma);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`Done in ${dt}s. ${result.teamsProcessed} teams, ${result.rowsWritten} rows written.`);

  // Spot-check: print a few altitude flags + road-trip legs from the
  // last 30 days so the operator can sanity-check.
  const sample = await prisma.teamScheduleContext.findMany({
    where: {
      OR: [
        { altitudeFlag: true },
        { roadTripLeg: { gte: 4 } },
        { tzShiftFromPrev: { gte: 2 } },
      ],
      computedAt: { gte: new Date(Date.now() - 30 * 86_400_000) },
    },
    orderBy: { computedAt: "desc" },
    take: 8,
    include: {
      team: { select: { abbreviation: true } },
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true } },
          awayTeam: { select: { abbreviation: true } },
        },
      },
    },
  });
  console.log("\nSample edge-case rows (altitude / long-road / tz-shift):");
  for (const s of sample) {
    const opp =
      s.game.homeTeam.abbreviation === s.team.abbreviation
        ? s.game.awayTeam.abbreviation
        : s.game.homeTeam.abbreviation;
    console.log(
      `  ${s.team.abbreviation} vs ${opp} (${s.game.date.toISOString().slice(0, 10)}): ` +
        `rest=${s.daysOfRest} road-leg=${s.roadTripLeg} home-streak=${s.homeStreakLength} ` +
        `tz-shift=${s.tzShiftFromPrev} altitude=${s.altitudeFlag} day=${s.isDayGame}`,
    );
  }
  await prisma.$disconnect();
})();
