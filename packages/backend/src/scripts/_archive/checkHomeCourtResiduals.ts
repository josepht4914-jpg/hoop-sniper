// Verify the opponent-adjusted home-court residuals are computed
// correctly + sane. Prints per-team home/road residuals sorted by
// shrunk home boost so we can eyeball whether the league heterogeneity
// matches expectations (e.g. DEN should be high; WAS / no-altitude
// teams should be near league average).
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import {
  computeHomeCourtResiduals,
  homeCourtMarginDelta,
} from "../services/analytics/homeCourtResiduals";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const result = await computeHomeCourtResiduals(p);
  console.log(`Lookback games: ${result.totalGames}`);
  console.log(`League avg home boost: ${result.leagueAvgHomeBoost.toFixed(2)} pts`);
  console.log(`League avg road delta: ${result.leagueAvgRoadDelta.toFixed(2)} pts`);
  console.log(`Teams with data: ${result.byTeam.size}\n`);

  const teams = await p.team.findMany({
    select: { id: true, abbreviation: true, name: true },
  });
  const abbr = new Map(teams.map((t) => [t.id, t.abbreviation]));
  type Row = { teamId: string; tc: NonNullable<ReturnType<typeof result.byTeam.get>> };
  const rows: Row[] = [];
  for (const [teamId, tc] of result.byTeam) rows.push({ teamId, tc });
  rows.sort((a, b) => b.tc.shrunkHomeBoost - a.tc.shrunkHomeBoost);

  console.log("TEAM | HOME (raw, shrunk, n) | ROAD (raw, shrunk, n)");
  console.log("─────┼───────────────────────┼──────────────────────");
  for (const { teamId, tc } of rows) {
    const a = abbr.get(teamId) ?? teamId.slice(0, 8);
    const home = `${tc.homeBoost.toFixed(1).padStart(5)} → ${tc.shrunkHomeBoost.toFixed(1).padStart(5)} (n=${tc.homeSamples})`;
    const road = `${tc.roadDelta.toFixed(1).padStart(5)} → ${tc.shrunkRoadDelta.toFixed(1).padStart(5)} (n=${tc.roadSamples})`;
    console.log(`${a.padEnd(4)} | ${home.padEnd(21)} | ${road}`);
  }

  // Spot check a few specific matchups
  console.log("\n--- Sample matchup pair deltas ---");
  const samples: [string, string][] = [
    ["BOS", "PHI"],
    ["DEN", "MIN"],
    ["LAL", "HOU"],
    ["WAS", "TOR"],
  ];
  const teamByAbbr = new Map(teams.map((t) => [t.abbreviation, t.id]));
  for (const [hAbbr, aAbbr] of samples) {
    const hId = teamByAbbr.get(hAbbr);
    const aId = teamByAbbr.get(aAbbr);
    if (!hId || !aId) continue;
    const delta = homeCourtMarginDelta(result, hId, aId);
    console.log(`  ${aAbbr}@${hAbbr}: per-pair home delta = ${delta >= 0 ? "+" : ""}${delta.toFixed(2)} pts (vs flat HOME_COURT/28 ≈ +3.0)`);
  }
  await p.$disconnect();
})();
