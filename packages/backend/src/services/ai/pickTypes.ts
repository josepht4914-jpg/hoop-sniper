// Shared pick shape for the on-demand analysis endpoint and its
// long-form writer. Extracted from the retired social pipeline's
// pickSelector so /api/picks/analysis keeps working without it.

export type StatKind = "points" | "rebounds" | "assists" | "threes" | "pra";

export interface SelectedPick {
  gameId: string;
  gameDate: Date;
  matchup: string; // "OKC @ MIN"
  homeTeamAbbr: string;
  awayTeamAbbr: string;
  player: {
    id: string;
    name: string;
    teamAbbr: string;
    headshotUrl: string | null;
  };
  stat: StatKind;
  statLabel: string; // PTS / REB / AST / 3PM / PRA
  bookLine: number;
  bookSource: string;
  modelMid: number;
  modelLow: number;
  modelHigh: number;
  side: "over" | "under";
  edge: number; // signed: positive when modelMid > bookLine
  edgeMagnitude: number;
  strengthTier: "strong" | "moderate" | "lean";
  // Raw projection factor list from the model — top 3 used in copy.
  factors: Array<{ label: string; delta: number; detail: string }>;
  // Last-N per-stat averages, for the chart card.
  last10: number | null;
  last5: number | null;
  last3: number | null;
  // Last 10 game-by-game logs of this stat. Empty when we have no
  // per-game logs.
  recentGames: Array<{ value: number; label: string }>;
}
