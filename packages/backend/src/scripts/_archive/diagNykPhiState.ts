// What does the live backend's MatchupAnalysis look like for tonight's
// NYK @ PHI? When was it last regenerated? What ELO ratings drive it?
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });

  console.log("=== Tonight's NYK @ PHI MatchupAnalysis ===");
  const game = await p.game.findFirst({
    where: { externalId: "nbagame_0042500213" },
    select: { id: true, date: true, externalId: true },
  });
  if (!game) {
    console.log("game not found");
    return;
  }
  console.log(`gameId: ${game.id}, date: ${game.date.toISOString()}`);

  const ma = await p.matchupAnalysis.findFirst({
    where: { gameId: game.id },
    orderBy: { generatedAt: "desc" },
  });
  if (!ma) {
    console.log("NO MatchupAnalysis row — will regenerate on next view");
  } else {
    const mp = (ma.modelProjection ?? {}) as { impliedMargin?: number; impliedTotal?: number };
    console.log(`generatedAt: ${ma.generatedAt.toISOString()}`);
    console.log(`  impliedMargin: ${mp.impliedMargin?.toFixed(2)} (negative = NYK favored at PHI)`);
    console.log(`  impliedTotal:  ${mp.impliedTotal?.toFixed(2)}`);
    console.log(`  homeMismatchScore: ${ma.homeMismatchScore?.toFixed(3)}`);
    console.log(`  awayMismatchScore: ${ma.awayMismatchScore?.toFixed(3)}`);
  }

  console.log("\n=== ELO ratings in DB right now ===");
  const teams = await p.team.findMany({
    where: { abbreviation: { in: ["NYK", "PHI", "LAL", "OKC", "DET", "CLE", "MIN", "SAS"] } },
    select: { abbreviation: true, eloRating: { select: { rating: true, gamesPlayed: true, lastGameDate: true, updatedAt: true } } },
  });
  for (const t of teams.sort((a, b) => (b.eloRating?.rating ?? 0) - (a.eloRating?.rating ?? 0))) {
    const e = t.eloRating;
    if (!e) continue;
    console.log(
      `  ${t.abbreviation.padEnd(4)} rating=${e.rating.toFixed(0)}  GP=${e.gamesPlayed}  lastGame=${e.lastGameDate?.toISOString().slice(0, 10)}  updatedAt=${e.updatedAt.toISOString().slice(0, 16)}`,
    );
  }

  console.log("\n=== /api/elo current response (what frontend receives) ===");
  // Mirror what the route returns for top 8 teams
  const ratings = await p.eloRating.findMany({
    include: { team: true },
    orderBy: { rating: "desc" },
    take: 8,
  });
  const teamIds = ratings.map((r) => r.teamId);
  const allRecent = await p.eloHistory.findMany({
    where: { teamId: { in: teamIds } },
    orderBy: [{ teamId: "asc" }, { gameDate: "desc" }],
    select: { teamId: true, delta: true, gameDate: true },
  });
  const recentByTeam = new Map<string, Array<{ delta: number; gameDate: Date }>>();
  for (const h of allRecent) {
    const bucket = recentByTeam.get(h.teamId) ?? [];
    if (bucket.length < 5) bucket.push(h);
    recentByTeam.set(h.teamId, bucket);
  }
  for (const r of ratings) {
    const recent = recentByTeam.get(r.teamId) ?? [];
    const trend = recent.reduce((s, h) => s + h.delta, 0);
    console.log(
      `  ${r.team.abbreviation.padEnd(4)}  rating=${r.rating.toFixed(0)}  GP=${r.gamesPlayed}  trend5=${trend > 0 ? "+" : ""}${trend.toFixed(1)}  lastGame=${r.lastGameDate?.toISOString().slice(0, 10)}`,
    );
  }

  await p.$disconnect();
})();
