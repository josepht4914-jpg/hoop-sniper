// Look up LeBron James's Prisma playerId + his next upcoming gameId(s).
// Read-only diagnostic. Run with:
//   DATABASE_URL=<prod-url> npx ts-node packages/backend/src/scripts/findLebronIds.ts
//
// Prints LeBron's player row (matched by NBA externalId 2544 with a
// firstName/lastName fallback) and the next 3 unfinished games for
// his current team.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient();
  try {
    // NBA.com playerId for LeBron James is 2544 — Player.externalId
    // stores that value in our schema. Fall back to name match if
    // externalId mismatches (different external feed conventions).
    const lebron =
      (await prisma.player.findUnique({
        where: { externalId: "2544" },
        include: { team: { select: { id: true, name: true, abbreviation: true } } },
      })) ??
      (await prisma.player.findFirst({
        where: { firstName: { equals: "LeBron", mode: "insensitive" }, lastName: { equals: "James", mode: "insensitive" } },
        include: { team: { select: { id: true, name: true, abbreviation: true } } },
      }));

    if (!lebron) {
      console.log("No player found for LeBron James (externalId 2544 or name match).");
      return;
    }

    console.log("Player:");
    console.log(`  playerId   = ${lebron.id}`);
    console.log(`  externalId = ${lebron.externalId}`);
    console.log(`  name       = ${lebron.firstName} ${lebron.lastName}`);
    console.log(`  team       = ${lebron.team?.abbreviation ?? "-"} (${lebron.team?.name ?? "no team"})`);
    console.log(`  teamId     = ${lebron.teamId ?? "-"}`);

    if (!lebron.teamId) {
      console.log("\nNo teamId on player — cannot resolve upcoming games.");
      return;
    }

    const now = new Date();
    const games = await prisma.game.findMany({
      where: {
        OR: [{ homeTeamId: lebron.teamId }, { awayTeamId: lebron.teamId }],
        date: { gte: now },
        homeScore: null,
        awayScore: null,
      },
      orderBy: { date: "asc" },
      take: 3,
      include: {
        homeTeam: { select: { abbreviation: true } },
        awayTeam: { select: { abbreviation: true } },
      },
    });

    console.log(`\nNext ${games.length} upcoming game(s):`);
    for (const g of games) {
      console.log(
        `  gameId=${g.id}  ${g.date.toISOString()}  ${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
