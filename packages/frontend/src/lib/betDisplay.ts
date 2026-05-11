// Shared display helpers for prop / bet rendering. Previously every
// page that showed a stat or tier badge had its own copy of these
// constants — STAT_UNIT was declared three times (BestBetsPage,
// UpcomingGamesPage, GameDetailPage) and the tier colors drifted
// (BestBets shows "strong" in green, Dashboard's PickCard CSS shows
// "strong" in brand-orange). Centralizing here lets the May 2026
// audit-driven color unification stick.
//
// Tier colors are *also* mirrored as CSS variables in styles.css under
// `--tier-strong-*` / `--tier-moderate-*` / `--tier-lean-*` so the
// class-based DashboardPage and the inline-style BestBetsPage render
// identically. Bump both at once if you want to recolor.

// Mirrors api.ts:StatKind. Kept local so this module doesn't take a
// dependency on the API client (it's used by tests and components that
// shouldn't be coupled to network types).
type Stat = "points" | "rebounds" | "assists" | "threes" | "pra";

// Short unit labels for prop stats. Used in tooltips ("Range 18.4–22.1
// pts"), share text ("OVER 5.5 ast"), and the bet card body. The
// frontend uses these as DISPLAY ONLY — backend stat IDs stay
// untouched.
export const STAT_UNIT: Record<Stat, string> = {
  points: "pts",
  rebounds: "reb",
  assists: "ast",
  threes: "3PM",
  pra: "PRA",
};

// Display name for stat (used in headers and longer labels)
export const STAT_LABEL: Record<Stat, string> = {
  points: "Points",
  rebounds: "Rebounds",
  assists: "Assists",
  threes: "Threes",
  pra: "PRA",
};

export type StrengthTier = "strong" | "moderate" | "lean";

export interface TierStyle {
  bg: string;
  border: string;
  color: string;
}

// Tier color tokens. These reference CSS variables defined in
// styles.css (`--tier-strong-bg`, etc.) so the inline-style usage
// here and the class-modifier usage in `.dash-pick-tier--strong` stay
// visually identical. If you want to recolor, edit styles.css only —
// this function picks up the change automatically.
export function tierStyles(tier: StrengthTier): TierStyle {
  switch (tier) {
    case "strong":
      return {
        bg: "var(--tier-strong-bg)",
        border: "var(--tier-strong-border)",
        color: "var(--tier-strong-color)",
      };
    case "moderate":
      return {
        bg: "var(--tier-moderate-bg)",
        border: "var(--tier-moderate-border)",
        color: "var(--tier-moderate-color)",
      };
    case "lean":
    default:
      return {
        bg: "var(--tier-lean-bg)",
        border: "var(--tier-lean-border)",
        color: "var(--tier-lean-color)",
      };
  }
}
