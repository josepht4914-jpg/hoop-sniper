// User reports /elo/cmnt4ow2k000q6jlgsh3xkfjq doesn't show 5/6 game.
// Find which team that is, what's in DB for them, what /api/elo/<id>/history returns.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { PrismaClient } from "@prisma/client";

const TEAM_ID = "cmnt4ow2k000q6jlgsh3xkfjq";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const team = await p.team.findUnique({
    where: { id: TEAM_ID },
    select: { id: true, name: true, abbreviation: true },
  });
  console.log(`Team: ${team?.abbreviation ?? "NOT FOUND"} (${team?.name ?? "?"})`);

  console.log(`\n=== EloRating row ===`);
  const rating = await p.eloRating.findUnique({ where: { teamId: TEAM_ID } });
  if (rating) {
    console.log(
      `  rating=${rating.rating.toFixed(0)}  GP=${rating.gamesPlayed}  lastGameDate=${rating.lastGameDate?.toISOString().slice(0, 10)}  updatedAt=${rating.updatedAt.toISOString()}`,
    );
  } else {
    console.log("  no EloRating row");
  }

  console.log(`\n=== Latest 10 EloHistory rows for this team ===`);
  const history = await p.eloHistory.findMany({
    where: { teamId: TEAM_ID },
    orderBy: { gameDate: "desc" },
    take: 10,
  });
  for (const h of history) {
    console.log(
      `  ${h.gameDate.toISOString().slice(0, 10)}  delta=${h.delta.toFixed(2).padStart(7)}  pre=${(h.postRating - h.delta).toFixed(0)}  post=${h.postRating.toFixed(0)}  gameId=${h.gameId.slice(-12)}`,
    );
  }

  console.log(`\n=== Latest 10 finished games this team played ===`);
  const games = await p.game.findMany({
    where: {
      OR: [{ homeTeamId: TEAM_ID }, { awayTeamId: TEAM_ID }],
      homeScore: { not: null },
      awayScore: { not: null },
    },
    orderBy: { date: "desc" },
    take: 10,
    select: {
      id: true,
      date: true,
      homeScore: true,
      awayScore: true,
      externalId: true,
      homeTeam: { select: { abbreviation: true, id: true } },
      awayTeam: { select: { abbreviation: true, id: true } },
    },
  });
  for (const g of games) {
    const isHome = g.homeTeam.id === TEAM_ID;
    const opp = isHome ? g.awayTeam.abbreviation : g.homeTeam.abbreviation;
    const venue = isHome ? "vs" : "@";
    const teamScore = isHome ? g.homeScore : g.awayScore;
    const oppScore = isHome ? g.awayScore : g.homeScore;
    const eloHas = await p.eloHistory.count({ where: { teamId: TEAM_ID, gameId: g.id } });
    console.log(
      `  ${g.date.toISOString().slice(0, 10)}  ${venue} ${opp}  ${teamScore}-${oppScore}  inEloHistory=${eloHas}  extId=${g.externalId}`,
    );
  }

  console.log(`\n=== What /api/elo/${TEAM_ID}/history returns (mirror the route) ===`);
  // Mirror the route's behavior at routes/elo.ts:59
  const rows = await p.eloHistory.findMany({
    where: { teamId: TEAM_ID },
    orderBy: { gameDate: "asc" },
    take: 500,
    select: {
      gameId: true,
      gameDate: true,
      preRating: true,
      postRating: true,
      delta: true,
      won: true,
      opponentRating: true,
      marginOfVictory: true,
      isHome: true,
    },
  });
  console.log(`  total history rows returned: ${rows.length}`);
  console.log(`  most recent 5:`);
  for (const r of rows.slice(-5)) {
    console.log(
      `    ${r.gameDate.toISOString().slice(0, 10)}  pre=${r.preRating.toFixed(0)}→post=${r.postRating.toFixed(0)}  delta=${r.delta.toFixed(2)}  won=${r.won}  ${r.isHome ? "home" : "away"}`,
    );
  }
  await p.$disconnect();
})();
