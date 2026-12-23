/**
 * On/Off Plus-Minus Service
 *
 * Computes a player's on-court vs off-court net rating using LineupSnapshot data.
 *
 * Algorithm:
 * 1. For each lineup snapshot, determine whether the target player was on the court
 *    (present in homePlayers or awayPlayers CSV).
 * 2. Determine which side (home/away) the player is on by checking which list
 *    contains their ID.
 * 3. Accumulate team points scored and allowed for "on" and "off" stints.
 * 4. Compute per-stint net rating: (teamPoints - opponentPoints) / stints * 100
 *    This is a simplified net rating proxy. For production, use possessions
 *    instead of stints — see docs/analytics.md for upgrade path.
 *
 * Assumptions:
 * - Each LineupSnapshot covers one continuous stint (sub-in to sub-out or period boundary).
 * - homePlayers/awayPlayers are comma-separated sorted player IDs.
 * - Points in the snapshot represent points scored during that stint.
 *
 * Edge cases:
 * - If the player never appears on court, "on" stats will be zero.
 * - Small sample sizes are flagged in the response.
 */

import { LineupSnapshotInput, teamStints } from "./lineupPerspective";

interface OnOffResult {
  playerId: string;
  on: {
    stints: number;
    teamPoints: number;
    opponentPoints: number;
    netPoints: number;
    netRatingPer100: number;
  };
  off: {
    stints: number;
    teamPoints: number;
    opponentPoints: number;
    netPoints: number;
    netRatingPer100: number;
  };
  hasComparison: boolean;
  delta: number; // on.netRatingPer100 - off.netRatingPer100
  sampleSize: number;
}

export function computeOnOff(playerId: string, snapshots: LineupSnapshotInput[]): OnOffResult {
  const on = { stints: 0, teamPoints: 0, opponentPoints: 0 };
  const off = { stints: 0, teamPoints: 0, opponentPoints: 0 };

  for (const stint of teamStints(snapshots, [playerId])) {
    const bucket = stint.players.has(playerId) ? on : off;
    bucket.stints++;
    bucket.teamPoints += stint.teamPoints;
    bucket.opponentPoints += stint.opponentPoints;
  }

  const netOn = on.teamPoints - on.opponentPoints;
  const netOff = off.teamPoints - off.opponentPoints;

  // Per-100 rating: simple proxy using stints as possessions.
  // In production, replace stints with actual possessions counted from play-by-play.
  const ratingOn = on.stints > 0 ? (netOn / on.stints) * 100 : 0;
  const ratingOff = off.stints > 0 ? (netOff / off.stints) * 100 : 0;

  return {
    playerId,
    on: {
      stints: on.stints,
      teamPoints: on.teamPoints,
      opponentPoints: on.opponentPoints,
      netPoints: netOn,
      netRatingPer100: Math.round(ratingOn * 100) / 100,
    },
    off: {
      stints: off.stints,
      teamPoints: off.teamPoints,
      opponentPoints: off.opponentPoints,
      netPoints: netOff,
      netRatingPer100: Math.round(ratingOff * 100) / 100,
    },
    hasComparison: on.stints > 0 && off.stints > 0,
    delta: on.stints && off.stints ? Math.round((ratingOn - ratingOff) * 100) / 100 : 0,
    sampleSize: on.stints + off.stints,
  };
}

export type { LineupSnapshotInput, OnOffResult };
