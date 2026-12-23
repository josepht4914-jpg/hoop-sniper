/**
 * WOWY (With-Or-Without-You) Service
 *
 * Computes four-way split of lineup data for two players A and B:
 * 1. Both on court
 * 2. A on, B off
 * 3. A off, B on
 * 4. Both off
 *
 * Returns net rating for each split and the delta showing synergy/anti-synergy.
 */

import { LineupSnapshotInput, teamStints } from "./lineupPerspective";

interface WowySplit {
  stints: number;
  teamPoints: number;
  opponentPoints: number;
  netPoints: number;
  netRatingPer100: number;
}

interface WowyResult {
  playerA: string;
  playerB: string;
  bothOn: WowySplit;
  aOnBOff: WowySplit;
  aOffBOn: WowySplit;
  bothOff: WowySplit;
  // Synergy: (bothOn net rating) - average of (aOnBOff, aOffBOn)
  hasComparison: boolean;
  synergy: number;
  sampleSize: number;
}

function emptySplit(): { stints: number; teamPoints: number; opponentPoints: number } {
  return { stints: 0, teamPoints: 0, opponentPoints: 0 };
}

function finalizeSplit(raw: { stints: number; teamPoints: number; opponentPoints: number }): WowySplit {
  const net = raw.teamPoints - raw.opponentPoints;
  const rating = raw.stints > 0 ? (net / raw.stints) * 100 : 0;
  return {
    stints: raw.stints,
    teamPoints: raw.teamPoints,
    opponentPoints: raw.opponentPoints,
    netPoints: net,
    netRatingPer100: Math.round(rating * 100) / 100,
  };
}

export function computeWowy(playerA: string, playerB: string, snapshots: LineupSnapshotInput[]): WowyResult {
  const bothOn = emptySplit();
  const aOnBOff = emptySplit();
  const aOffBOn = emptySplit();
  const bothOff = emptySplit();

  for (const stint of teamStints(snapshots, [playerA, playerB])) {
    const aOn = stint.players.has(playerA);
    const bOn = stint.players.has(playerB);
    const bucket = aOn && bOn ? bothOn : aOn ? aOnBOff : bOn ? aOffBOn : bothOff;
    bucket.stints++;
    bucket.teamPoints += stint.teamPoints;
    bucket.opponentPoints += stint.opponentPoints;
  }

  const bothOnFinal = finalizeSplit(bothOn);
  const aOnBOffFinal = finalizeSplit(aOnBOff);
  const aOffBOnFinal = finalizeSplit(aOffBOn);
  const bothOffFinal = finalizeSplit(bothOff);

  // Synergy: how much better is having both vs the average of having each alone
  const hasComparison = bothOn.stints > 0 && aOnBOff.stints > 0 && aOffBOn.stints > 0;
  const rating = (split: WowySplit) => split.netPoints * 100 / split.stints;
  const synergy = hasComparison
    ? Math.round((rating(bothOnFinal) - (rating(aOnBOffFinal) + rating(aOffBOnFinal)) / 2) * 100) / 100
    : 0;

  return {
    playerA,
    playerB,
    bothOn: bothOnFinal,
    aOnBOff: aOnBOffFinal,
    aOffBOn: aOffBOnFinal,
    bothOff: bothOffFinal,
    hasComparison,
    synergy,
    sampleSize: bothOn.stints + aOnBOff.stints + aOffBOn.stints + bothOff.stints,
  };
}

export type { LineupSnapshotInput, WowySplit, WowyResult };
