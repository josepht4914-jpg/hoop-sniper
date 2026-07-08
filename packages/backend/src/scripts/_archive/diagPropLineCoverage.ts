// How many of tonight's MatchupAnalysis stat projections have a
// book line attached vs. missing? If lines are systematically missing,
// either Underdog's API is rate-limiting us or the player-name match
// is failing.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Get last 5 days of MA rows for finished + upcoming games to see
  // the trend.
  const games = await p.game.findMany({
    where: {
      date: {
        gte: new Date(Date.now() - 5 * 86_400_000),
        lt: new Date(Date.now() + 1 * 86_400_000),
      },
    },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
      matchupAnalyses: { take: 1, orderBy: { generatedAt: "desc" } },
    },
    orderBy: { date: "desc" },
  });

  console.log(`Game-by-game prop coverage:`);
  console.log(`(stats with bookLine = props the user can actually bet vs the model's read)`);
  console.log("");
  for (const g of games) {
    const ma = g.matchupAnalyses[0];
    if (!ma) {
      console.log(`  ${g.date.toISOString().slice(0, 16)} ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation}: no MA`);
      continue;
    }
    const players = (ma.playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    let totalStats = 0;
    let withLine = 0;
    let withUnderdog = 0;
    let withSGO = 0;
    let withOther = 0;
    for (const pl of players) {
      const stats = (pl.projections as Array<Record<string, unknown>>) ?? [];
      for (const s of stats) {
        totalStats++;
        const bl = s.bookLine as { value?: unknown; book?: unknown } | null;
        if (bl && typeof bl.value === "number") {
          withLine++;
          const book = String(bl.book ?? "");
          if (book.toLowerCase().includes("underdog")) withUnderdog++;
          else if (book.toLowerCase().includes("sgo") || book.toLowerCase().includes("draftkings") || book.toLowerCase().includes("fanduel")) withSGO++;
          else withOther++;
        }
      }
    }
    const ageMin = Math.round((Date.now() - ma.generatedAt.getTime()) / 60_000);
    const pct = totalStats > 0 ? ((withLine / totalStats) * 100).toFixed(0) : "—";
    console.log(
      `  ${g.date.toISOString().slice(0, 16)} ${g.awayTeam.abbreviation}@${g.homeTeam.abbreviation.padEnd(3)} ` +
      `players=${players.length}  stats=${totalStats}  withLine=${withLine} (${pct}%)  ` +
      `[UD=${withUnderdog} SGO=${withSGO} other=${withOther}]  MA_age=${ageMin}min`,
    );
  }

  // For the most recent game with an MA, dump first player's full
  // projection so we can SEE the structure of bookLine entries.
  console.log("\n=== Sample structure (most recent MA's first player) ===");
  const recent = games.find((g) => g.matchupAnalyses[0]);
  if (recent) {
    const players = (recent.matchupAnalyses[0].playerProjections as unknown as Array<Record<string, unknown>>) ?? [];
    if (players[0]) {
      const projs = (players[0].projections as Array<Record<string, unknown>>) ?? [];
      console.log(`  ${recent.awayTeam.abbreviation}@${recent.homeTeam.abbreviation} — ${players[0].name}:`);
      for (const s of projs) {
        const bl = s.bookLine as Record<string, unknown> | null;
        console.log(
          `    ${String(s.stat).padEnd(10)} mid=${s.mid}  bookLine=${bl ? JSON.stringify({book: bl.book, value: bl.value}) : "null"}`,
        );
      }
    }
  }
  await p.$disconnect();
})();
