// Permanent script: derive PlayerInjuryStint rows from PlayerGameLog gaps.
//
// Why game-log gaps (not InjuryReport rows)?
//   The InjuryReport feed is a CURRENT-STATE feed (ESPN injuries snapshot).
//   `reportedAt` is the start date of the active injury, which never advances
//   while the player is out, so transitioning out → active produces at most
//   one row per stint — and only ~17 players in this DB ever transitioned
//   that way. Pure InjuryReport derivation gave 0 stints with gamesMissed≥5,
//   which is why the post-injury minutes-restriction factor (matchupAnalyzer
//   ~L3756) never fires.
//
//   PlayerGameLog gaps are the ground truth: a player who missed N consecutive
//   team games and then returned IS what the factor needs to detect. This
//   covers both 2024-25 and 2025-26 from data already in the DB — no new
//   ingest required (the user's hint: "we already should have data from
//   previous games").
//
// Algorithm:
//   For each player:
//     1. Walk their team's chronological completed-game schedule.
//     2. Bracket by (firstSeen .. lastSeen): the player's first and last
//        played game on that team. Avoids counting pre-call-up / post-trade
//        absences as injury stints.
//     3. A "stint" = a contiguous run of team games between firstSeen and
//        lastSeen where the player has NO PlayerGameLog row OR a row with
//        minutes <= 0.
//     4. startDate = date of the first missed game in the run.
//        endDate   = date of the team game where they returned (the first
//                    played game after the run). This matches the existing
//                    DB convention (verified against the 10 pre-existing
//                    closed stints — Embiid, Durant, Reaves, etc.).
//        gamesMissed = number of games in the run.
//     5. noteSnapshot = the note from the most recent InjuryReport row
//        whose `reportedAt` falls within the stint window (best effort).
//
// Idempotent — wipes PlayerInjuryStint and re-derives from scratch.
//
// Cross-check vs InjuryReport: when a stint we derive overlaps an
// InjuryReport with status='out' for the same player, we attach that
// note. Otherwise the stint is recorded with noteSnapshot=null
// (DNP-CD or non-injury absence) — gamesMissed≥5 is still a strong
// signal of a real injury restriction.

import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

