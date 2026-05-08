// Audit recent MatchupPrediction rows for cases where predictedTotal
// matches another game to high precision — that's only possible if
// the underlying team-scoring inputs were identical, which usually
// means the model fell back to a league-default value because real
// data wasn't ingested yet.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const rows = await prisma.matchupPrediction.findMany({
    orderBy: { predictedAt: "desc" },
    take: 30,
    select: {
      gameId: true,
      predictedTotal: true,
      predictedHomeMargin: true,
      predictedHomeWinProb: true,
      predictedAt: true,
      correctionVersion: true,
      game: {
        select: {
          date: true,
          homeTeam: { select: { abbreviation: true, name: true } },
          awayTeam: { select: { abbreviation: true, name: true } },
        },
      },
    },
  });
  // Group by exact predictedTotal value to find duplicates.
  const byTotal = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.predictedTotal.toString();
    const arr = byTotal.get(key) ?? [];
    arr.push(r);
    byTotal.set(key, arr);
  }

  console.log("=== Rows grouped by predictedTotal ===\n");
  const sorted = [...byTotal.entries()].sort(
    (a, b) => b[1].length - a[1].length,
  );
  for (const [total, group] of sorted) {
    if (group.length === 1 && sorted.length > 5) continue; // only show duplicates first
    console.log(
      `\n  total=${total}  (${group.length} game${group.length > 1 ? "s — DUPLICATE" : ""})`,
    );
    for (const r of group) {
      console.log(
        `    ${r.game.date.toISOString().slice(0, 16).replace("T", " ")}  ${r.game.awayTeam.abbreviation} @ ${r.game.homeTeam.abbreviation}  margin=${r.predictedHomeMargin.toFixed(3)}  ver=${r.correctionVersion ?? "?"}`,
      );
    }
  }
  await prisma.$disconnect();
})();
