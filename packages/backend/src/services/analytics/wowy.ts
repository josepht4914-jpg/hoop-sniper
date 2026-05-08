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

interface LineupSnapshotInput {
  homePlayers: string;
  awayPlayers: string;
  homePoints: number;
  awayPoints: number;
}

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

  for (const snap of snapshots) {
    const allPlayers = snap.homePlayers + "," + snap.awayPlayers;
    const aOn = allPlayers.includes(playerA);
    const bOn = allPlayers.includes(playerB);

    // Determine which side player A is on for perspective (default to home if neither)
    const homeIds = snap.homePlayers.split(",");
    const aIsHome = homeIds.includes(playerA);
    const bIsHome = homeIds.includes(playerB);

    // Use player A's perspective for "team" vs "opponent" when A is on court,
    // otherwise use player B's perspective, otherwise use home perspective.
    let teamPts: number;
    let oppPts: number;
    if (aOn) {
      teamPts = aIsHome ? snap.homePoints : snap.awayPoints;
      oppPts = aIsHome ? snap.awayPoints : snap.homePoints;
    } else if (bOn) {
      teamPts = bIsHome ? snap.homePoints : snap.awayPoints;
      oppPts = bIsHome ? snap.awayPoints : snap.homePoints;
    } else {
      teamPts = snap.homePoints;
      oppPts = snap.awayPoints;
    }

    const bucket = aOn && bOn ? bothOn : aOn ? aOnBOff : bOn ? aOffBOn : bothOff;
    bucket.stints++;
    bucket.teamPoints += teamPts;
    bucket.opponentPoints += oppPts;
  }

  const bothOnFinal = finalizeSplit(bothOn);
  const aOnBOffFinal = finalizeSplit(aOnBOff);
  const aOffBOnFinal = finalizeSplit(aOffBOn);
  const bothOffFinal = finalizeSplit(bothOff);

  // Synergy: how much better is having both vs the average of having each alone
  const avgIndividual = (aOnBOffFinal.netRatingPer100 + aOffBOnFinal.netRatingPer100) / 2;
  const synergy = Math.round((bothOnFinal.netRatingPer100 - avgIndividual) * 100) / 100;

  return {
    playerA,
    playerB,
    bothOn: bothOnFinal,
    aOnBOff: aOnBOffFinal,
    aOffBOn: aOffBOnFinal,
    bothOff: bothOffFinal,
    synergy,
    sampleSize: snapshots.length,
  };
}

export type { LineupSnapshotInput, WowySplit, WowyResult };
