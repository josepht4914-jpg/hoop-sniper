// Player archetype classifier — pure function, no DB dependency.
//
// Maps a player's role-shaping inputs (position, season usage rate,
// minutes per game, threes-per-36, assist percentage) into one of 9
// fine-grained buckets. The archetype is stamped on PlayerPropPrediction
// at predict time so the calibration aggregator can roll up factor
// accuracy per archetype, giving us a "Heating up matters more for
// alpha-volume-scorers than for role players" kind of insight without
// needing the full 60+ samples that pure per-player calibration would.
//
// Heuristics are listed most-specific to most-general — first match
// wins. The order matters because, e.g., a high-usage stretch big
// (KAT) could match both `alpha-volume-scorer` and `stretch-big`; we
// want him in the volume-scorer tier because his projection-relevant
// behaviors track other volume scorers more than other stretch bigs.

export type Archetype =
  | "alpha-volume-scorer"
  | "secondary-scorer"
  | "point-playmaker"
  | "scoring-playmaker"
  | "shooting-wing"
  | "defensive-wing"
  | "stretch-big"
  | "rim-big"
  | "role";

export interface ArchetypeInputs {
  position: string | null | undefined; // PG / SG / SF / PF / C (or hybrid like "G", "F")
  usagePct: number; // season usage rate (0..100, NOT 0..1)
  minutesPerGame: number; // season MPG
  threesPer36: number; // 3PM per 36 minutes (season)
  astPct: number; // season assist percentage (0..100)
}

// Position bucketing. NBA listings sometimes give "G" or "F" rather
// than a specific position; we treat ambiguous wings/guards generously
// to avoid mis-classifying multi-position players. "C" stays strict
// since centers don't get listed as "F" by mistake very often.
function isGuard(pos: string | null | undefined): boolean {
  if (!pos) return false;
  const p = pos.toUpperCase();
  return p === "PG" || p === "SG" || p === "G" || p === "G-F";
}
function isWing(pos: string | null | undefined): boolean {
  if (!pos) return false;
  const p = pos.toUpperCase();
  return p === "SG" || p === "SF" || p === "F" || p === "F-G" || p === "G-F";
}
function isBig(pos: string | null | undefined): boolean {
  if (!pos) return false;
  const p = pos.toUpperCase();
  return p === "PF" || p === "C" || p === "F-C" || p === "C-F";
}

export function classifyArchetype(inputs: ArchetypeInputs): Archetype {
  const { usagePct, minutesPerGame, threesPer36, astPct } = inputs;
  // Tier 1: alpha volume scorers — Jokic, Tatum, SGA, Doncic, Curry.
  // High usage + heavy minutes is the cleanest signal we have. Includes
  // high-usage stretch-5s (KAT) intentionally — their factor profile
  // looks more like other volume scorers than other stretch bigs.
  if (usagePct >= 30 && minutesPerGame >= 34) return "alpha-volume-scorer";
  // Tier 2: secondary volume scorers — Jaylen Brown, DeMar DeRozan,
  // Devin Booker on a play-by-play basis (when carrying offense).
  if (usagePct >= 26 && usagePct < 30 && minutesPerGame >= 30) return "secondary-scorer";
  // Tier 3: point-playmakers — Brunson, Halliburton, Trae Young.
  // High-pass true PGs whose volume comes via assists more than shots.
  if (astPct >= 35 && usagePct >= 18 && usagePct < 26) return "point-playmaker";
  // Tier 4: scoring-playmakers — secondary creators with both assist
  // volume and shot volume (Luka-lite usage shape).
  if (astPct >= 25 && astPct < 35 && usagePct >= 22) return "scoring-playmaker";
  // Tier 5: shooting wings — Klay, Buddy Hield, Norman Powell. The
  // distinctive trait is shot volume from deep with moderate usage.
  if (isWing(inputs.position) && threesPer36 >= 5 && minutesPerGame >= 25) {
    return "shooting-wing";
  }
  // Tier 6: defensive wings — Anunoby, Mikal Bridges (defensive role).
  // Heavy minutes but low usage; their projection sensitivity differs
  // from shooters because defensive shutdown nights pull them off-ball.
  if (isWing(inputs.position) && minutesPerGame >= 28 && usagePct < 20) {
    return "defensive-wing";
  }
  // Tier 7: stretch bigs — Naz Reid, Brook Lopez, Holmgren. Position is
  // big but they pull defenders out, fundamentally changing their
  // points-vs-rebounds profile.
  if (isBig(inputs.position) && threesPer36 >= 3) return "stretch-big";
  // Tier 8: rim-rolling bigs — Sengun, Adebayo, Mobley. Interior-only
  // scoring with significant minutes.
  if (isBig(inputs.position) && threesPer36 < 1.5 && minutesPerGame >= 25) {
    return "rim-big";
  }
  // Tier 9 (default): role players — bench rotation, spot starters,
  // anyone whose minutes/usage doesn't put them in a defined tier.
  // Catch-all because the projection patterns of low-usage bench
  // contributors are noisier and different from rotation bigs/wings.
  return "role";
}

// A missing season measurement cannot distinguish a high-usage scorer
// from a defensive wing. Let the caller use its untagged calibration.
export function classifyWithSeasonUsage(
  inputs: Omit<ArchetypeInputs, "usagePct"> & { usagePct: number | null | undefined },
): Archetype | null {
  const { usagePct } = inputs;
  if (usagePct == null || !Number.isFinite(usagePct) || usagePct < 0 || usagePct > 100) {
    return null;
  }
  return classifyArchetype({ ...inputs, usagePct });
}

// Convenience wrapper: tolerant of missing inputs. When usage / threes
// data isn't yet ingested (cold-start player), falls back to position
// + minutes only and lands the player in `role` if even that's thin.
// Used at predict time when not all stats are available for every
// contributor (especially mid-season call-ups).
export function classifyArchetypeSafe(inputs: Partial<ArchetypeInputs>): Archetype {
  return classifyArchetype({
    position: inputs.position ?? null,
    usagePct: typeof inputs.usagePct === "number" ? inputs.usagePct : 0,
    minutesPerGame:
      typeof inputs.minutesPerGame === "number" ? inputs.minutesPerGame : 0,
    threesPer36: typeof inputs.threesPer36 === "number" ? inputs.threesPer36 : 0,
    astPct: typeof inputs.astPct === "number" ? inputs.astPct : 0,
  });
}

// Used by the calibration UI / admin to render human-readable labels.
export const ARCHETYPE_LABEL: Record<Archetype, string> = {
  "alpha-volume-scorer": "Alpha Volume Scorer",
  "secondary-scorer": "Secondary Scorer",
  "point-playmaker": "Point Playmaker",
  "scoring-playmaker": "Scoring Playmaker",
  "shooting-wing": "Shooting Wing",
  "defensive-wing": "Defensive Wing",
  "stretch-big": "Stretch Big",
  "rim-big": "Rim-Rolling Big",
  role: "Role Player",
};

// All archetypes in ranked order (specific → general). Used by the
// calibration aggregator + admin tools when iterating buckets.
export const ALL_ARCHETYPES: Archetype[] = [
  "alpha-volume-scorer",
  "secondary-scorer",
  "point-playmaker",
  "scoring-playmaker",
  "shooting-wing",
  "defensive-wing",
  "stretch-big",
  "rim-big",
  "role",
];
