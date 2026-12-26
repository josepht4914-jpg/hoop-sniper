// A single zero-intercept slope fitted on 4,920 regular-season games
// (2021–22 through 2024–25). See docs/season-elo-audit.md.
const POINTS_PER_ELO = 0.049812715598611224;

/** Experimental home-minus-away margin in points from an unrounded season
 * Elo probability. Inputs already include home court and rest exactly once.
 * A positive projected margin means home leads, unlike a signed book line. */
export function seasonHomeMargin(homeWin: number): number | null {
  if (!Number.isFinite(homeWin) || homeWin <= 0 || homeWin >= 1) return null;
  const adjustedGap = 400 * (Math.log10(homeWin) - Math.log10(1 - homeWin));
  return adjustedGap * POINTS_PER_ELO;
}