interface DerivedStint {
  playerId: string;
  startDate: Date;
  endDate: Date | null;
  gamesMissed: number;
  noteSnapshot: string | null;
}

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });

  console.log("Loading completed games + game logs + players + injury reports...");
  const games = await prisma.game.findMany({
    where: { homeScore: { not: null } },
    select: { id: true, date: true, homeTeamId: true, awayTeamId: true },
    orderBy: { date: "asc" },
  });

  // Index team-game schedule (chronological)
  const byTeam = new Map<string, { id: string; date: Date }[]>();
  for (const g of games) {
    for (const teamId of [g.homeTeamId, g.awayTeamId]) {
      const arr = byTeam.get(teamId) ?? [];
      arr.push({ id: g.id, date: g.date });
      byTeam.set(teamId, arr);
    }
  }

  const logs = await prisma.playerGameLog.findMany({
    select: { playerId: true, gameId: true, minutes: true },
  });
  // (playerId, gameId) → minutes
  const minutesKey = new Map<string, number | null>();
  for (const l of logs) minutesKey.set(`${l.playerId}|${l.gameId}`, l.minutes);

  const players = await prisma.player.findMany({
    select: { id: true, teamId: true, firstName: true, lastName: true },
  });

  // Pre-load all InjuryReport rows ordered for note snapshot lookup
  const reports = await prisma.injuryReport.findMany({
    where: { status: "out" },
    select: { playerId: true, reportedAt: true, note: true },
    orderBy: { reportedAt: "asc" },
  });
  const reportsByPlayer = new Map<string, { reportedAt: Date; note: string | null }[]>();
  for (const r of reports) {
    const arr = reportsByPlayer.get(r.playerId) ?? [];
    arr.push({ reportedAt: r.reportedAt, note: r.note });
    reportsByPlayer.set(r.playerId, arr);
  }

  console.log(
    `  ${games.length} games, ${logs.length} logs, ${players.length} players, ${reports.length} OUT reports.`,
  );

  const derived: DerivedStint[] = [];

  for (const player of players) {
    if (!player.teamId) continue;
    const teamGames = byTeam.get(player.teamId) ?? [];
    if (!teamGames.length) continue;

    // Find firstSeen / lastSeen indices (games where the player played > 0 minutes)
    let firstSeen = -1;
    let lastSeen = -1;
    for (let i = 0; i < teamGames.length; i++) {
      const m = minutesKey.get(`${player.id}|${teamGames[i].id}`);
      if (m != null && m > 0) {
        if (firstSeen === -1) firstSeen = i;
        lastSeen = i;
      }
    }
    if (firstSeen === -1) continue;

    // Walk between firstSeen and lastSeen, looking for missed-game runs
    let runStart = -1;
    for (let i = firstSeen; i <= lastSeen; i++) {
      const m = minutesKey.get(`${player.id}|${teamGames[i].id}`);
      const played = m != null && m > 0;
      if (!played) {
        if (runStart === -1) runStart = i;
      } else if (runStart !== -1) {
        // Close the run: i is the return game. Stint is [runStart .. i-1] missed.
        const startDate = teamGames[runStart].date;
        const endDate = teamGames[i].date; // return game
        const gamesMissed = i - runStart;

        // Best-effort note: most recent OUT report that started during the stint
        const playerReports = reportsByPlayer.get(player.id) ?? [];
        let noteSnapshot: string | null = null;
        for (const r of playerReports) {
          if (r.reportedAt >= startDate && r.reportedAt <= endDate) {
            noteSnapshot = r.note;
          }
        }
        // Trim to schema's 250-char VarChar limit (255 leaves headroom)
        if (noteSnapshot && noteSnapshot.length > 250) {
          noteSnapshot = noteSnapshot.slice(0, 250);
        }

        derived.push({
          playerId: player.id,
          startDate,
          endDate,
          gamesMissed,
          noteSnapshot,
        });
        runStart = -1;
      }
    }

    // Open stint: if the player hasn't returned and lastSeen is not the
    // last team game, they're currently absent. Record with endDate=null
    // so the matchup analyzer can detect "currently out" players.
    // (The factor query filters endDate IS NOT NULL, so this is purely for
    // other consumers that may want to read the stint table.)
    if (lastSeen < teamGames.length - 1) {
      const startIdx = lastSeen + 1;
      const startDate = teamGames[startIdx].date;
      const gamesMissed = teamGames.length - 1 - lastSeen;
      const playerReports = reportsByPlayer.get(player.id) ?? [];
      let noteSnapshot: string | null = null;
      for (const r of playerReports) {
        if (r.reportedAt >= startDate) noteSnapshot = r.note;
      }
      if (noteSnapshot && noteSnapshot.length > 250) {
        noteSnapshot = noteSnapshot.slice(0, 250);
      }
      derived.push({
        playerId: player.id,
        startDate,
        endDate: null,
        gamesMissed,
        noteSnapshot,
      });
    }
  }

  console.log(`\nDerived ${derived.length} stints. Writing...`);

  // Wipe and bulk insert
  await prisma.playerInjuryStint.deleteMany({});
  // Chunk inserts to avoid Postgres parameter limits
  const CHUNK = 500;
  let written = 0;
  for (let i = 0; i < derived.length; i += CHUNK) {
    const slice = derived.slice(i, i + CHUNK);
    await prisma.playerInjuryStint.createMany({ data: slice });
    written += slice.length;
    if (i % 2000 === 0) console.log(`  ${written}/${derived.length}`);
  }
  console.log(`Wrote ${written} stint rows.\n`);

  // Distribution
  const closed = derived.filter((s) => s.endDate !== null);
  const closed5plus = closed.filter((s) => s.gamesMissed >= 5);
  const gm = closed.map((s) => s.gamesMissed).sort((a, b) => a - b);
  console.log("=== Distribution (closed stints only) ===");
  console.log(`Total: ${derived.length}, closed: ${closed.length}, open: ${derived.length - closed.length}`);
  console.log(`Closed AND gamesMissed>=5: ${closed5plus.length}`);
  if (gm.length) {
    const median = gm[Math.floor(gm.length / 2)];
    const p90 = gm[Math.floor(gm.length * 0.9)];
    const max = gm[gm.length - 1];
    console.log(`gamesMissed median=${median} p90=${p90} max=${max}`);
    const buckets: Record<string, number> = {};
    for (const g of gm) {
      const b = g <= 2 ? "1-2" : g <= 4 ? "3-4" : g <= 9 ? "5-9" : g <= 19 ? "10-19" : "20+";
      buckets[b] = (buckets[b] ?? 0) + 1;
    }
    console.log("Histogram:", buckets);
  }

  // Sample: 8 most-recent closed stints with gamesMissed>=5
  const sample = await prisma.playerInjuryStint.findMany({
    where: { endDate: { not: null }, gamesMissed: { gte: 5 } },
    orderBy: { endDate: "desc" },
    take: 10,
    include: { player: { select: { firstName: true, lastName: true } } },
  });
  console.log("\nSample multi-game stints (gamesMissed>=5, most recent):");
  for (const s of sample) {
    console.log(
      `  ${s.player.firstName} ${s.player.lastName}: ${s.startDate.toISOString().slice(0, 10)} → ${s.endDate?.toISOString().slice(0, 10)} (${s.gamesMissed}g) "${(s.noteSnapshot ?? "no note").slice(0, 60)}"`,
    );
  }

  await prisma.$disconnect();
})();
