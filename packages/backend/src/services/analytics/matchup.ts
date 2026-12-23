import { classifyZone, isFreeThrow, pointsForShot } from "./shotAggregation";
/**
 * Matchup Aggregator Service
 *
 * Aggregates head-to-head matchup statistics between an offensive and defensive player.
 * Uses shot-level data where the defenderId is recorded.
 *
 * Outputs:
 * - Total contested shots, makes, FG%
 * - Breakdown by zone (paint, mid-range, 3pt)
 * - Points per matchup possession
 * - Shot type distribution when guarded
 */

interface ContestedShotInput {
  made: boolean;
  shotType: string;
  shotZone?: string | null;
  shotDistance?: number | null;
  x: number;
  y: number;
}

interface ZoneBreakdown {
  zone: string;
  attempts: number;
  makes: number;
  fgPct: number;
  pointsScored: number;
}

interface MatchupResult {
  offPlayerId: string;
  defPlayerId: string;
  totalContestedShots: number;
  contestedMakes: number;
  contestedFgPct: number;
  pointsScored: number;
  pointsPerShot: number;
  zoneBreakdown: ZoneBreakdown[];
  shotTypeDistribution: Record<string, number>;
}

export function aggregateMatchup(
  offPlayerId: string,
  defPlayerId: string,
  shots: ContestedShotInput[],
): MatchupResult {
  shots = shots.filter(s => !isFreeThrow(s.shotType));
  let totalMakes = 0;
  let totalPoints = 0;
  const zoneMap = new Map<string, { attempts: number; makes: number; points: number }>();
  const shotTypeCount: Record<string, number> = {};

  for (const shot of shots) {
    if (shot.made) {
      totalMakes++;
      totalPoints += pointsForShot(shot.shotType, shot.made);
    }

    // Zone breakdown
    const zone = shot.shotZone || classifyZone(shot.x, shot.y);
    const entry = zoneMap.get(zone) ?? { attempts: 0, makes: 0, points: 0 };
    entry.attempts++;
    if (shot.made) {
      entry.makes++;
      entry.points += pointsForShot(shot.shotType, shot.made);
    }
    zoneMap.set(zone, entry);

    // Shot type distribution
    shotTypeCount[shot.shotType] = (shotTypeCount[shot.shotType] ?? 0) + 1;
  }

  const zoneBreakdown: ZoneBreakdown[] = [];
  for (const [zone, data] of zoneMap) {
    zoneBreakdown.push({
      zone,
      attempts: data.attempts,
      makes: data.makes,
      fgPct: data.attempts > 0 ? data.makes / data.attempts : 0,
      pointsScored: data.points,
    });
  }

  return {
    offPlayerId,
    defPlayerId,
    totalContestedShots: shots.length,
    contestedMakes: totalMakes,
    contestedFgPct: shots.length > 0 ? totalMakes / shots.length : 0,
    pointsScored: totalPoints,
    pointsPerShot: shots.length > 0 ? totalPoints / shots.length : 0,
    zoneBreakdown: zoneBreakdown.sort((a, b) => b.attempts - a.attempts),
    shotTypeDistribution: shotTypeCount,
  };
}

export type { ContestedShotInput, MatchupResult, ZoneBreakdown };
